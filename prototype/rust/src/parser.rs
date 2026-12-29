//! parser.ts, and `checkKeywords` of validator.ts
use crate::ast::*;
use crate::core::*;
use crate::ctx::*;
use crate::keys::*;
use crate::layout::KeyTemplate;
use crate::names::*;
use crate::references::js_string;
use crate::resolver::*;
use crate::said::*;
use crate::text::*;
use rustc_hash::{FxHashMap as HMap, FxHashSet as HSet};
use std::rc::Rc;

type Scope<'a> = &'a [Id];
type Key = Option<S>;

#[derive(Clone)]
struct KeyType {
    ast: A,
    readonly: bool,
}
/// A type that a schema allows besides objects, and the schema
type Other = (S, Id);
struct Partial {
    key: S,
    t: KeyType,
    others: Vec<Other>,
}
struct PatternParam {
    keys: Vec<KeyTemplate>,
    is_exact: bool,
    param: Param,
}

const INDEX: &str = "[k: string]";

fn is_enum_member(value: &V) -> bool {
    match value {
        V::Str(_) => true,
        V::Num(n) => n.is_finite(),
        _ => false,
    }
}
fn enum_member_names(names: &[S]) -> Vec<S> {
    names
        .iter()
        .map(|name| {
            let is_number = name.parse::<f64>().is_ok_and(|it| it.is_finite() && crate::json::number(it) == **name);
            if !is_number {
                return name.clone();
            }
            let mut legal = format!("_{name}");
            while names.iter().any(|it| **it == *legal) {
                legal.insert(0, '_');
            }
            st(legal)
        })
        .collect()
}
fn given(name: S) -> Key {
    Some(name).filter(|it| !it.is_empty())
}

impl Ctx {
    pub fn parse_root(&mut self, schema: &V) -> A {
        let ast = self.parse(schema, None, &[]);
        if self.t[ast].name.is_none() {
            self.t[ast].name = Some(root_name_from_file(&self.file));
        }
        ast
    }

    fn is_object_only(&self, schema: Id) -> bool {
        let value = self.heap.r(schema, kw::TYPE);
        value.is_undef() || value.is_str("object")
    }
    fn types(&self, schema: Id) -> u32 {
        self.heap.n[schema as usize].types
    }

    fn parse(&mut self, schema: &V, key: Key, enclosing: Scope) -> A {
        let id = match schema {
            V::Bool(is_open) => {
                let t = if !is_open { T::Never } else if self.opts.unknown_any { T::Unknown } else { T::Any };
                return self.t.add(Ast { key_name: key, ..t.into() });
            }
            V::Ref(id) if self.heap.is_obj(*id) => *id,
            other => return self.t.add(Ast { key_name: key, ..T::Literal(other.clone()).into() }),
        };
        let mut alongside = vec![];
        if self.is_object_only(id) {
            alongside.push(id);
            alongside.extend(enclosing);
        }
        let scope: Scope = if self.per_type_copies.contains(&id) { &[] } else { &alongside };
        let types = self.types(id);
        if let Some(intersection) = self.heap.intersection(id) {
            if let Some(seen) = self.processed.get(&(ty::ALL_OF, intersection)) {
                return *seen;
            }
            let ast = self.parse_as(intersection, ty::ALL_OF, &key, &alongside, Some(id));
            self.t[ast].deprecated = self.heap.get(id, kw::DEPRECATED);
            for bit in bits(types) {
                let member = self.parse_as(id, bit, &key, scope, None);
                if !self.t.has_name(member) {
                    self.t[member].deprecated = V::Undef;
                }
                if let T::Intersection { params, .. } = &mut self.t[ast].t {
                    params.push(member);
                }
            }
            return ast;
        }
        if types.count_ones() != 1 {
            fail("Expected intersection schema. Please file an issue on GitHub.");
        }
        self.parse_as(id, types, &key, scope, None)
    }

    pub fn name_anonymous_recursive_types(&mut self, asts: &[A]) {
        let mut ref_names: HMap<A, S> = HMap::default();
        for ((_, schema), ast) in &self.processed {
            if let Some(path) = self.paths.get(schema) {
                let name = just_name(path);
                if !name.is_empty() {
                    ref_names.insert(*ast, st(name));
                }
            }
        }
        loop {
            let mut walk = Walk { named: false, done: HSet::default(), roots: asts.to_vec(), path: vec![] };
            while let Some(root) = walk.roots.pop() {
                self.name_cycles(root, &mut walk, &ref_names);
            }
            if !walk.named {
                break;
            }
        }
    }
    fn name_cycles(&mut self, node: A, walk: &mut Walk, ref_names: &HMap<A, S>) {
        if walk.done.contains(&node) {
            return;
        }
        if !walk.path.is_empty() && self.t.has_name(node) {
            walk.roots.push(node);
            return;
        }
        if let Some(index) = walk.path.iter().position(|it| *it == node) {
            if !walk.path[index..].iter().any(|it| self.t.has_name(*it)) {
                let source = *walk.path.last().unwrap();
                let is_list = |it: A| matches!(self.t[it].t, T::Array { .. } | T::Tuple { .. });
                let has = |it: A| ref_names.contains_key(&it);
                let target = if has(node) != has(source) {
                    if has(node) { node } else { source }
                } else if is_list(node) && !is_list(source) {
                    source
                } else {
                    node
                };
                let ref_name = ref_names.get(&target).cloned();
                let above = || walk.path.iter().rev();
                let name = ref_name
                    .clone()
                    .or_else(|| self.t[target].key_name.clone())
                    .or_else(|| above().find_map(|it| ref_names.get(it).cloned()))
                    .or_else(|| above().find_map(|it| self.t[*it].key_name.clone().filter(|it| !it.is_empty())))
                    .or_else(|| self.t[walk.path[0]].name.clone())
                    .map_or(st(""), |it| to_safe(&it));
                self.t[target].name = Some(if name.is_empty() { st("NoName") } else { name });
                self.t.naming(target).source = Some(if ref_name.is_none() { Source::Key } else { Source::Ref });
                walk.named = true;
            }
            return;
        }
        walk.path.push(node);
        for member in self.t.members(node) {
            self.name_cycles(member, walk, ref_names);
        }
        walk.path.pop();
        walk.done.insert(node);
    }

