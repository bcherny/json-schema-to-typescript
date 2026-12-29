//! resolver.ts, prenormalizer.ts, definitions.ts, origins.ts and the first half of defaults.ts
use crate::core::*;
use crate::json::stringify;
use crate::references::*;
use crate::text::*;
use rustc_hash::{FxHashMap as HMap, FxHashSet as HSet};
use std::rc::Rc;

pub type Paths = HMap<Id, S>;

pub fn dereference(heap: &mut Heap, root: V, location: &str) -> (V, Paths) {
    let linked = link_references(heap, root.clone(), location);
    if let V::Ref(id) = root {
        prenormalize(heap, id);
    }
    let mut origins = Origins { definitions: vec![], seen: IdSet::default(), known: HMap::default() };
    origins.go(heap, &root, &None, None);
    read_defaults(heap, &root, &linked);
    let mut paths = Paths::default();
    let schema = inline_references(heap, root, &linked, &mut |heap, event| {
        if let V::Ref(id) = event.value {
            paths.insert(id, event.alias.unwrap_or(event.path));
        }
        // (the TypeScript says so for each place, once all is there)
        if !matches!(event.value, V::Bool(_)) && heap.as_obj(&event.value).is_none() {
            let is_list_there = heap.as_arr(&event.value).is_some_and(|list| {
                holds(event.key).is_none_or(|it| !matches!(it, Holds::Schema | Holds::SchemaOrBoolean | Holds::Map))
                    && (!holds_schemas(event.key) || list.iter().all(|it| matches!(it, V::Bool(_)) || heap.as_obj(it).is_some()))
            });
            if !is_list_there && holds_schemas(event.key) {
                fail(format!("$ref \"{}\" at {} resolves to what is not a JSON Schema", event.text, s(event.key)));
            }
        }
    });
    if let V::Ref(id) = schema {
        merge_definitions(heap, id, &mut paths);
        origins.settle(heap);
        mark_shared(heap, id, None, &mut HMap::default());
    }
    (schema, paths)
}

fn mark_shared(heap: &mut Heap, node: Id, holder: Option<Id>, holders: &mut HMap<Id, Option<Id>>) {
    if let Some(first) = holders.get(&node) {
        if *first != holder {
            heap.n[node as usize].shared = true;
        }
        return;
    }
    holders.insert(node, holder);
    for (_, value) in heap.entries(node) {
        if let V::Ref(id) = value {
            mark_shared(heap, id, Some(node), holders);
        }
    }
}

////////////////////////////////////////////     prenormalizer

/// Returns the schema that moved into the `anyOf`, if any
pub fn normalize_nullable(heap: &mut Heap, schema: Id, enum_name: Option<&str>) -> Option<Id> {
    if *heap.r(schema, kw::NULLABLE) != V::Bool(true) || heap.o(schema).e.iter().all(|it| it.0 == kw::NULLABLE || is_meta(it.0)) {
        return None;
    }
    heap.del(schema, kw::NULLABLE);
    if has_type(heap, schema, "null") || heap.as_arr(heap.r(schema, kw::ENUM)).is_some_and(|it| it.contains(&V::Null)) {
        return None;
    }
    let is_named_enum = heap.has(schema, kw::ENUM) && heap.has(schema, kw::TS_ENUM_NAMES);
    let (inner, outer): (Vec<_>, Vec<_>) =
        heap.entries(schema).into_iter().partition(|it| !is_meta(it.0) || (is_named_enum && it.0 == kw::TITLE));
    *heap.om(schema) = outer.into_iter().collect();
    let inner = heap.obj(inner.into_iter().collect());
    if let Some(name) = enum_name.filter(|it| !it.is_empty()) {
        if is_named_enum && type_name(heap.r(inner, kw::TITLE)).is_empty() {
            heap.set(inner, kw::ID, V::Str(st(name)));
        }
    }
    if *heap.r(inner, kw::READ_ONLY) == V::Bool(true) {
        heap.set(schema, kw::READ_ONLY, V::Bool(true));
    }
    let null = heap.object([(kw::TYPE, V::Str(st("null")))]);
    let list = heap.ids(&[inner, null]);
    heap.set(schema, kw::ANY_OF, list);
    Some(inner)
}