    pub fn parse_unreachable_definitions(&mut self, root: &V) -> Vec<A> {
        let Some(root) = self.heap.as_obj(root) else { return vec![] };
        if !self.opts.unreachable_definitions || self.declares_interface(root) {
            return vec![];
        }
        let definitions = self.heap.entries_at(root, kw::DEFS);
        definitions.into_iter().map(|(key, value)| self.parse_unreachable_definition(&value, s(key))).collect()
    }
    fn parse_unreachable_definition(&mut self, schema: &V, key: S) -> A {
        let was_unused = std::mem::replace(&mut self.is_unused, true);
        let ast = self.parse(schema, Some(key), &[]);
        self.is_unused = was_unused;
        ast
    }
    fn declares_interface(&self, schema: Id) -> bool {
        self.types(schema) & (ty::NAMED_SCHEMA | ty::UNNAMED_SCHEMA) != 0
    }

    pub fn definition_names(&mut self, root: &V) -> Reserved {
        let mut names = Reserved::default();
        let Some(root) = self.heap.as_obj(root) else { return names };
        for (key, value) in self.heap.entries_at(root, kw::DEFS) {
            let key = s(key);
            let mut wishes = vec![to_safe(&key)];
            let mut members = None;
            if let Some(schema) = self.heap.as_obj(&value).filter(|it| self.types(*it) != 0) {
                let written = self.as_written(schema);
                wishes.extend(name_of(&self.heap, written, Some(&key), self.opts.custom_name.as_ref()).map(|it| to_safe(&it.name)));
                let labels = self.heap.strs_at(schema, kw::TS_ENUM_NAMES);
                if let (true, Some(labels), Some(values)) = (self.is_enum(schema), labels, self.heap.list_at(schema, kw::ENUM)) {
                    let pairs: Vec<(S, V)> = enum_member_names(&labels).into_iter().zip(values).collect();
                    members = Some(describe_enum(&self.heap, &pairs));
                }
            }
            for name in wishes.into_iter().filter(|it| !it.is_empty()) {
                names.entry(name).or_default().insert(members.clone());
            }
        }
        names
    }

    fn parse_as(&mut self, schema: Id, bit: u32, key: &Key, scope: Scope, owner: Option<Id>) -> A {
        self.check_keywords(schema);
        if let Some(cached) = self.processed.get(&(bit, schema)) {
            return *cached;
        }
        let ast = self.t.add(T::Pending);
        self.processed.insert((bit, schema), ast);
        let parsed = self.parse_non_literal(schema, bit, key, scope, owner);
        self.t[ast] = parsed;
        ast
    }

    fn check_keywords(&self, schema: Id) {
        let heap = &self.heap;
        let of_type = heap.r(schema, kw::TYPE);
        let may_be_schema = self.is_unused || self.per_type_copies.contains(&schema);
        let is_group = may_be_schema && (heap.as_obj(of_type).is_some() || matches!(of_type, V::Bool(_)));
        let wrong = |keyword: K| fail(format!("{} must be something else", s(keyword)));
        if !matches!(heap.r(schema, kw::DESCRIPTION), V::Undef | V::Null | V::Str(_)) {
            wrong(kw::DESCRIPTION);
        }
        match heap.r(schema, kw::DEPRECATED) {
            V::Undef | V::Bool(_) => {}
            V::Str(text) if !["true", "false", "y", "n", "yes", "no", "on", "off"].contains(&&*text.trim().to_ascii_lowercase()) => {}
            _ => wrong(kw::DEPRECATED),
        }
        if heap.r(schema, kw::TS_TYPE).truthy() {
            return;
        }
        let has_both = heap.has(schema, kw::ENUM) && heap.has(schema, kw::TS_ENUM_NAMES);
        if heap.has(schema, kw::ENUM)
            && (!is_group || *of_type == V::Bool(false) || has_both)
            && heap.as_arr(heap.r(schema, kw::ENUM)).is_none()
        {
            wrong(kw::ENUM);
        }
        if has_both && heap.as_arr(heap.r(schema, kw::TS_ENUM_NAMES)).is_none_or(|it| !it.iter().all(|it| it.str().is_some())) {
            wrong(kw::TS_ENUM_NAMES);
        }
        if is_group {
            return;
        }
        let properties = heap.r(schema, kw::PROPERTIES);
        if !matches!(properties, V::Undef | V::Null | V::Ref(_)) || heap.as_arr(properties).is_some_and(|it| !it.is_empty()) {
            wrong(kw::PROPERTIES);
        }
        let is_valid = match heap.as_arr(of_type) {
            Some(list) => list.iter().all(|it| is_type_name(it) || heap.as_obj(it).is_some()),
            None => of_type.is_undef() || is_type_name(of_type),
        };
        if !is_valid {
            wrong(kw::TYPE);
        }
    }

    fn parse_non_literal(&mut self, schema: Id, bit: u32, key: &Key, scope: Scope, owner: Option<Id>) -> Ast {
        let (name, naming) = self.name_for(schema, bit, key, owner);
        let own_key = self.heap.definition_key(schema).map(s);
        let below = name.clone().or(own_key.clone()).or(key.clone());
        let described = Ast {
            t: T::Never,
            comment: self.heap.r(schema, kw::DESCRIPTION).str().cloned(),
            key_name: key.clone(),
            name,
            naming,
            deprecated: self.heap.get(schema, kw::DEPRECATED),
            is_repeated_item: false,
            own_comment: None,
        };
        let readonly = self.is_read_only(&V::Ref(schema));
        let any = || if self.opts.unknown_any { T::Unknown } else { T::Any };
        let t = match bit {
            ty::ALL_OF => {
                let members = self.heap.list_at(schema, kw::ALL_OF).unwrap_or_default();
                let mut params: Vec<A> = members.iter().map(|it| self.parse_member(it, schema, scope, &below)).collect();
                let beside = owner.is_some() || members.iter().any(|it| self.is_object_schema(it, &mut IdSet::default()));
                params.extend(self.parse_required(schema, owner.unwrap_or(schema), beside, scope));
                T::Intersection { params, dropped: vec![] }
            }
            ty::ANY => any(),
            ty::ANY_OF | ty::ONE_OF => {
                let list = self.heap.list_at(schema, if bit == ty::ANY_OF { kw::ANY_OF } else { kw::ONE_OF }).unwrap_or_default();
                T::Union { params: self.parse_branches(&list, schema, scope, &below), dropped: vec![], of_patterns: false }
            }
            ty::BOOLEAN => T::Boolean,
            ty::CUSTOM_TYPE => T::Custom(self.heap.r(schema, kw::TS_TYPE).str().cloned().unwrap_or(st(""))),
            ty::NAMED_ENUM => {
                let values = self.heap.list_at(schema, kw::ENUM).unwrap();
                if !values.iter().all(is_enum_member) {
                    return self.parse_non_literal(schema, ty::UNNAMED_ENUM, key, scope, None);
                }
                if described.name.is_none() {
                    let t = self.literals(&values);
                    return Ast { naming: None, t, ..described };
                }
                let names = enum_member_names(&self.heap.strs_at(schema, kw::TS_ENUM_NAMES).unwrap());
                T::Enum(names.into_iter().zip(values).collect())
            }
            ty::NAMED_SCHEMA | ty::UNNAMED_SCHEMA => self.new_interface(schema, scope),
            ty::NEVER => T::Never,
            ty::NULL => T::Null,
            ty::NUMBER => T::Number,
            ty::OBJECT => T::Object,
            ty::REFERENCE => {
                if let Some(error) = self.heap.meta(schema).and_then(|it| it.unresolved.clone()) {
                    fail(&*error);
                }
                fail(format!("Failed to resolve $ref \"{}\"", js_string(&self.heap, self.heap.r(schema, kw::REF))))
            }
            ty::STRING => match self.heap.format_type(schema, &self.opts) {
                Some(text) => T::Custom(text),
                None => T::String,
            },
            ty::TYPED_ARRAY => {
                let items = self.heap.get(schema, kw::ITEMS);
                if let Some(list) = self.heap.as_arr(&items).cloned() {
                    let number = |key: K| self.heap.r(schema, key).num();
                    let (min, max) = (number(kw::MIN_ITEMS).unwrap_or(0.0), number(kw::MAX_ITEMS));
                    let params = list
                        .iter()
                        .map(|it| {
                            let key = self.array_key(it, &below);
                            self.parse(it, key, &[])
                        })
                        .collect();
                    let spread = match self.heap.get(schema, kw::ADDITIONAL_ITEMS) {
                        V::Bool(true) => Some(self.top),
                        rest if rest.truthy() => {
                            let key = self.array_key(&rest, &below);
                            Some(self.parse(&rest, key, &[]))
                        }
                        _ => None,
                    };
                    T::Tuple { params, spread, min, max, readonly }
                } else {
                    let key = below.filter(|it| !it.is_empty()).map(|it| st(format!("{it}Items")));
                    T::Array { item: self.parse(&items, key, &[]), readonly }
                }
            }
            ty::UNION => {
                let mut params = vec![];
                for one in self.heap.list_at(schema, kw::TYPE).unwrap() {
                    params.extend(self.parse_as_one_type(schema, one, &below));
                }
                T::Union { params, dropped: vec![], of_patterns: false }
            }
            ty::UNNAMED_ENUM => {
                let values = self.heap.list_at(schema, kw::ENUM).unwrap();
                self.literals(&values)
            }
            ty::UNTYPED_ARRAY => {
                let min = self.heap.r(schema, kw::MIN_ITEMS).num().unwrap_or(0.0);
                let max = self.heap.r(schema, kw::MAX_ITEMS).num();
                if min > 0.0 || max.is_some_and(|it| it >= 0.0) {
                    let params = vec![self.top; min.max(max.unwrap_or(0.0)) as usize];
                    T::Tuple { params, spread: max.is_none().then_some(self.top), min, max, readonly }
                } else {
                    T::Array { item: self.top, readonly }
                }
            }
            _ => unreachable!(),
        };
        Ast { t, ..described }
    }
    fn literals(&mut self, values: &[V]) -> T {
        T::Union { params: values.iter().map(|it| self.t.add(T::Literal(it.clone()))).collect(), dropped: vec![], of_patterns: false }
    }
    /// The schema for a value of one of its types
    fn parse_as_one_type(&mut self, schema: Id, one: V, below: &Key) -> Option<A> {
        let member = self.heap.copy(schema);
        for key in [kw::ID, kw::DESCRIPTION, kw::TITLE] {
            self.heap.del(member, key);
        }
        self.heap.set(member, kw::TYPE, one.clone());
        for key in [kw::ANY_OF, kw::ONE_OF] {
            if let Some(list) = self.heap.list_at(member, key) {
                match self.narrow_members(&list, &one) {
                    None => self.heap.del(member, key),
                    Some(narrowed) if narrowed.is_empty() => return None,
                    Some(narrowed) => {
                        let narrowed = self.heap.arr(narrowed);
                        self.heap.set(member, key, narrowed);
                    }
                }
            }
        }
        self.heap.apply_schema_typing(member);
        self.per_type_copies.insert(member);
        let key = self.array_key(&V::Ref(member), below);
        Some(self.parse(&V::Ref(member), key, &[]))
    }

    fn parse_member(&mut self, member: &V, schema: Id, scope: Scope, key: &Key) -> A {
        if let Some(id) = self.heap.as_obj(member) {
            if self.is_required_only(id) && !self.is_named(id) {
                let required = self.heap.strs_at(id, kw::REQUIRED).unwrap();
                if required.iter().any(|it| self.find_declaration(schema, k(it), scope).is_some()) {
                    self.check_keywords(id);
                    let params = self.require_keys(&required, &mut |ctx, key| Some(ctx.required_key_type(schema, key, scope)));
                    return self.t.add(Ast {
                        comment: self.heap.r(id, kw::DESCRIPTION).str().cloned(),
                        deprecated: self.heap.get(id, kw::DEPRECATED),
                        ..T::Interface { params, supers: vec![], patterns: None }.into()
                    });
                }
            }
        }
        let inlined = self.heap.as_obj(member).is_some_and(|it| !self.heap.shared(it) && !self.is_named(it));
        let key = self.array_key(member, key);
        self.parse(member, key, if inlined { scope } else { &[] })
    }
    fn array_key(&self, schema: &V, key: &Key) -> Key {
        let id = self.heap.as_obj(schema)?;
        let has = |key: K| self.heap.has(id, key);
        if has(kw::ENUM) {
            return None;
        }
        let is_array = has_type(&self.heap, id, "array") || (!has(kw::TYPE) && has(kw::ITEMS));
        if is_array || has(kw::ANY_OF) || has(kw::ONE_OF) || has(kw::ALL_OF) { key.clone() } else { None }
    }