pub fn type_name(value: &V) -> S {
    value.str().map_or(st(""), |it| to_safe(it))
}
pub fn has_type(heap: &Heap, schema: Id, name: &str) -> bool {
    let value = heap.r(schema, kw::TYPE);
    value.is_str(name) || heap.as_arr(value).is_some_and(|it| it.iter().any(|it| it.is_str(name)))
}

fn is_linked(heap: &Heap, schema: Id) -> bool {
    matches!(heap.r(schema, kw::REF), V::Link(_))
}

struct Pre<'a> {
    heap: &'a mut Heap,
    root: Id,
    removed: Vec<Id>,
}
impl HasHeap for Pre<'_> {
    fn h(&self) -> &Heap {
        self.heap
    }
    fn hm(&mut self) -> &mut Heap {
        self.heap
    }
}

fn prenormalize(heap: &mut Heap, root: Id) {
    let mut at = Pre { heap, root, removed: vec![] };
    let all = |at: &mut Pre, root: Id| {
        at.traverse_in(root, &mut |at, schema, _, _| at.apply(schema), &mut IdSet::default(), None, None, true);
        at.each_node(root, &mut IdSet::default(), false);
    };
    all(&mut at, root);
    for part in std::mem::take(&mut at.removed) {
        all(&mut at, part);
    }
}