    fn parse_branches(&mut self, members: &[V], schema: Id, scope: Scope, key: &Key) -> Vec<A> {
        let keys = self.undeclared_required(schema);
        members
            .iter()
            .map(|member| {
                let ast = self.parse_member(member, schema, scope, key);
                if keys.is_empty() {
                    return ast;
                }
                let takes_rest = self.heap.intersection(schema).is_none() && self.is_object_schema(member, &mut IdSet::default());
                let params = self.require_keys(&keys, &mut |ctx, key| match ctx.find_declaration_in(member, k(key), &mut IdSet::default()) {
                    Some(own) => Some(ctx.declared_type(&own, key)),
                    None => takes_rest.then(|| ctx.required_key_type(schema, key, scope)),
                });
                let mut partial: Vec<Partial> = vec![];
                for name in &keys {
                    if partial.iter().any(|it| it.key == *name) || self.find_declaration_in(member, k(name), &mut IdSet::default()).is_some() {
                        continue;
                    }
                    if let Some((declaration, others)) = self.find_partial(member, k(name), &mut IdSet::default()) {
                        partial.push(Partial { key: name.clone(), t: self.declared_type(&declaration, name), others });
                    }
                }
                let mut all = vec![ast];
                if !params.is_empty() {
                    all.push(self.interface_of(params));
                }
                all.extend(self.required_of_objects(&partial));
                if all.len() == 1 { ast } else { self.t.add(T::Intersection { params: all, dropped: vec![] }) }
            })
            .collect()
    }

    fn parse_required(&mut self, schema: Id, owner: Id, beside_objects: bool, scope: Scope) -> Vec<A> {
        let mut keys = self.undeclared_required(owner);
        if keys.is_empty() {
            return vec![];
        }
        let own_types = self.other_types_than_object(owner);
        let mut partial: Vec<Partial> = vec![];
        let mut declarations: HMap<S, Option<V>> = HMap::default();
        dedupe(&mut keys);
        for key in &keys {
            let declaration = self.find_declaration(schema, k(key), scope);
            let found = declaration.map(|it| (it, vec![])).or_else(|| self.find_partial(&V::Ref(schema), k(key), &mut IdSet::default()));
            if let Some((declaration, others)) = &found {
                if !own_types.is_empty() || !others.is_empty() {
                    let t = self.declared_type(declaration, key);
                    partial.push(Partial { key: key.clone(), t, others: [&own_types[..], others].concat() });
                }
            }
            declarations.insert(key.clone(), found.map(|it| it.0));
        }
        let takes_rest = keys.iter().any(|it| declarations[it].is_none())
            && !self.declares_interface(owner)
            && self.is_object_schema(&V::Ref(owner), &mut IdSet::default());
        if takes_rest && !beside_objects {
            let had = std::mem::replace(&mut self.opts.unreachable_definitions, false);
            let (params, _) = self.parse_schema(owner, scope);
            self.opts.unreachable_definitions = had;
            return vec![self.interface_of(params)];
        }
        let strict: Vec<S> = keys.into_iter().filter(|key| !partial.iter().any(|it| it.key == *key)).collect();
        let params = self.require_keys(&strict, &mut |ctx, key| match &declarations[key] {
            Some(declaration) => Some(ctx.declared_type(declaration, key)),
            None => takes_rest.then(|| ctx.value_type(owner, key, None)),
        });
        let mut all = vec![];
        if !params.is_empty() {
            all.push(self.interface_of(params));
        }
        all.extend(self.required_of_objects(&partial));
        all
    }
    fn required_of_objects(&mut self, types: &[Partial]) -> Option<A> {
        if types.is_empty() {
            return None;
        }
        let mut others: Vec<(S, Vec<Id>)> = vec![];
        for (name, holder) in types.iter().flat_map(|it| &it.others) {
            match others.iter_mut().find(|it| it.0 == *name) {
                Some(found) => found.1.push(*holder),
                None => others.push((name.clone(), vec![*holder])),
            }
        }
        let keys: Vec<S> = types.iter().map(|it| it.key.clone()).collect();
        let params = self.require_keys(&keys, &mut |it, key| types.iter().find(|it| it.key == *key).map(|it| it.t.clone()));
        let mut params = vec![self.interface_of(params)];
        for (name, holders) in others {
            params.push(self.ast_of_type(&name, &holders));
        }
        Some(self.t.add(T::Union { params, dropped: vec![], of_patterns: false }))
    }
    fn ast_of_type(&mut self, name: &str, holders: &[Id]) -> A {
        let t = match name {
            "array" => {
                let items = holders.iter().find_map(|it| self.heap.obj_at(*it, kw::ITEMS));
                let item = items.map_or(self.top, |it| self.parse(&V::Ref(it), None, &[]));
                T::Array { item, readonly: false }
            }
            "boolean" => T::Boolean,
            "integer" | "number" => T::Number,
            "null" => T::Null,
            "string" => holders.iter().find_map(|it| self.heap.format_type(*it, &self.opts)).map_or(T::String, T::Custom),
            _ => return self.top,
        };
        self.t.add(t)
    }

    fn is_object_schema(&self, schema: &V, seen: &mut IdSet) -> bool {
        let Some(id) = self.heap.as_obj(schema) else { return false };
        if !self.is_object_only(id) || !seen.insert(id) {
            return false;
        }
        let is_object = self.heap.r(id, kw::TYPE).is_str("object");
        const OBJECTS: u32 = ty::ALL_OF | ty::ANY_OF | ty::NAMED_SCHEMA | ty::OBJECT | ty::ONE_OF | ty::UNNAMED_SCHEMA;
        if self.types(id) & !OBJECTS != 0
            || [kw::ANY_OF, kw::ONE_OF].iter().any(|it| {
                let list = self.heap.as_arr(self.heap.r(id, *it));
                list.is_some_and(|it| it.iter().any(|it| !self.is_object_schema(it, &mut seen.clone())))
            })
        {
            return is_object;
        }
        let members = self.heap.as_arr(self.heap.r(self.heap.intersection(id).unwrap_or(id), kw::ALL_OF));
        is_object || self.declares_interface(id) || members.is_some_and(|it| it.iter().any(|it| self.is_object_schema(it, seen)))
    }
    fn undeclared_required(&self, schema: Id) -> Vec<S> {
        let mut keys = self.heap.strs_at(schema, kw::REQUIRED).unwrap_or_default();
        keys.retain(|it| !self.has_property(schema, k(it)));
        keys
    }