impl Pre<'_> {
    fn each_node(&mut self, node: Id, seen: &mut IdSet, is_map: bool) {
        if !seen.insert(node) {
            return;
        }
        if self.heap.is_obj(node) {
            self.apply(node);
        }
        for key in self.heap.keys(node) {
            let value = match &self.heap.n[node as usize].kind {
                Kind::Obj(map) => map.get(key).cloned(),
                Kind::Arr(list) => list.get((key & 0x7fff_ffff) as usize).cloned(),
            };
            if let Some(V::Ref(child)) = value {
                if is_map || !is_json_data(key) || !self.heap.is_obj(node) {
                    let is_map = !is_map && self.is_schema_map(key, child, node);
                    self.each_node(child, seen, is_map);
                }
            }
        }
    }
    fn is_schema_map(&self, key: K, value: Id, parent: Id) -> bool {
        holds(key) == Some(Holds::Map)
            && self.heap.entries(value).iter().all(|(_, it)| matches!(it, V::Bool(_)) || self.heap.as_obj(it).is_some())
            && (self.heap.keys(value).iter().any(|it| !is_json_data(*it))
                || self.heap.keys(parent).iter().any(|it| is_keyword(*it) && *it != kw::EXTENDS && *it != kw::EXAMPLES && holds(*it) != Some(Holds::Map)))
    }

    fn is_required_flag(&self, schema: Id, key: K) -> bool {
        key == kw::REQUIRED && matches!(self.heap.r(schema, key), V::Bool(_))
    }
    fn asks_for_own_type(&self, schema: Id, key: K) -> bool {
        is_type_relevant(key) && !self.is_required_flag(schema, key)
    }

    fn apply(&mut self, schema: Id) {
        if !is_linked(self.heap, schema) {
            return;
        }
        normalize_nullable(self.heap, schema, None);
        if is_linked(self.heap, schema) {
            self.heap.del(schema, kw::UNEVALUATED_ITEMS);
        }
        self.compose(schema);
        self.keep_siblings(schema);
        if is_linked(self.heap, schema) {
            self.heap.del(schema, kw::UNEVALUATED_PROPERTIES);
            let conditions = [kw::IF, kw::THEN, kw::ELSE];
            if conditions.iter().any(|it| self.heap.has(schema, *it)) {
                for key in conditions {
                    self.removed.extend(self.heap.obj_at(schema, key));
                    self.heap.del(schema, key);
                }
                if !self.heap.has(schema, kw::DEPENDENT_SCHEMAS) {
                    let none = self.heap.obj(Map::default());
                    self.heap.set(schema, kw::DEPENDENT_SCHEMAS, V::Ref(none));
                }
            }
        }
    }

    fn compose(&mut self, schema: Id) {
        let heap = &mut *self.heap;
        if !is_linked(heap, schema) || heap.has(schema, kw::TS_TYPE) || heap.has(schema, kw::TS_ENUM_NAMES) {
            return;
        }
        for key in [kw::PROPERTIES, kw::PATTERN_PROPERTIES, kw::REQUIRED] {
            if matches!(heap.r(schema, key), V::Ref(id) if heap.keys(*id).is_empty()) {
                heap.del(schema, key);
            }
        }
        let siblings: Vec<K> =
            self.heap.keys(schema).into_iter().filter(|it| *it != kw::REF && !self.is_required_flag(schema, *it)).collect();
        if !siblings.iter().any(|it| is_extending(*it)) {
            return;
        }
        let heap = &mut *self.heap;
        let reference = heap.get(schema, kw::REF);
        let mut members = vec![V::Ref(heap.object([(kw::REF, reference)]))];
        let mut assertions = Map::default();
        for key in siblings {
            if let (kw::ALL_OF, Some(list)) = (key, heap.list_at(schema, key)) {
                members.extend(list);
                heap.del(schema, key);
            } else if is_validation(key) {
                assertions.set(key, heap.get(schema, key));
                heap.del(schema, key);
            }
        }
        if let Some(unevaluated) = assertions.get(kw::UNEVALUATED_PROPERTIES) {
            let has = |it| assertions.get(it).is_some();
            let is_closed = *unevaluated == V::Bool(false)
                && (has(kw::PROPERTIES) || has(kw::REQUIRED))
                && !has(kw::PATTERN_PROPERTIES);
            if !is_closed {
                assertions.del(kw::UNEVALUATED_PROPERTIES);
                if !assertions.e.is_empty() {
                    assertions.set(kw::UNEVALUATED_PROPERTIES, V::Bool(true));
                }
            }
        }
        if !assertions.e.is_empty() {
            members.push(V::Ref(heap.obj(assertions)));
        }
        heap.del(schema, kw::REF);
        let members = heap.arr(members);
        heap.set(schema, kw::ALL_OF, members);
    }

    fn keep_siblings(&mut self, schema: Id) {
        if !is_linked(self.heap, schema) || schema == self.root {
            return;
        }
        let mut siblings: Vec<K> = self.heap.keys(schema).into_iter().filter(|it| *it != kw::REF).collect();
        if self.heap.r(schema, kw::ID).str().is_some_and(|it| it.starts_with('#'))
            && siblings.len() > 1
            && !siblings.iter().any(|it| *it != kw::ID && self.asks_for_own_type(schema, *it))
        {
            self.heap.del(schema, kw::ID);
            siblings.retain(|it| *it != kw::ID);
        }
        if siblings.is_empty() || siblings.iter().any(|it| self.asks_for_own_type(schema, *it)) {
            return;
        }
        self.heap.del(schema, kw::TITLE);
        if siblings.iter().any(|it| *it != kw::TITLE) {
            let reference = self.heap.get(schema, kw::REF);
            let member = self.heap.object([(kw::REF, reference)]);
            let list = self.heap.ids(&[member]);
            self.heap.set(schema, kw::ALL_OF, list);
            self.heap.del(schema, kw::REF);
        }
    }
}

////////////////////////////////////////////     origins

struct Holder {
    map: Id,
    key: K,
    is_definition: bool,
    groups: Vec<S>,
    outer: Option<Rc<Holder>>,
}
struct Origins {
    definitions: Vec<(Id, K, Rc<Origin>)>,
    seen: IdSet,
    known: HMap<Id, bool>,
}