    fn require_keys(&mut self, keys: &[S], type_of: &mut dyn FnMut(&mut Ctx, &S) -> Option<KeyType>) -> Vec<P> {
        let mut distinct = keys.to_vec();
        dedupe(&mut distinct);
        let mut params = vec![];
        for key in distinct {
            if let Some(KeyType { ast, readonly }) = type_of(self, &key) {
                params.push(self.t.param(Param { is_required: true, readonly, ..Param::new(ast, key) }));
            }
        }
        params
    }
    fn declared_type(&mut self, declaration: &V, key: &S) -> KeyType {
        KeyType { ast: self.parse(declaration, Some(key.clone()), &[]), readonly: self.is_read_only(declaration) }
    }
    fn interface_of(&mut self, params: Vec<P>) -> A {
        self.t.add(T::Interface { params, supers: vec![], patterns: None })
    }
    fn required_key_type(&mut self, schema: Id, key: &S, scope: Scope) -> KeyType {
        match self.find_declaration(schema, k(key), scope) {
            None => self.value_type(schema, key, None),
            Some(declaration) => self.declared_type(&declaration, key),
        }
    }
    fn matching_patterns(&self, schema: Id, key: &str) -> Vec<V> {
        let patterns = self.heap.entries_at(schema, kw::PATTERN_PROPERTIES);
        patterns.into_iter().filter(|it| test_pattern(&s(it.0), key)).map(|it| it.1).collect()
    }
    fn value_type(&mut self, schema: Id, key: &S, matching: Option<Vec<V>>) -> KeyType {
        let matching = matching.unwrap_or_else(|| self.matching_patterns(schema, key));
        if !matching.is_empty() {
            let mut params: Vec<A> = vec![];
            for pattern in &matching {
                let ast = self.parse(pattern, Some(key.clone()), &[]);
                if matches!(self.t[ast].t, T::Pending) || self.t.has_name(ast) {
                    params.push(ast);
                } else {
                    let comment = self.heap.as_obj(pattern).and_then(|it| self.heap.r(it, kw::DESCRIPTION).str().cloned());
                    let copy = Ast { comment, ..self.t[ast].clone() };
                    params.push(self.t.add(copy));
                }
            }
            let ast = if params.len() == 1 { params[0] } else { self.t.add(T::Intersection { params, dropped: vec![] }) };
            return KeyType { ast, readonly: matching.iter().all(|it| self.is_read_only(it)) };
        }
        let rest = self.heap.get(schema, kw::ADDITIONAL_PROPERTIES);
        if self.heap.as_obj(&rest).is_some() {
            return self.declared_type(&rest, key);
        }
        KeyType { ast: self.top, readonly: false }
    }
    fn is_required_only(&self, schema: Id) -> bool {
        let heap = &self.heap;
        heap.as_arr(heap.r(schema, kw::REQUIRED)).is_some_and(|it| !it.is_empty())
            && heap.o(schema).e.iter().all(|(key, value)| match *key {
                kw::REQUIRED => true,
                kw::TYPE => value.is_str("object"),
                kw::ADDITIONAL_PROPERTIES => matches!(value, V::Bool(_)),
                key => is_annotation(key),
            })
    }

    fn find_declaration(&self, schema: Id, key: K, scope: Scope) -> Option<V> {
        let mut seen = IdSet::default();
        std::iter::once(&schema).chain(scope).find_map(|it| self.find_declaration_in(&V::Ref(*it), key, &mut seen))
    }
    fn find_declaration_in(&self, schema: &V, key: K, seen: &mut IdSet) -> Option<V> {
        let id = self.heap.as_obj(schema)?;
        if seen.contains(&id) || !self.is_object_only(id) {
            return None;
        }
        seen.insert(id);
        if self.has_property(id, key) {
            return self.heap.obj_at(id, kw::PROPERTIES).map(|it| self.heap.get(it, key));
        }
        let members = self.heap.as_arr(self.heap.r(self.heap.intersection(id).unwrap_or(id), kw::ALL_OF));
        let bases = self.heap.as_arr(self.heap.r(id, kw::EXTENDS));
        members.into_iter().flatten().chain(bases.into_iter().flatten()).find_map(|it| self.find_declaration_in(it, key, seen))
    }
    fn find_partial(&self, schema: &V, key: K, seen: &mut IdSet) -> Option<(V, Vec<Other>)> {
        let id = self.heap.as_obj(schema).filter(|it| seen.insert(*it))?;
        let mut find = |member: &V| {
            let own = self.find_declaration_in(member, key, &mut IdSet::default());
            own.map(|it| (it, vec![])).or_else(|| self.find_partial(member, key, seen))
        };
        if let Some(parts) = self.heap.meta(id).and_then(|it| it.made_of.clone()) {
            let (declaration, rest) = find(&V::Ref(parts.0))?;
            return Some((declaration, parts.1.iter().map(|it| (it.clone(), parts.2)).chain(rest).collect()));
        }
        let others = self.other_types_than_object(id);
        if !self.is_object_only(id) && others.is_empty() {
            return None;
        }
        if self.has_property(id, key) {
            return Some((self.heap.get(self.heap.obj_at(id, kw::PROPERTIES)?, key), others));
        }
        let members = self.heap.as_arr(self.heap.r(self.heap.intersection(id).unwrap_or(id), kw::ALL_OF));
        let (declaration, rest) = members.into_iter().flatten().find_map(find)?;
        Some((declaration, others.into_iter().chain(rest).collect()))
    }
    fn other_types_than_object(&self, schema: Id) -> Vec<Other> {
        match self.heap.strs_at(schema, kw::TYPE) {
            Some(types) if types.iter().any(|it| &**it == "object") => {
                types.into_iter().filter(|it| &**it != "object").map(|it| (it, schema)).collect()
            }
            _ => vec![],
        }
    }
    fn has_property(&self, schema: Id, key: K) -> bool {
        self.heap.obj_at(schema, kw::PROPERTIES).is_some_and(|it| self.heap.has(it, key))
    }
    fn is_named(&mut self, schema: Id) -> bool {
        let written = self.as_written(schema);
        let key = self.heap.definition_key(schema).map(s);
        name_of(&self.heap, written, key.as_ref(), self.opts.custom_name.as_ref()).is_some()
    }

    fn narrow_members(&mut self, members: &[V], one: &V) -> Option<Vec<V>> {
        let mut for_type = vec![];
        for member in members {
            let said = self.heap.said_types(member);
            if said.is_none_or(|it| !it.is_implied || it.types.iter().any(|it| one.is_str(it))) {
                for_type.push(member.clone());
            }
        }
        let narrowed: Vec<V> = for_type.iter().filter_map(|it| self.narrow_member(it, one)).collect();
        let is_vacuous =
            if narrowed.is_empty() { for_type.len() < members.len() } else { narrowed.iter().all(|it| self.is_only_type(it, one)) };
        (!is_vacuous).then_some(narrowed)
    }
    fn is_only_type(&mut self, schema: &V, one: &V) -> bool {
        let Some(id) = self.heap.as_obj(schema) else { return false };
        *self.heap.r(id, kw::TYPE) == *one
            && self.heap.intersection(id).is_none()
            && !self.is_named(id)
            && self.heap.o(id).e.iter().all(|(key, value)| {
                !is_type_relevant(*key)
                    || match *key {
                        kw::TYPE => true,
                        kw::REQUIRED => self.heap.as_arr(value).is_some_and(Vec::is_empty),
                        kw::ADDITIONAL_PROPERTIES => *value == V::Bool(true),
                        kw::MIN_ITEMS => *value == V::Num(0.0),
                        _ => false,
                    }
            })
    }
    fn narrow_member(&mut self, member: &V, one: &V) -> Option<V> {
        let bounds = std::slice::from_ref(one);
        let Some(id) = self.heap.as_obj(member) else { return (*member != V::Bool(false)).then(|| member.clone()) };
        if one.is_str("null") && self.heap.as_arr(self.heap.r(id, kw::ENUM)).is_some_and(|it| it.contains(&V::Null)) {
            return Some(member.clone());
        }
        if !self.heap.admits_type(member, bounds, &mut vec![]) {
            return None;
        }
        let narrowed = match self.heap.narrow_type(id, bounds) {
            Narrowed::To(types) if !self.is_named(id) && !self.heap.shared(id) && self.heap.intersection(id).is_none() => types,
            _ => return Some(member.clone()),
        };
        let copy = self.heap.copy(id);
        let narrowed = self.heap.type_value(narrowed);
        self.heap.set(copy, kw::TYPE, narrowed);
        self.heap.copy_name_for_id(id, copy);
        self.per_type_copies.insert(copy);
        for key in [kw::ANY_OF, kw::ONE_OF] {
            if let Some(list) = self.heap.list_at(id, key) {
                let list = list.iter().filter_map(|it| self.narrow_member(it, one)).collect();
                let list = self.heap.arr(list);
                self.heap.set(copy, key, list);
            }
        }
        self.heap.apply_schema_typing(copy);
        Some(V::Ref(copy))
    }

    fn as_written(&mut self, schema: Id) -> Id {
        let Some(intersection) = self.heap.intersection(schema) else { return schema };
        let mut map = self.heap.o(schema).clone();
        for key in [kw::ID, kw::ALL_OF, kw::DESCRIPTION, k("name"), kw::TITLE] {
            let value = self.heap.get(intersection, key);
            if value.given() && self.heap.as_arr(&value).is_none_or(|it| !it.is_empty()) {
                map.set(key, value);
            }
        }
        let written = self.heap.obj(map);
        let meta = self.heap.meta(schema).unwrap();
        let meta = Meta {
            name_for_id: meta.name_for_id.clone(),
            named_by_key: meta.named_by_key,
            origin: meta.origin.clone(),
            referenced: meta.referenced,
            written_in: meta.written_in,
            ..Meta::default()
        };
        *self.heap.mm(written) = meta;
        written
    }
    fn is_enum(&self, schema: Id) -> bool {
        self.types(schema) & ty::NAMED_ENUM != 0
            && self.heap.as_arr(self.heap.r(schema, kw::ENUM)).is_some_and(|it| it.iter().all(is_enum_member))
    }

    fn name_for(&mut self, schema: Id, bit: u32, key: &Key, owner: Option<Id>) -> (Key, Option<Box<Naming>>) {
        let naming = |source: Option<Source>, full_name: Key| Some(Box::new(Naming { source, full_name, ..Naming::default() }));
        let name_by_key = |key: Option<&S>| key.and_then(|it| given(to_safe(&format!("_{it}"))));
        let takes_key = bit == ty::NAMED_ENUM && self.is_enum(schema);
        if owner.is_none() && self.heap.intersection(schema).is_some() {
            if !takes_key {
                return (None, None);
            }
            let definition_key = self.heap.definition_key(schema).map(s);
            let whole = if definition_key.is_none() { schema } else { self.as_written(schema) };
            let wish = name_of(&self.heap, whole, definition_key.as_ref().or(key.as_ref()), self.opts.custom_name.as_ref());
            return match definition_key {
                None => match wish {
                    Some(wish) => {
                        let source = if wish.source == Source::Definition { Source::Key } else { wish.source };
                        (Some(wish.name), naming(Some(source), wish.full_name))
                    }
                    None => (name_by_key(key.as_ref()), naming(None, None)),
                },
                Some(definition_key) => {
                    let name = to_safe(&format!("{} enum", wish.map_or(definition_key, |it| it.name)));
                    (given(name), naming(Some(Source::Key), None))
                }
            };
        }
        let of = owner.unwrap_or(schema);
        let whole = self.as_written(of);
        let definition_key = self.heap.definition_key(of).map(s);
        let key_for_wish = definition_key.as_ref().or(if takes_key { key.as_ref() } else { None });
        let wish = name_of(&self.heap, whole, key_for_wish, self.opts.custom_name.as_ref());
        let is_by_key = wish.as_ref().is_some_and(|it| it.source == Source::Definition) && definition_key.is_none();
        let title = self.heap.r(whole, kw::TITLE).str().cloned();
        let meta = self.heap.meta(whole);
        let origin = meta.and_then(|it| it.origin.clone());
        let is_definition_copy = meta.and_then(|it| it.referenced).map(|it| it.1);
        let is_property = meta.is_some_and(|it| it.written_in.is_some());
        let (wished, source, full_name) = match wish {
            Some(wish) => (Some(wish.name), Some(wish.source), wish.full_name),
            None => (None, None, None),
        };
        let name = wished.clone().or_else(|| {
            let by = definition_key.as_ref().or(key.as_ref()).or(title.as_ref().filter(|it| !it.is_empty()));
            if takes_key { name_by_key(by) } else { None }
        });
        let has_naming =
            wished.is_some() || definition_key.is_some() || title.is_some() || origin.is_some() || is_definition_copy.is_some();
        let naming = if has_naming {
            let source = if is_by_key || (wished.is_none() && definition_key.is_none()) { Some(Source::Key) } else { source };
            Some(Box::new(Naming {
                source,
                full_name: if is_definition_copy == Some(true) { None } else { full_name },
                definition_key,
                title,
                origin,
                is_definition_copy: is_definition_copy == Some(true),
                is_property,
            }))
        } else {
            is_property.then(|| Box::new(Naming { source: Some(Source::Key), is_property, ..Naming::default() }))
        };
        (name, naming)
    }