impl Origins {
    fn go(&mut self, heap: &mut Heap, schema: &V, outer: &Option<Rc<Holder>>, holder: Option<Rc<Holder>>) {
        let Some(schema) = heap.as_obj(schema) else { return };
        if !self.seen.insert(schema) {
            return;
        }
        if let Some(holder) = &holder {
            if holder.is_definition {
                let mut within = vec![];
                let mut at = &holder.outer;
                while let Some(outer) = at {
                    within.push(s(outer.key));
                    at = &outer.outer;
                }
                within.reverse();
                let origin = Rc::new(Origin { file: None, key: Some(s(holder.key)), within, groups: holder.groups.clone() });
                heap.mm(schema).origin = Some(origin.clone());
                self.definitions.push((holder.map, holder.key, origin));
            } else {
                heap.mm(schema).written_in = Some((holder.map, holder.key));
            }
        }
        let inside = holder.or(outer.clone());
        for (keyword, value) in heap.entries(schema) {
            let V::Ref(id) = value else { continue };
            if !is_keyword(keyword) {
                self.unknown(heap, Holder { map: schema, key: keyword, is_definition: true, groups: vec![], outer: inside.clone() }, 2);
            } else if matches!(keyword, kw::DEFINITIONS | kw::DEFS | kw::PROPERTIES | kw::PATTERN_PROPERTIES) {
                let is_definition = matches!(keyword, kw::DEFINITIONS | kw::DEFS);
                let groups = if is_definition { vec![s(keyword)] } else { vec![] };
                if heap.is_obj(id) {
                    for (key, value) in heap.entries(id) {
                        let holder = Holder { map: id, key, is_definition, groups: groups.clone(), outer: inside.clone() };
                        self.go(heap, &value, &inside, Some(Rc::new(holder)));
                    }
                }
            } else if holds_schemas(keyword) {
                if heap.is_obj(id) {
                    self.go(heap, &value, &inside, None);
                } else {
                    heap.list(id).to_vec().iter().for_each(|it| self.go(heap, it, &inside, None));
                }
            }
        }
    }
    fn unknown(&mut self, heap: &mut Heap, holder: Holder, depth: usize) {
        let value = heap.get(holder.map, holder.key);
        let Some(id) = heap.as_obj(&value) else { return };
        if self.looks_like_schema(heap, id) {
            let outer = holder.outer.clone();
            self.go(heap, &value, &outer, Some(Rc::new(holder)));
        } else if depth > 0 {
            let mut groups = holder.groups.clone();
            groups.push(s(holder.key));
            for key in heap.keys(id) {
                let holder = Holder { map: id, key, is_definition: true, groups: groups.clone(), outer: holder.outer.clone() };
                self.unknown(heap, holder, depth - 1);
            }
        }
    }
    fn looks_like_schema(&mut self, heap: &Heap, value: Id) -> bool {
        if let Some(known) = self.known.get(&value) {
            return *known;
        }
        self.known.insert(value, false);
        let entries = &heap.o(value).e;
        let is_word = |key: K| key == kw::REF || is_keyword(key);
        let is_map = entries.iter().any(|it| !is_word(it.0))
            && entries.iter().all(|it| heap.as_obj(&it.1).is_some_and(|it| self.looks_like_schema(heap, it)));
        let is_schema = !is_map
            && entries.iter().any(|(key, it)| {
                if *key == kw::REF {
                    matches!(it, V::Str(_) | V::Link(_))
                } else {
                    is_keyword(*key) && if holds_schemas(*key) { matches!(it, V::Ref(_) | V::Null) } else { heap.as_obj(it).is_none() }
                }
            });
        self.known.insert(value, is_schema);
        is_schema
    }
    fn settle(&self, heap: &mut Heap) {
        for (map, key, origin) in &self.definitions {
            if let Some(schema) = heap.obj_at(*map, *key) {
                if heap.origin(schema).is_none() {
                    heap.mm(schema).origin = Some(origin.clone());
                }
            }
        }
    }
}

////////////////////////////////////////////     definitions

fn merge_definitions(heap: &mut Heap, root: Id, paths: &mut Paths) {
    let mut found = vec![];
    let mut seen = IdSet::default();
    let mut pending = vec![V::Ref(root)];
    while let Some(node) = pending.pop() {
        let Some(node) = heap.as_obj(&node) else { continue };
        if !seen.insert(node) {
            continue;
        }
        if let Some(definitions) = heap.obj_at(node, kw::DEFINITIONS) {
            if heap.has(node, kw::DEFS) {
                match heap.obj_at(node, kw::DEFS) {
                    Some(defs) => found.push((node, definitions, defs)),
                    None => heap.del(node, kw::DEFS),
                }
            }
        }
        for key in HOLDING.filter(|it| holds_schemas(*it)) {
            match heap.r(node, key) {
                V::Ref(held) if !heap.is_obj(*held) || holds(key) == Some(Holds::Map) => {
                    pending.extend(heap.entries(*held).into_iter().map(|it| it.1))
                }
                held => pending.push(held.clone()),
            }
        }
    }
    let mut same = HSet::default();
    for (_, definitions, defs) in &found {
        for (key, value) in heap.entries(*definitions) {
            if heap.has(*defs, key) && heap.equal(&value, heap.r(*defs, key)) {
                same.insert((*definitions, key));
            }
        }
    }
    for (schema, definitions, defs) in found {
        let rest: Vec<(K, V)> = heap.entries(definitions).into_iter().filter(|it| !same.contains(&(definitions, it.0))).collect();
        heap.del(schema, kw::DEFINITIONS);
        if rest.is_empty() && heap.keys(definitions).len() == heap.keys(defs).len() {
            heap.set(schema, kw::DEFS, V::Ref(definitions));
            continue;
        }
        let mut merged = heap.o(defs).clone();
        let mut names: HMap<VKey, K> = HMap::default();
        for (key, value) in &merged.e {
            names.entry(value.key()).or_insert(*key);
        }
        for (key, value) in rest {
            if !heap.has(defs, key) {
                merged.set(key, value);
                continue;
            }
            let name = s(key);
            let numbered = (1..).map(|n| k(&format!("{name}{n}"))).find(|it| !heap.has(definitions, *it) && merged.get(*it).is_none()).unwrap();
            merged.set(numbered, value.clone());
            if let V::Ref(id) = value {
                if paths.get(&id).is_some_and(|it| *just_name(it) == *name) {
                    let name = s(names.get(&value.key()).copied().unwrap_or(numbered));
                    paths.insert(id, st(format!("#/$defs/{}", encode_segment(&name))));
                }
            }
        }
        let merged = heap.obj(merged);
        heap.set(schema, kw::DEFS, V::Ref(merged));
    }
}

////////////////////////////////////////////     defaults

const MAX_DEFAULT_LENGTH: usize = 100;

fn read_defaults(heap: &mut Heap, root: &V, linked: &Linked) {
    let target_of = |value: &V| match value {
        V::Link(link) => linked.links[*link as usize].target.as_ref().map(|it| it.node.clone()),
        _ => None,
    };
    let mut seen = IdSet::default();
    let mut pending = vec![root.clone()];
    while let Some(next) = pending.pop() {
        let V::Ref(id) = next else { continue };
        if !seen.insert(id) {
            continue;
        }
        let mut properties = heap.get(id, kw::PROPERTIES);
        for _ in 0..10 {
            let Some(at) = heap.as_obj(&properties) else { break };
            let V::Link(_) = heap.r(at, kw::REF) else { break };
            properties = target_of(heap.r(at, kw::REF)).unwrap_or_default();
        }
        if let Some(properties) = heap.as_obj(&properties) {
            let mut found = HMap::default();
            for (key, value) in &heap.o(properties).e {
                let Some(id) = heap.as_obj(value) else { continue };
                if [kw::REF, kw::ALL_OF, kw::ANY_OF].iter().any(|it| heap.has(id, *it)) {
                    found.insert(*key, find_default(heap, value, &target_of));
                }
            }
            if !found.is_empty() {
                heap.mm(properties).written = Some(Rc::new(found));
            }
        }
        pending.extend(heap.entries(id).into_iter().map(|it| it.1));
    }
}

/// For a map of properties made from others: each has the default that the first one of `from` that has any says
pub fn carry_defaults(heap: &mut Heap, to: Id, from: &[Id]) {
    let written = |heap: &Heap, id: Id, key: K| heap.meta(id).and_then(|it| it.written.as_ref()).is_some_and(|it| it.contains_key(&key));
    if from.iter().all(|it| heap.meta(*it).is_none_or(|it| it.written.is_none())) {
        return;
    }
    let mut found = HMap::default();
    for key in heap.keys(to) {
        let having: Vec<Id> = from.iter().copied().filter(|it| heap.has(*it, key)).collect();
        if having.iter().any(|it| written(heap, *it, key)) {
            found.insert(key, having.iter().map(|it| default_of(heap, *it, key)).find(|it| it.is_some()).flatten());
        }
    }
    if !found.is_empty() {
        heap.mm(to).written = Some(Rc::new(found));
    }
}