    fn new_interface(&mut self, schema: Id, scope: Scope) -> T {
        let (mut params, patterns) = self.parse_schema(schema, scope);
        let is_closed = *self.heap.r(schema, kw::ADDITIONAL_PROPERTIES) == V::Bool(false)
            || if self.heap.allowed_names(schema).is_some() {
                self.undeclared_required(schema).is_empty()
            } else {
                self.heap.has(schema, kw::PATTERN_PROPERTIES)
            };
        let bases = self.heap.list_at(schema, kw::EXTENDS).unwrap_or_default();
        let supers: Vec<A> = bases.iter().map(|it| self.parse(it, None, &[])).collect();
        if is_closed && supers.is_empty() && params.iter().all(|it| self.t.pr(*it).is_unreachable || self.t.pr(*it).is_pattern) {
            let param = Param { is_index: true, is_required: true, ..Param::new(self.never_additional, st(INDEX)) };
            params.push(self.t.param(param));
        }
        T::Interface { params, supers, patterns }
    }
    fn is_required(&self, parent: Id, key: &S, property: &V) -> bool {
        let heap = &self.heap;
        if heap.as_obj(property).is_some_and(|it| *heap.r(it, kw::REQUIRED) == V::Bool(true)) {
            return true;
        }
        match heap.r(parent, kw::REQUIRED) {
            V::Ref(id) => heap.entries(*id).iter().any(|it| it.1.is_str(key)),
            value => value.is_str(key),
        }
    }
    fn is_read_only(&self, schema: &V) -> bool {
        self.heap.as_obj(schema).is_some_and(|it| *self.heap.r(it, kw::READ_ONLY) == V::Bool(true))
    }
    fn is_reference(&self, schema: &V, properties: Id, key: K) -> bool {
        let Some(meta) = self.heap.as_obj(schema).and_then(|it| self.heap.meta(it)) else { return false };
        meta.referenced.is_some() && meta.written_in != Some((properties, key))
    }

    fn parse_schema(&mut self, schema: Id, scope: Scope) -> (Vec<P>, Option<Vec<Pattern>>) {
        let patterns = self.heap.obj_at(schema, kw::PATTERN_PROPERTIES);
        let sibling_patterns: Rc<[S]> = patterns.map_or(vec![], |it| self.heap.keys(it).into_iter().map(s).collect()).into();
        let mut params: Vec<Param> = vec![];
        if let Some(properties) = self.heap.obj_at(schema, kw::PROPERTIES) {
            for (key, value) in self.heap.entries(properties) {
                let name = s(key);
                let ast = self.parse(&value, Some(name.clone()), &[]);
                let has_default = self.heap.as_obj(&value).is_some_and(|it| self.heap.has(it, kw::DEFAULT));
                params.push(Param {
                    readonly: self.is_read_only(&value),
                    is_required: self.is_required(schema, &name, &value) || (self.opts.remove_optional_if_default && has_default),
                    default_text: default_of(&self.heap, properties, key).flatten(),
                    sibling_patterns: Some(sibling_patterns.clone()),
                    is_reference: self.is_reference(&value, properties, key),
                    ..Param::new(ast, name)
                });
            }
        }
        let mut pattern_params: Vec<PatternParam> = vec![];
        if let Some(patterns) = patterns {
            for (key, value) in self.heap.entries(patterns) {
                let name = s(key);
                let PatternKeys { keys, is_exact } = keys_of_pattern(&name);
                let ast = self.parse(&value, Some(name.clone()), &[]);
                let param = Param {
                    is_pattern: true,
                    readonly: self.is_read_only(&value),
                    is_reference: self.is_reference(&value, patterns, key),
                    is_required: self.is_required(schema, &name, &value),
                    ..Param::new(ast, name)
                };
                pattern_params.push(PatternParam { keys, is_exact, param });
            }
        }
        let mut unreachable = vec![];
        if self.opts.unreachable_definitions {
            for (key, value) in self.heap.entries_at(schema, kw::DEFS) {
                let key = s(key);
                let ast = self.parse_unreachable_definition(&value, key.clone());
                let is_required = self.is_required(schema, &key, &value);
                unreachable.push(self.t.param(Param { is_required, is_unreachable: true, ..Param::new(ast, key) }));
            }
        }
        let mut result: Vec<P> = params.into_iter().map(|it| self.t.param(it)).collect();
        let undeclared = self.undeclared_required(schema);
        let is_split = self.heap.intersection(schema).is_some();
        result.extend(self.require_keys(&undeclared, &mut |ctx, key| match ctx.find_declaration(schema, k(key), scope) {
            None => Some(ctx.value_type(schema, key, None)),
            Some(declaration) => (!is_split).then(|| ctx.declared_type(&declaration, key)),
        }));
        let rest = self.heap.get(schema, kw::ADDITIONAL_PROPERTIES);
        if let Some(names) = self.heap.allowed_names(schema) {
            let others: Vec<S> =
                names.into_iter().filter(|it| !self.has_property(schema, k(it)) && !undeclared.contains(it)).collect();
            let listed = self.require_keys(&others, &mut |ctx, key| {
                let matching = ctx.matching_patterns(schema, key);
                (rest != V::Bool(false) || !matching.is_empty()).then(|| ctx.value_type(schema, key, Some(matching)))
            });
            for param in &listed {
                (self.t.pm(*param).is_listed, self.t.pm(*param).is_required) = (true, false);
            }
            result.extend(listed);
            result.extend(unreachable);
            return (result, None);
        }
        let of_rest = self.type_of_other_keys(&rest, &pattern_params);
        let is_closed = rest == V::Bool(false) || !(if matches!(rest, V::Undef | V::Null) { self.opts.additional_properties } else { rest.truthy() });
        let listed: HSet<S> = result.iter().map(|it| self.t.pr(*it).key.clone()).collect();
        let parsed = self.parse_patterns(&pattern_params, of_rest, is_closed, &listed);
        result.extend(parsed.named);
        if pattern_params.is_empty() {
            result.extend(unreachable);
            result.extend(parsed.signatures);
            return (result, None);
        }
        result.extend(parsed.signatures);
        result.extend(parsed.declared_only);
        result.extend(unreachable);
        let patterns = pattern_params.iter().enumerate().map(|(i, it)| Pattern {
            ast: it.param.ast,
            pattern: it.param.key.clone(),
            in_key_type: parsed.in_key_types.contains(&i),
        });
        (result, Some(patterns.collect()))
    }