pub fn note_dropped(heap: &mut Heap, holder: Id, members: Vec<V>) {
    let having: Vec<V> = members.into_iter().filter(|it| heap.as_obj(it).is_some_and(|it| heap.has(it, kw::DEFAULT))).collect();
    if !having.is_empty() {
        heap.mm(holder).dropped.extend(having);
    }
}

/// The default of a property, as text. `Some(None)`: there is one that isn't clear
pub fn default_of(heap: &Heap, properties: Id, key: K) -> Default_ {
    heap.obj_at(properties, key)?;
    match heap.meta(properties).and_then(|it| it.written.as_ref()).and_then(|it| it.get(&key)) {
        Some(found) => found.clone(),
        None => find_default(heap, heap.r(properties, key), &|it| None),
    }
}

fn find_default(heap: &Heap, schema: &V, target_of: &dyn Fn(&V) -> Option<V>) -> Default_ {
    let mut seen = IdSet::default();
    let mut level = vec![schema.clone()];
    while !level.is_empty() {
        let mut texts: Vec<Option<S>> = vec![];
        let mut targets = vec![];
        let mut i = 0;
        while i < level.len() {
            let next = heap.as_obj(&level[i]);
            i += 1;
            let Some(next) = next.filter(|it| seen.insert(*it)) else { continue };
            let default = heap.r(next, kw::DEFAULT);
            if default.given() {
                let text = text_of_default(heap, default);
                if !texts.contains(&text) {
                    texts.push(text);
                }
                continue;
            }
            let all_of = heap.r(next, kw::ALL_OF);
            let dropped = |id: Id| heap.meta(id).map(|it| &it.dropped).filter(|it| !it.is_empty());
            let said = dropped(next).or(if let V::Ref(list) = all_of { dropped(*list) } else { None });
            if let Some(said) = said {
                level.extend(said.iter().cloned());
                continue;
            }
            level.extend(heap.as_arr(all_of).into_iter().flatten().cloned());
            if let Some([first, second]) = heap.as_arr(heap.r(next, kw::ANY_OF)).map(|it| &it[..]) {
                if heap.as_obj(second).is_some_and(|it| heap.o(it).e.len() == 1 && heap.r(it, kw::TYPE).is_str("null")) {
                    level.push(first.clone());
                }
            }
            if heap.has(next, kw::REF) {
                let mut target = target_of(heap.r(next, kw::REF));
                let mut passed = IdSet::default();
                while let Some(at) = target.as_ref().and_then(|it| heap.as_obj(it)) {
                    if heap.o(at).e.len() != 1 || !heap.has(at, kw::REF) || !passed.insert(at) {
                        break;
                    }
                    target = target_of(heap.r(at, kw::REF));
                }
                targets.extend(target);
            }
        }
        if !texts.is_empty() {
            return Some(if texts.len() == 1 { texts.pop().unwrap() } else { None });
        }
        level = targets;
    }
    None
}

fn text_of_default(heap: &Heap, value: &V) -> Option<S> {
    let mut values = vec![value.clone()];
    let mut i = 0;
    while i < values.len() {
        if i > MAX_DEFAULT_LENGTH {
            return None;
        }
        match &values[i] {
            V::Ref(id) => {
                let own = heap.entries(*id);
                if own.len() > MAX_DEFAULT_LENGTH {
                    return None;
                }
                values.extend(own.into_iter().map(|it| it.1));
            }
            V::Num(n) if !n.is_finite() || (n.fract() == 0.0 && n.abs() > 9007199254740991.0) => return None,
            V::Undef | V::Link(_) => return None,
            _ => {}
        }
        i += 1;
    }
    let text = stringify(heap, value);
    if text.encode_utf16().count() > MAX_DEFAULT_LENGTH {
        return None;
    }
    let mut out = String::new();
    for c in text.replace("*/", "*\\/").chars() {
        match c {
            '@' if out.ends_with(|it| is_space(it) || matches!(it, '\u{85}' | '\u{200b}' | '{')) => out.push_str("\\u0040"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c => out.push(c),
        }
    }
    Some(out.into())
}