    fn type_of_other_keys(&mut self, rest: &V, patterns: &[PatternParam]) -> Option<Param> {
        let is_open = match rest {
            V::Undef | V::Null => {
                patterns.is_empty()
                    || (self.opts.additional_properties && patterns.iter().all(|it| it.is_exact || matches!(self.t[it.param.ast].t, T::Never)))
            }
            rest => *rest != V::Bool(false),
        };
        if !is_open {
            return None;
        }
        let is_schema = matches!(rest, V::Ref(_));
        let ast = if is_schema { self.parse(rest, Some(st(INDEX)), &[]) } else { self.top_additional };
        Some(Param { is_pattern: true, readonly: is_schema && self.is_read_only(rest), ..Param::new(ast, st(INDEX)) })
    }

    fn parse_patterns(&mut self, patterns: &[PatternParam], rest: Option<Param>, is_closed: bool, listed: &HSet<S>) -> Parsed {
        // (each parameter by its number in `all`, the last being `rest`)
        let mut all: Vec<Param> = patterns.iter().map(|it| it.param.clone()).collect();
        let has_rest = rest.is_some();
        all.extend(rest);
        let of_rest = patterns.len();
        let anything = |t: &Types, it: &Param| matches!(t[it.ast].t, T::Any | T::Unknown);
        let mut named: Vec<Param> = vec![];
        let mut in_key_types = HSet::default();
        let mut declared_only: Vec<usize> = vec![];
        let mut declare = |list: &mut Vec<usize>, one: usize| {
            if !list.contains(&one) {
                list.push(one);
            }
        };
        let is_for_all = !is_closed || patterns.iter().any(|it| it.keys.iter().any(|it| is_any_key(it)));
        let mut of_any: Vec<usize> = vec![];
        let mut of_some: Vec<(usize, Vec<KeyTemplate>)> = vec![];
        let share = |a: &PatternParam, b: &PatternParam| a.keys.iter().any(|x| b.keys.iter().any(|y| may_overlap(x, y)));
        for (i, pattern) in patterns.iter().enumerate() {
            let is_never = matches!(self.t[pattern.param.ast].t, T::Never);
            if !is_for_all && is_never && !patterns.iter().enumerate().any(|(j, it)| i != j && share(pattern, it)) {
                continue;
            }
            let types: Vec<KeyTemplate> = pattern.keys.iter().filter(|it| it.contains(&None)).cloned().collect();
            if is_for_all && (!pattern.is_exact || (!types.is_empty() && anything(&self.t, &pattern.param))) {
                of_any.push(i);
                continue;
            }
            if pattern.is_exact {
                in_key_types.insert(i);
            }
            if types.iter().any(|it| is_any_key(it)) {
                of_any.push(i);
                continue;
            }
            for key in pattern.keys.iter().filter_map(|it| only_key(it)) {
                if listed.contains(key) {
                    declare(&mut declared_only, i);
                    continue;
                }
                let siblings = patterns.iter().enumerate().filter(|it| it.0 != i).map(|it| it.1.param.key.clone()).collect();
                let mut param = Param {
                    is_listed: true,
                    is_pattern: false,
                    is_required: false,
                    key: st(key),
                    sibling_patterns: Some(siblings),
                    ..pattern.param.clone()
                };
                match named.iter_mut().find(|it| *it.key == *key) {
                    Some(other) => {
                        param.ast = self.t.add(T::Intersection { params: vec![other.ast, param.ast], dropped: vec![] });
                        param.readonly &= other.readonly;
                        param.is_reference = false;
                        *other = param;
                    }
                    None => named.push(param),
                }
            }
            if !types.is_empty() {
                of_some.push((i, types));
            }
        }
        // `signaturesOf`
        let mut signatures: Vec<(Vec<KeyTemplate>, Vec<usize>)> = vec![];
        let mut done: Vec<&KeyTemplate> = vec![];
        for key in of_some.iter().flat_map(|it| &it.1) {
            if done.contains(&key) {
                continue;
            }
            done.push(key);
            let (own, others): (Vec<_>, Vec<_>) = of_some.iter().partition(|it| it.1.contains(key));
            let is_exact = own.iter().all(|it| patterns[it.0].is_exact);
            let mut members: Vec<usize> = own.iter().map(|it| it.0).collect();
            members.extend(others.iter().filter(|it| !is_exact && it.1.iter().any(|it| may_overlap(it, key))).map(|it| it.0));
            match signatures.iter_mut().find(|it| it.1.len() == members.len() && members.iter().all(|m| it.1.contains(m))) {
                Some(same) => same.0.push(key.clone()),
                None => signatures.push((vec![key.clone()], members)),
            }
        }
        let mut of_all = of_any;
        if has_rest && patterns.iter().any(|it| it.is_exact && it.keys.iter().any(|it| is_any_key(it))) {
            declare(&mut declared_only, of_rest);
        } else if has_rest {
            if anything(&self.t, &all[of_rest]) {
                of_all.drain(..).for_each(|it| declare(&mut declared_only, it));
            }
            of_all.push(of_rest);
        }
        if !of_all.is_empty() {
            signatures.push((vec![], of_all));
        }
        for (_, members) in signatures.iter().filter(|it| it.1.len() > 1) {
            members.iter().for_each(|it| declare(&mut declared_only, *it));
        }
        let signatures = signatures.into_iter().map(|(key_types, members)| {
            let ast = if members.len() == 1 {
                all[members[0]].ast
            } else {
                let params = members.iter().map(|it| all[*it].ast).collect();
                self.t.add(Ast { key_name: Some(st(INDEX)), ..T::Union { params, dropped: vec![], of_patterns: true }.into() })
            };
            Param {
                is_index: true,
                readonly: members.iter().all(|it| all[*it].readonly),
                is_required: true,
                key_types,
                ..Param::new(ast, st(INDEX))
            }
        });
        let signatures: Vec<Param> = signatures.collect();
        Parsed {
            named: named.into_iter().map(|it| self.t.param(it)).collect(),
            signatures: signatures.into_iter().map(|it| self.t.param(it)).collect(),
            declared_only: declared_only.into_iter().map(|it| self.t.param(all[it].clone())).collect(),
            in_key_types,
        }
    }
}

struct Parsed {
    named: Vec<P>,
    signatures: Vec<P>,
    declared_only: Vec<P>,
    in_key_types: HSet<usize>,
}
struct Walk {
    named: bool,
    done: HSet<A>,
    roots: Vec<A>,
    path: Vec<A>,
}
