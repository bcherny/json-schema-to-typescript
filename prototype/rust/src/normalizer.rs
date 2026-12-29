//! normalizer.ts, members.ts and the rules of validator.ts. Without `not` and `if`
use crate::core::*;
use crate::ctx::*;
use crate::names::*;
use crate::references::js_string;
use crate::resolver::*;
use crate::said::*;
use crate::text::*;
use rustc_hash::FxHashMap as HMap;
use std::rc::Rc;

const MAX_DEPENDENCIES: usize = 5;
const MAX_NAMES: usize = 10_000;
const APPLICATORS: [K; 3] = [kw::ALL_OF, kw::ANY_OF, kw::ONE_OF];

#[derive(Default)]
struct Found {
    extends: bool,
    item_limits: bool,
    nullable: bool,
}

impl Heap {
    /// `schema` and what it is made of: `withParts`
    pub fn with_parts(&self, schema: Id) -> Vec<Id> {
        let mut parts = vec![schema];
        let mut i = 0;
        while i < parts.len() {
            for key in [kw::ALL_OF, kw::ANY_OF, kw::EXTENDS, kw::ONE_OF] {
                for part in self.flat(self.r(parts[i], key)).iter().filter_map(|it| self.as_obj(it)) {
                    if !parts.contains(&part) {
                        parts.push(part);
                    }
                }
            }
            i += 1;
        }
        parts
    }
    fn has_default(&self, schema: Id, key: K) -> bool {
        self.with_parts(schema).iter().any(|it| {
            let properties = self.obj_at(*it, kw::PROPERTIES);
            properties.and_then(|it| self.obj_at(it, key)).is_some_and(|it| self.has(it, kw::DEFAULT))
        })
    }
    pub fn allowed_names(&self, schema: Id) -> Option<Vec<S>> {
        if !self.has(schema, kw::PROPERTY_NAMES) || self.r(schema, kw::EXTENDS).truthy() {
            return None;
        }
        let names = self.strings_in(self.r(schema, kw::PROPERTY_NAMES), &mut vec![])?;
        (self.count_names(&V::Ref(schema), &mut vec![]) <= MAX_NAMES).then_some(names)
    }
    fn count_names(&self, schema: &V, seen: &mut Vec<Id>) -> usize {
        let Some(id) = self.as_obj(schema).filter(|it| !seen.contains(it)) else { return 1 };
        seen.push(id);
        let own = self.strings_in(self.r(id, kw::PROPERTY_NAMES), &mut vec![]).map_or(0, |it| it.len()).max(1);
        own.saturating_mul(self.count_names(self.r(id, kw::ADDITIONAL_PROPERTIES), seen))
    }
    fn strings_in(&self, schema: &V, seen: &mut Vec<Id>) -> Option<Vec<S>> {
        if *schema == V::Bool(false) {
            return Some(vec![]);
        }
        let id = self.as_obj(schema).filter(|it| !seen.contains(it))?;
        let value = self.r(id, kw::CONST);
        let values = if value.given() { Some(vec![value.clone()]) } else { self.list_at(id, kw::ENUM) };
        if let Some(values) = values {
            let mut strings = values.iter().filter_map(|it| it.str().cloned()).collect();
            dedupe(&mut strings);
            return Some(strings);
        }
        if self.r(id, kw::TYPE).is_str("null") {
            return Some(vec![]);
        }
        seen.push(id);
        let mut lists_in = |key: K| -> Vec<Option<Vec<S>>> {
            self.as_arr(self.r(id, key)).map_or(vec![None], |it| it.iter().map(|it| self.strings_in(it, seen)).collect())
        };
        let lists = lists_in(kw::ANY_OF);
        let found = if lists.iter().all(Option::is_some) {
            let mut all = lists.into_iter().flatten().flatten().collect();
            dedupe(&mut all);
            Some(all)
        } else {
            lists_in(kw::ALL_OF).into_iter().flatten().next()
        };
        seen.pop();
        found
    }
    pub fn members_of(&self, schema: Id) -> Vec<Id> {
        APPLICATORS.iter().flat_map(|it| self.schemas_at(schema, *it)).collect()
    }
    fn is_object_type(&self, schema: Id) -> bool {
        self.has(schema, kw::PROPERTIES) || has_type(self, schema, "object") || has_type(self, schema, "any")
    }
    fn is_array_type(&self, schema: Id) -> bool {
        self.has(schema, kw::ITEMS) || has_type(self, schema, "array") || has_type(self, schema, "any")
    }
    fn is_type_undef_or(&self, schema: Id, name: &str) -> bool {
        let value = self.r(schema, kw::TYPE);
        value.is_undef() || value.is_str(name)
    }
    fn key_count(&self, value: &V) -> usize {
        match value {
            V::Ref(id) => self.keys(*id).len(),
            V::Str(text) => text.len(),
            _ => 0,
        }
    }
    fn has_own_keys(&self, schema: Id) -> bool {
        self.is_type_undef_or(schema, "object") && self.obj_at(schema, kw::PROPERTIES).is_some()
    }
    fn is_closed_object(&self, schema: &V, closes: bool, known: &mut HMap<Id, bool>) -> bool {
        let Some(id) = self.as_obj(schema) else { return false };
        if let Some(known) = known.get(&id) {
            return *known;
        }
        known.insert(id, false);
        let rest = self.r(id, kw::ADDITIONAL_PROPERTIES);
        let list = |key: K| self.as_arr(self.r(id, key));
        let is = *rest == V::Bool(false)
            || (rest.is_undef() && closes && self.has_own_keys(id))
            || list(kw::ALL_OF).is_some_and(|it| it.iter().any(|it| self.is_closed_object(it, closes, known)))
            || [kw::ANY_OF, kw::ONE_OF].iter().any(|it| {
                list(*it).is_some_and(|it| !it.is_empty() && it.iter().all(|it| self.is_closed_object(it, closes, known)))
            });
        known.insert(id, is);
        is
    }
}

struct Closing {
    to_close: Vec<Id>,
    inside: Vec<(Id, Vec<Id>)>,
}

impl Ctx {
    pub fn validate(&mut self, root: Id) {
        let mut errors: Vec<Vec<String>> = vec![vec![]; 5];
        self.traverse(root, &mut |ctx, schema, key, it| {
            let heap = &ctx.heap;
            let lists = (heap.as_arr(heap.r(schema, kw::ENUM)), heap.as_arr(heap.r(schema, kw::TS_ENUM_NAMES)));
            let (max, min) = (heap.r(schema, kw::MAX_ITEMS).num(), heap.r(schema, kw::MIN_ITEMS).num());
            let is_broken = [
                matches!(lists, (Some(values), Some(names)) if values.len() != names.len()),
                lists.1.is_some_and(|names| (1..names.len()).any(|i| names[..i].contains(&names[i]))),
                matches!((max, min), (Some(max), Some(min)) if max < min),
                max.is_some_and(|it| it < 0.0),
                min.is_some_and(|it| it < 0.0),
            ];
            for (i, _) in is_broken.iter().enumerate().filter(|it| *it.1) {
                errors[i].push(format!("Error at key \"{}\": rule {i}", key.map_or(st("null"), s)));
            }
        });
        let errors = errors.concat();
        if !errors.is_empty() {
            fail(errors.join("\n"));
        }
    }

    fn collect_schemas(&mut self) -> Vec<Id> {
        let mut schemas = vec![];
        self.traverse(self.root, &mut |ctx, schema, it, parent| {
            if ctx.heap.is_schema_like(schema, parent) {
                schemas.push(schema);
            }
        });
        schemas
    }

    ////////////////////////////////////////////     members.ts

    fn has_name(&self, schema: Id) -> bool {
        self.heap.shared(schema) || [kw::TITLE, kw::ID, kw::LEGACY_ID].iter().any(|it| self.heap.r(schema, *it).truthy())
    }
    fn close_members(&mut self, schemas: &[Id]) -> Option<Closing> {
        let heap = &self.heap;
        if !self.opts.additional_properties || !schemas.iter().any(|it| *heap.r(*it, kw::ADDITIONAL_PROPERTIES) == V::Bool(false)) {
            return None;
        }
        let mut known = HMap::default();
        let mut is_closed = |it: Id| heap.is_closed_object(&V::Ref(it), false, &mut known);
        let only_in_closed = self.find_parts(schemas, &mut is_closed);
        let unnamed_in = |schema: Id| -> Vec<Id> {
            let members = heap.members_of(schema).into_iter();
            members.filter(|it| only_in_closed.contains(it) && !self.has_name(*it) && !self.paths.contains_key(it)).collect()
        };
        let mut unnamed: Vec<Id> = vec![];
        let mut seen = IdSet::default();
        for schema in schemas.iter().filter(|it| is_closed(**it)) {
            unnamed.extend(unnamed_in(*schema).into_iter().filter(|it| seen.insert(*it)));
        }
        let mut inside = vec![];
        let mut i = 0;
        while i < unnamed.len() {
            let member = unnamed[i];
            i += 1;
            let within = unnamed_in(member);
            unnamed.extend(within.iter().filter(|it| seen.insert(**it)));
            inside.push((member, if is_closed(member) { vec![] } else { within }));
        }
        const ABOUT_OTHERS: [K; 9] = [
            kw::ADDITIONAL_PROPERTIES, kw::PATTERN_PROPERTIES, kw::UNEVALUATED_PROPERTIES, kw::PROPERTY_NAMES,
            kw::MIN_PROPERTIES, kw::ENUM, kw::CONST, kw::EXTENDS, kw::TS_TYPE,
        ];
        let is_just_properties = |it: &Id| {
            heap.has_own_keys(*it)
                && heap.key_count(heap.r(*it, kw::PROPERTIES)) > 0
                && ABOUT_OTHERS.iter().all(|key| !heap.has(*it, *key))
        };
        Some(Closing { to_close: unnamed.into_iter().filter(is_just_properties).collect(), inside })
    }
    fn find_parts(&self, schemas: &[Id], is_whole: &mut dyn FnMut(Id) -> bool) -> IdSet {
        let heap = &self.heap;
        let members: IdSet = schemas.iter().flat_map(|it| heap.members_of(*it)).collect();
        let mut seen = IdSet::default();
        let mut alone = vec![];
        let mut add = |alone: &mut Vec<Id>, one: Id| {
            if seen.insert(one) {
                alone.push(one);
            }
        };
        add(&mut alone, self.root);
        schemas.iter().filter(|it| !members.contains(it)).for_each(|it| add(&mut alone, *it));
        for schema in schemas {
            for (key, value) in &heap.o(*schema).e {
                if matches!(*key, kw::DEFINITIONS | kw::DEFS | kw::ALL_OF | kw::ANY_OF | kw::ONE_OF) {
                    continue;
                }
                if let V::Ref(id) = value {
                    add(&mut alone, *id);
                    for (_, value) in heap.entries(*id) {
                        if let V::Ref(id) = value {
                            add(&mut alone, id);
                        }
                    }
                }
            }
        }
        let mut i = 0;
        while i < alone.len() {
            let schema = alone[i];
            i += 1;
            if heap.is_obj(schema) && !is_whole(schema) {
                heap.members_of(schema).into_iter().for_each(|it| add(&mut alone, it));
            }
        }
        let mut parts = IdSet::default();
        let mut pending: Vec<Id> = schemas.iter().filter(|it| is_whole(**it)).flat_map(|it| heap.members_of(*it)).collect();
        while let Some(part) = pending.pop() {
            if parts.insert(part) {
                pending.extend(heap.members_of(part));
            }
        }
        parts.retain(|it| !seen.contains(it));
        parts
    }
    fn close_unless_named(&mut self, closing: Closing) {
        let left: IdSet = self.collect_schemas().into_iter().collect();
        let mut closed = closing.to_close;
        closed.retain(|it| *self.heap.r(*it, kw::ADDITIONAL_PROPERTIES) == V::Bool(true));
        closed.iter().for_each(|it| self.heap.set(*it, kw::ADDITIONAL_PROPERTIES, V::Bool(false)));
        let custom_name = self.opts.custom_name.as_ref().unwrap();
        let is_named = |it: Id| custom_name(&self.heap, it, None).is_some_and(|it| !to_safe(&it).is_empty());
        let inside: HMap<Id, Vec<Id>> = closing.inside.iter().cloned().collect();
        let mut pending: Vec<Id> = closing.inside.iter().map(|it| it.0).filter(|it| left.contains(it) && is_named(*it)).collect();
        let mut open = IdSet::default();
        while let Some(schema) = pending.pop() {
            if open.insert(schema) {
                pending.extend(inside.get(&schema).into_iter().flatten());
            }
        }
        closed.iter().filter(|it| open.contains(it)).for_each(|it| self.heap.set(*it, kw::ADDITIONAL_PROPERTIES, V::Bool(true)));
    }

    ////////////////////////////////////////////     normalizer.ts

    pub fn normalize(&mut self) {
        if !self.opts.additional_properties {
            self.find_only_bases();
        }
        let schemas = self.collect_schemas();
        let mut closing = self.close_members(&schemas);
        if self.opts.custom_name.is_none() {
            for schema in closing.take().map_or(vec![], |it| it.to_close) {
                self.heap.set(schema, kw::ADDITIONAL_PROPERTIES, V::Bool(false));
            }
        }
        drop(schemas);
        let root = self.root;
        let mut found = Found::default();
        self.traverse(root, &mut |ctx, schema, it, parent| {
            found.extends |= ctx.heap.has(schema, kw::EXTENDS);
            found.item_limits |= ctx.heap.has(schema, kw::MIN_ITEMS) || ctx.heap.has(schema, kw::MAX_ITEMS);
            found.nullable |= ctx.heap.has(schema, kw::NULLABLE);
            ctx.first_rules(schema, parent);
        });
        if found.item_limits || found.extends {
            self.traverse(root, &mut |ctx, schema, _, _| ctx.item_rules(schema));
        }
        self.traverse(root, &mut |ctx, schema, _, _| ctx.third_rules(schema));
        if found.nullable || found.extends || !self.opts.format_types.is_empty() {
            self.traverse(root, &mut |ctx, schema, key, it| {
                ctx.expand_nullable(schema, key);
                let heap = &mut ctx.heap;
                if !heap.has(schema, kw::TYPE) && heap.format_type(schema, &ctx.opts).is_some() && heap.is_shapeless(schema) {
                    heap.set(schema, kw::TYPE, V::Str(st("string")));
                }
            });
        }
        if let Some(closing) = closing {
            self.close_unless_named(closing);
        }
        let mut definition_keys: HMap<Id, K> = HMap::default();
        for (key, value) in self.heap.entries_at(root, kw::DEFS) {
            if let V::Ref(id) = value {
                definition_keys.entry(id).or_insert(key);
            }
        }
        self.traverse(root, &mut |ctx, schema, _, _| {
            ctx.drop_shapeless_members(schema, &definition_keys);
            ctx.heap.apply_schema_typing(schema);
        });
        for (definition, key) in definition_keys {
            let meta = self.heap.mm(definition);
            meta.definition_key = Some(key);
            meta.origin = Some(Rc::new(Origin { key: Some(s(key)), ..Origin::default() }));
        }
    }

    fn find_only_bases(&mut self) {
        let mut bases = IdSet::default();
        let mut others = IdSet::default();
        others.insert(self.root);
        self.traverse(self.root, &mut |ctx, schema, _, _| {
            for keyword in HOLDING.filter(|it| holds_schemas(*it)) {
                let V::Ref(held) = ctx.heap.get(schema, keyword) else { continue };
                let is_list = !ctx.heap.is_obj(held);
                if keyword == kw::EXTENDS && !is_list {
                    bases.insert(held);
                } else if is_list || holds(keyword) == Some(Holds::Map) {
                    others.extend(ctx.heap.entries(held).iter().filter_map(|it| if let V::Ref(id) = it.1 { Some(id) } else { None }));
                } else {
                    others.insert(held);
                }
            }
        });
        bases.retain(|it| !others.contains(it));
        self.only_bases = Some(bases);
    }

    fn first_rules(&mut self, schema: Id, parent: Option<Id>) {
        let heap = &mut self.heap;
        // `null`
        if let (Some(values), Some(types)) = (heap.as_arr(heap.r(schema, kw::ENUM)), heap.as_arr(heap.r(schema, kw::TYPE))) {
            if values.contains(&V::Null) && types.iter().any(|it| it.is_str("null")) {
                let types = types.iter().filter(|it| !it.is_str("null")).cloned().collect();
                let types = heap.arr(types);
                heap.set(schema, kw::TYPE, types);
            }
        }
        // unary types
        if heap.as_arr(heap.r(schema, kw::TYPE)).is_some_and(|it| it.len() == 1) {
            match heap.unwrap_type(heap.r(schema, kw::TYPE)) {
                V::Undef => heap.del(schema, kw::TYPE),
                value => heap.set(schema, kw::TYPE, value),
            }
        }
        self.keep_types(schema, parent);
        self.constrain_members(schema);
        let heap = &mut self.heap;
        // `{additionalProperties: true}`
        if heap.is_type_undef_or(schema, "object") {
            for key in [kw::ALL_OF, kw::ANY_OF, kw::ONE_OF, kw::EXTENDS] {
                if !heap.has(schema, key) {
                    continue;
                }
                for member in heap.flat(heap.r(schema, key)) {
                    let Some(member) = heap.as_obj(&member) else { continue };
                    let is_true = |it| *heap.r(member, it) == V::Bool(true);
                    if (is_true(kw::ADDITIONAL_PROPERTIES) || is_true(kw::UNEVALUATED_PROPERTIES))
                        && !heap.has(member, kw::TYPE)
                        && heap.is_shapeless(member)
                    {
                        heap.set(member, kw::TYPE, V::Str(st("object")));
                    }
                }
            }
        }
        // `required`
        if (heap.is_object_type(schema) && !heap.has(schema, kw::REQUIRED)) || *heap.r(schema, kw::REQUIRED) == V::Bool(false) {
            let none = heap.arr(vec![]);
            heap.set(schema, kw::REQUIRED, none);
        }
        // `unevaluatedProperties`
        if heap.has(schema, kw::UNEVALUATED_PROPERTIES) {
            let rest = heap.get(schema, kw::UNEVALUATED_PROPERTIES);
            let folds = heap.emits_what_it_evaluates(&V::Ref(schema), &mut IdSet::default())
                && (matches!(rest, V::Bool(_)) || !APPLICATORS.iter().any(|it| heap.r(schema, *it).truthy()));
            if !heap.has(schema, kw::ADDITIONAL_PROPERTIES) && folds {
                heap.set(schema, kw::ADDITIONAL_PROPERTIES, rest);
            }
            heap.del(schema, kw::UNEVALUATED_PROPERTIES);
        }
        // `prefixItems`
        if heap.as_arr(heap.r(schema, kw::PREFIX_ITEMS)).is_some() && heap.as_arr(heap.r(schema, kw::ITEMS)).is_none() {
            if heap.has(schema, kw::ITEMS) {
                heap.set(schema, kw::ADDITIONAL_ITEMS, heap.get(schema, kw::ITEMS));
            }
            heap.set(schema, kw::ITEMS, heap.get(schema, kw::PREFIX_ITEMS));
            heap.del(schema, kw::PREFIX_ITEMS);
        }
        self.default_additional_properties(schema);
        let heap = &mut self.heap;
        // `additionalItems`
        if heap.as_arr(heap.r(schema, kw::ITEMS)).is_some() && !heap.has(schema, kw::ADDITIONAL_ITEMS) {
            let rest = heap.get(schema, kw::UNEVALUATED_ITEMS);
            const EVALUATING: [K; 8] =
                [kw::DYNAMIC_REF, kw::RECURSIVE_REF, kw::ALL_OF, kw::ANY_OF, kw::ONE_OF, kw::IF, kw::DEPENDENT_SCHEMAS, kw::CONTAINS];
            let is_rest = (matches!(rest, V::Bool(_)) || heap.as_obj(&rest).is_some()) && !EVALUATING.iter().any(|it| heap.has(schema, *it));
            heap.set(schema, kw::ADDITIONAL_ITEMS, if is_rest { rest } else { V::Bool(true) });
        }
        self.expand_dependencies(schema);
        let heap = &mut self.heap;
        // `minProperties`
        if let (Some(min), Some(properties)) = (heap.r(schema, kw::MIN_PROPERTIES).num(), heap.obj_at(schema, kw::PROPERTIES)) {
            if *heap.r(schema, kw::ADDITIONAL_PROPERTIES) == V::Bool(false) && !heap.has(schema, kw::PATTERN_PROPERTIES) {
                let names: Vec<S> = heap.o(properties).e.iter().filter(|it| it.1 != V::Bool(false)).map(|it| s(it.0)).collect();
                if !names.is_empty() && min >= names.len() as f64 {
                    let names = heap.strs(&names);
                    heap.set(schema, kw::REQUIRED, names);
                }
            }
        }
        // `id`
        let is_schema = heap.is_schema_like(schema, parent);
        if is_schema && heap.r(schema, kw::LEGACY_ID).truthy() {
            let id = heap.get(schema, kw::LEGACY_ID);
            if !heap.r(schema, kw::ID).truthy() || *heap.r(schema, kw::ID) == id {
                heap.set(schema, kw::ID, id);
                heap.del(schema, kw::LEGACY_ID);
            }
        }
        if is_schema {
            self.add_id(schema);
        }
        self.limit_items(schema, parent);
    }

    fn with_other_types(&mut self, members: Vec<V>, types: &[S], holder: Id) -> V {
        let mut rest = vec![];
        let mut groups: Vec<(Vec<S>, Vec<V>)> = vec![];
        for member in &members {
            let others = match self.heap.said_types(member) {
                Some(said) if said.is_implied => without(types, &said.types),
                _ => vec![],
            };
            if others.is_empty() {
                rest.push(member.clone());
            } else if let Some(group) = groups.iter_mut().find(|it| it.0 == others) {
                group.1.push(member.clone());
            } else {
                groups.push((others, vec![member.clone()]));
            }
        }
        for (others, members) in groups {
            let member = match members[..] {
                [V::Ref(one)] => one,
                _ => {
                    let list = self.heap.arr(members);
                    self.heap.object([(kw::ALL_OF, list)])
                }
            };
            rest.push(V::Ref(self.heap.or_other_types(member, others, holder)));
        }
        self.heap.arr(rest)
    }
    fn keep_types(&mut self, schema: Id, parent: Option<Id>) {
        let heap = &mut self.heap;
        if !heap.is_schema_like(schema, parent) || heap.has(schema, kw::TS_TYPE) || heap.has(schema, kw::REF) {
            return;
        }
        heap.said_types(&V::Ref(schema));
        let named = heap.named_types(schema).unwrap_or_default();
        if let (Some(members), false) = (heap.list_at(schema, kw::ALL_OF), named.is_empty()) {
            let list = self.with_other_types(members, &named, schema);
            self.heap.set(schema, kw::ALL_OF, list);
        }
        let heap = &mut self.heap;
        if heap.has(schema, kw::TYPE) || heap.has(schema, kw::EXTENDS) {
            return;
        }
        let own = heap.implied_types(schema);
        let mut implied = own.clone();
        if own.is_empty() {
            for key in [kw::ANY_OF, kw::ONE_OF] {
                for member in heap.list_at(schema, key).unwrap_or_default() {
                    implied.extend(heap.said_types(&member).map_or(vec![], |it| it.types.clone()));
                }
            }
        }
        let default = heap.r(schema, kw::DEFAULT);
        let is_primitive_default = !heap.is_compound(schema) && matches!(default, V::Bool(_) | V::Num(_) | V::Str(_));
        let types = if !named.is_empty() {
            named
        } else if is_primitive_default {
            let mut types = own.clone();
            types.push(heap.type_of_value(default));
            types
        } else {
            own.clone()
        };
        if implied.is_empty() || (without(&types, &implied).is_empty() && own.len() < 2) {
            return;
        }
        if heap.r(schema, kw::ENUM).truthy() || heap.has(schema, kw::CONST) {
            const KEYS: [K; 6] =
                [kw::PROPERTIES, kw::PATTERN_PROPERTIES, kw::ADDITIONAL_PROPERTIES, kw::REQUIRED, kw::ITEMS, kw::PREFIX_ITEMS];
            for key in KEYS {
                if key != kw::REQUIRED || heap.as_arr(heap.r(schema, kw::REQUIRED)).is_some() {
                    heap.del(schema, key);
                }
            }
        } else {
            let value = heap.type_value(names(&types));
            heap.set(schema, kw::TYPE, value);
        }
    }

    fn constrain_members(&mut self, schema: Id) {
        let value = self.heap.get(schema, kw::TYPE);
        let is_list = self.heap.as_arr(&value).is_some();
        if (value.str().is_none() && !is_list) || ![kw::ANY_OF, kw::ONE_OF].iter().any(|it| self.heap.r(schema, *it).truthy()) {
            return;
        }
        let bounds = self.heap.flat(&value);
        let mut at = Constrain { value, is_list, bounds, made: IdSet::default() };
        let mut seen = vec![schema];
        self.constrain(schema, kw::ANY_OF, &mut seen, &mut at);
        self.constrain(schema, kw::ONE_OF, &mut seen, &mut at);
    }
    fn copy_of(&mut self, member: Id, value: Option<V>, at: &mut Constrain) -> Id {
        let copy = self.heap.copy(member);
        if let Some(value) = value {
            self.heap.set(copy, kw::TYPE, value);
        }
        self.heap.copy_name_for_id(member, copy);
        at.made.insert(copy);
        if let Some(limits) = self.heap.meta(member).and_then(|it| it.item_limits.clone()) {
            self.heap.mm(copy).item_limits = Some(limits);
        }
        copy
    }
    fn settle(&mut self, node: Id, made: &IdSet) {
        for (_, value) in self.heap.entries(node) {
            if let V::Ref(held) = value {
                if !made.contains(&held) {
                    self.heap.n[held as usize].shared = true;
                }
            }
        }
    }
    fn constrain(&mut self, owner: Id, key: K, seen: &mut Vec<Id>, at: &mut Constrain) -> bool {
        let V::Ref(list) = self.heap.get(owner, key) else { return false };
        let members = self.heap.list(list).to_vec();
        let owned = !at.made.contains(&owner) && !self.heap.shared(list);
        let mut changed = false;
        let mut constrained: Vec<V> = vec![];
        for value in members {
            let member = match self.heap.as_obj(&value) {
                Some(member) if !seen.contains(&member) => member,
                _ => {
                    constrained.push(value);
                    continue;
                }
            };
            let dereferenced = self.paths.contains_key(&member);
            if !self.heap.has(member, kw::TYPE) {
                if !at.is_list && !at.value.is_str("object") && !self.heap.has_own_type(member) && !dereferenced {
                    changed = true;
                    let bound = at.value.clone();
                    constrained.push(V::Ref(self.copy_of(member, Some(bound), at)));
                    continue;
                }
                let has = |ctx: &Ctx, it| ctx.heap.r(member, it).truthy();
                if dereferenced || !(has(self, kw::ANY_OF) || has(self, kw::ONE_OF)) {
                    constrained.push(value);
                    continue;
                }
                let target = if owned && !self.heap.shared(member) { member } else { self.copy_of(member, None, at) };
                seen.push(member);
                let any = self.constrain(target, kw::ANY_OF, seen, at);
                let one = self.constrain(target, kw::ONE_OF, seen, at);
                seen.pop();
                if [kw::ANY_OF, kw::ONE_OF].iter().any(|it| self.heap.as_arr(self.heap.r(target, *it)).is_some_and(Vec::is_empty)) {
                    changed = true;
                } else if target == member || !(any || one) {
                    constrained.push(value);
                } else {
                    changed = true;
                    constrained.push(V::Ref(target));
                }
                continue;
            }
            match self.heap.narrow_type(member, &at.bounds) {
                Narrowed::Never => changed = true,
                Narrowed::To(types) if !dereferenced => {
                    changed = true;
                    let narrowed = self.heap.type_value(types);
                    constrained.push(V::Ref(self.copy_of(member, Some(narrowed), at)));
                }
                _ => constrained.push(value),
            }
        }
        if !changed {
            return false;
        }
        let made: Vec<Id> =
            constrained.iter().filter_map(|it| if let V::Ref(id) = it { Some(*id) } else { None }).filter(|it| at.made.contains(it)).collect();
        if owned {
            self.heap.n[list as usize].kind = Kind::Arr(constrained);
        } else if let V::Ref(new) = self.heap.arr(constrained) {
            at.made.insert(new);
            self.heap.set(owner, key, V::Ref(new));
            self.settle(new, &at.made);
        }
        for member in made {
            self.settle(member, &at.made);
        }
        true
    }

    fn default_additional_properties(&mut self, schema: Id) {
        let heap = &mut self.heap;
        if !heap.is_object_type(schema) || heap.has(schema, kw::ADDITIONAL_PROPERTIES) || heap.has(schema, kw::PATTERN_PROPERTIES) {
            return;
        }
        let is_open = self.opts.additional_properties;
        let is_empty = [kw::PROPERTIES, kw::REQUIRED, kw::EXTENDS].iter().all(|it| heap.key_count(heap.r(schema, *it)) == 0);
        if !is_open && is_empty && self.only_bases.as_ref().unwrap().contains(&schema) {
            heap.del(schema, kw::REQUIRED);
            return;
        }
        const NAMING: [K; 17] = [
            kw::PROPERTIES, kw::UNEVALUATED_PROPERTIES, kw::ALL_OF, kw::ANY_OF, kw::ONE_OF, kw::NOT, kw::IF, kw::THEN, kw::ELSE,
            kw::DEPENDENCIES, kw::DEPENDENT_REQUIRED, kw::DEPENDENT_SCHEMAS, kw::REF, kw::DYNAMIC_REF, kw::RECURSIVE_REF, kw::CONST,
            kw::ENUM,
        ];
        let has_names = heap.allowed_names(schema).is_some();
        let names_keys = !is_empty
            || heap.r(schema, kw::MAX_PROPERTIES).num() == Some(0.0)
            || has_names
            || NAMING.iter().any(|it| heap.has(schema, *it));
        let value = is_open || !names_keys || has_names;
        heap.set(schema, kw::ADDITIONAL_PROPERTIES, V::Bool(value));
    }

    fn required_dependencies(&self, schema: Id) -> Vec<(K, Vec<S>)> {
        let heap = &self.heap;
        if !heap.has(schema, kw::DEPENDENCIES) && !heap.has(schema, kw::DEPENDENT_REQUIRED) {
            return vec![];
        }
        if !has_type(heap, schema, "object") && !(!heap.has(schema, kw::TYPE) && heap.obj_at(schema, kw::PROPERTIES).is_some()) {
            return vec![];
        }
        [kw::DEPENDENCIES, kw::DEPENDENT_REQUIRED]
            .iter()
            .flat_map(|it| heap.entries_at(schema, *it))
            .filter_map(|(key, value)| {
                let list = heap.as_arr(&value)?;
                list.iter().all(|it| it.str().is_some()).then(|| (key, list.iter().filter_map(|it| it.str().cloned()).collect()))
            })
            .collect()
    }
    fn find_too_many(&mut self) {
        let mut too_many = IdSet::default();
        self.traverse(self.root, &mut |ctx, schema, _, _| {
            let mut together = vec![schema];
            let mut i = 0;
            while i < together.len() {
                let one = together[i];
                i += 1;
                let mut parts = ctx.heap.schemas_at(one, kw::ALL_OF);
                parts.extend(ctx.heap.flat(ctx.heap.r(one, kw::EXTENDS)).iter().filter_map(|it| ctx.heap.as_obj(it)));
                parts.extend(ctx.heap.meta(one).and_then(|it| it.made_of.as_ref()).map(|it| it.0));
                for part in parts {
                    if !together.contains(&part) {
                        together.push(part);
                    }
                }
            }
            if together.iter().map(|it| ctx.required_dependencies(*it).len()).sum::<usize>() > MAX_DEPENDENCIES {
                too_many.extend(together);
            }
        });
        self.too_many = Some(too_many);
    }
    fn expand_dependencies(&mut self, schema: Id) {
        let lists = self.required_dependencies(schema);
        if lists.is_empty() {
            return;
        }
        let given = self.heap.strs_at(schema, kw::REQUIRED).unwrap_or_default();
        let mut required = given.clone();
        dedupe(&mut required);
        let mut i = 0;
        while i < required.len() {
            let key = k(&required[i]);
            i += 1;
            for one in lists.iter().filter(|it| it.0 == key).flat_map(|it| &it.1) {
                if !required.contains(one) {
                    required.push(one.clone());
                }
            }
        }
        if required.len() > given.len() {
            let list = self.heap.strs(&required);
            self.heap.set(schema, kw::REQUIRED, list);
        }
        if self.too_many.is_none() {
            self.find_too_many();
        }
        if self.too_many.as_ref().unwrap().contains(&schema) {
            return;
        }
        let removes_optional = self.opts.remove_optional_if_default;
        let heap = &mut self.heap;
        let other_types =
            if heap.as_arr(heap.r(schema, kw::TYPE)).is_some() { without(&heap.strs_at(schema, kw::TYPE).unwrap(), &[st("object")]) } else { vec![] };
        let mut unions = vec![];
        for (key, needed) in lists {
            let name = s(key);
            let others: Vec<S> = needed.into_iter().filter(|it| *it != name && !required.contains(it)).collect();
            let properties = heap.obj_at(schema, kw::PROPERTIES);
            let is_known = other_types.is_empty() || others.iter().all(|it| properties.is_some_and(|p| heap.has(p, k(it))));
            if others.is_empty() || !is_known || (removes_optional && heap.has_default(schema, key)) {
                continue;
            }
            let never = heap.object([(key, V::Bool(false))]);
            let none = heap.arr(vec![]);
            let either = heap.object([
                (kw::PROPERTIES, V::Ref(never)),
                (kw::ADDITIONAL_PROPERTIES, V::Bool(false)),
                (kw::REQUIRED, none),
            ]);
            let or = heap.obj(Map::default());
            if let (false, Some(properties)) = (other_types.is_empty(), properties) {
                let picked = others.iter().map(|it| (k(it), heap.get(properties, k(it)))).collect();
                let picked = heap.obj(picked);
                carry_defaults(heap, picked, &[properties]);
                heap.set(or, kw::PROPERTIES, V::Ref(picked));
            }
            heap.set(or, kw::ADDITIONAL_PROPERTIES, V::Bool(false));
            let others = heap.strs(&others);
            heap.set(or, kw::REQUIRED, others);
            let mut members = vec![either, or];
            if !other_types.is_empty() {
                members.push(heap.any_of_types(&other_types, schema));
            }
            let members = heap.ids(&members);
            unions.push(V::Ref(heap.object([(kw::ANY_OF, members)])));
        }
        if unions.is_empty() {
            return;
        }
        let is_in_parts = *heap.r(schema, kw::ADDITIONAL_PROPERTIES) == V::Bool(false)
            && !heap.r(schema, kw::EXTENDS).truthy()
            && heap.with_parts(schema).iter().any(|it| heap.r(*it, kw::PROPERTIES).truthy() || heap.r(*it, kw::PATTERN_PROPERTIES).truthy());
        if !is_in_parts && !heap.has(schema, kw::PROPERTIES) {
            let none = heap.obj(Map::default());
            heap.set(schema, kw::PROPERTIES, V::Ref(none));
        }
        let mut all = heap.list_at(schema, kw::ALL_OF).unwrap_or_default();
        all.extend(unions);
        let all = heap.arr(all);
        heap.set(schema, kw::ALL_OF, all);
    }

    fn add_id(&mut self, schema: Id) {
        let heap = &mut self.heap;
        let has_id = heap.r(schema, kw::ID).truthy();
        if !has_id && schema == self.root {
            heap.set(schema, kw::ID, V::Str(root_name_from_file(&self.file)));
            return;
        }
        let Some(name) = self.paths.get(&schema) else { return };
        let is_nameable = heap.is_array_type(schema) || heap.is_object_type(schema);
        let is_id = is_nameable && !has_id && type_name(heap.r(schema, kw::TITLE)).is_empty() && !heap.r(schema, kw::TS_TYPE).truthy();
        heap.mm(schema).referenced = Some((is_id, leads_to_definition(name)));
        if is_id {
            heap.set(schema, kw::ID, V::Str(to_safe(&just_name(name))));
        }
        if is_nameable {
            self.paths.remove(&schema);
        }
    }

    fn limit_items(&mut self, schema: Id, parent: Option<Id>) {
        let heap = &mut self.heap;
        if !heap.is_array_type(schema) {
            return;
        }
        let (min, max) = (heap.get(schema, kw::MIN_ITEMS), heap.get(schema, kw::MAX_ITEMS));
        if (min.given() || max.given()) && heap.meta(schema).is_none_or(|it| it.item_limits.is_none()) {
            heap.mm(schema).item_limits = Some((min.clone(), max.clone()));
        }
        let ignores = self.opts.ignore_min_max;
        let tuple = heap.as_arr(heap.r(schema, kw::ITEMS)).map(|it| it.len());
        if min.given() && ignores {
            match (tuple, min.num()) {
                (Some(length), Some(min)) => heap.set(schema, kw::MIN_ITEMS, V::Num(min.min(length as f64))),
                _ => heap.del(schema, kw::MIN_ITEMS),
            }
        }
        if max.given() && (ignores || self.opts.max_items == -1.0) {
            heap.del(schema, kw::MAX_ITEMS);
        }
        if !ignores || tuple.is_some() {
            let min = heap.r(schema, kw::MIN_ITEMS).num().unwrap_or(0.0);
            heap.set(schema, kw::MIN_ITEMS, V::Num(min));
        }
        if ignores || self.opts.max_items == -1.0 {
            return;
        }
        let mut multiplier = 1.0;
        if let Some(parent) = parent {
            if *heap.r(parent, kw::ITEMS) == V::Ref(schema)
                && heap.is_array_type(parent)
                && !heap.r(schema, kw::ID).truthy()
                && !heap.r(schema, kw::TITLE).truthy()
            {
                let array = heap.meta(parent).and_then(|it| it.array_holder).unwrap_or(parent);
                let own = heap.meta(array).and_then(|it| it.items_multiplier).unwrap_or(1.0);
                let min = heap.r(array, kw::MIN_ITEMS).num().filter(|it| *it != 0.0).unwrap_or(1.0);
                multiplier = own * heap.r(array, kw::MAX_ITEMS).num().unwrap_or(min);
            }
        }
        if multiplier != 1.0 {
            heap.mm(schema).items_multiplier = Some(multiplier);
        }
        let min = heap.r(schema, kw::MIN_ITEMS).num().unwrap_or(0.0);
        if heap.r(schema, kw::MAX_ITEMS).num().is_some_and(|max| (max - min) * multiplier > self.opts.max_items) {
            heap.del(schema, kw::MAX_ITEMS);
        }
    }

    fn item_rules(&mut self, schema: Id) {
        let heap = &mut self.heap;
        if !self.opts.ignore_min_max {
            let max = heap.r(schema, kw::MAX_ITEMS).num().filter(|it| *it >= 0.0);
            let min = heap.r(schema, kw::MIN_ITEMS).num().filter(|it| *it > 0.0);
            let items = heap.get(schema, kw::ITEMS);
            if items.truthy() && heap.as_arr(&items).is_none() && (max.is_some() || min.is_some()) {
                let length = max.filter(|it| *it != 0.0).or(min).unwrap_or(0.0) as usize;
                let list = heap.arr(vec![items.clone(); length]);
                heap.set(schema, kw::ITEMS, list);
                heap.set(schema, kw::ADDITIONAL_ITEMS, if max.is_some() { V::Bool(false) } else { items });
            }
            if let (Some(items), Some(max)) = (heap.as_arr(heap.r(schema, kw::ITEMS)), max) {
                if max < items.len() as f64 {
                    let items = heap.arr(items[..max as usize].to_vec());
                    heap.set(schema, kw::ITEMS, items);
                }
            }
        }
        if let Some((min, max)) = heap.meta(schema).and_then(|it| it.item_limits.clone()) {
            heap.mm(schema).item_limits = None;
            let is_array = !heap.has(schema, kw::TS_TYPE)
                && !has_type(heap, schema, "any")
                && (!heap.has(schema, kw::TYPE) || has_type(heap, schema, "array"));
            let shows_max = is_array && heap.r(schema, kw::MAX_ITEMS).num().is_some();
            let own = heap.r(schema, kw::MIN_ITEMS);
            let shows_min = is_array
                && own.given()
                && *own == min
                && (heap.as_arr(heap.r(schema, kw::ITEMS)).is_none_or(|it| own.num().unwrap_or(0.0) <= it.len() as f64)
                    || (shows_max && *heap.r(schema, kw::ADDITIONAL_ITEMS) != V::Bool(false)));
            let mut tags = vec![];
            if min.given() && !shows_min {
                tags.push(format!("@minItems {}", js_string(heap, &min)));
            }
            if max.given() && !shows_max {
                tags.push(format!("@maxItems {}", js_string(heap, &max)));
            }
            let description = heap.get(schema, kw::DESCRIPTION);
            if !tags.is_empty() && matches!(description, V::Undef | V::Null | V::Str(_)) {
                let tags = tags.join("\n");
                let text = match description.str().filter(|it| !it.is_empty()) {
                    Some(text) => format!("{text}\n\n{tags}"),
                    None => tags,
                };
                heap.set(schema, kw::DESCRIPTION, V::Str(st(text)));
            }
        }
        if heap.has(schema, kw::EXTENDS) && (*heap.r(schema, kw::EXTENDS) == V::Null || heap.as_arr(heap.r(schema, kw::EXTENDS)).is_some_and(Vec::is_empty)) {
            heap.del(schema, kw::EXTENDS);
        }
    }

    fn third_rules(&mut self, schema: Id) {
        let heap = &mut self.heap;
        let base = heap.get(schema, kw::EXTENDS);
        if base.given() && base != V::Null && heap.as_arr(&base).is_none() {
            let list = heap.arr(vec![base]);
            heap.set(schema, kw::EXTENDS, list);
        }
        if let Some(members) = heap.as_arr(heap.r(schema, kw::ALL_OF)) {
            if members.contains(&V::Ref(schema)) {
                let members = members.iter().filter(|it| **it != V::Ref(schema)).cloned().collect();
                let members = heap.arr(members);
                heap.set(schema, kw::ALL_OF, members);
            }
        }
        if heap.r(schema, kw::DEFINITIONS).truthy() && !heap.r(schema, kw::DEFS).truthy() {
            heap.set(schema, kw::DEFS, heap.get(schema, kw::DEFINITIONS));
            heap.del(schema, kw::DEFINITIONS);
        }
        if heap.has(schema, kw::CONST) {
            let value = heap.get(schema, kw::CONST);
            let list = heap.arr(vec![value]);
            heap.set(schema, kw::ENUM, list);
            heap.mm(schema).from_const = true;
            heap.del(schema, kw::CONST);
        }
        if self.opts.infer_string_enum_keys
            && heap.r(schema, kw::TYPE).is_str("string")
            && !heap.has(schema, kw::TS_ENUM_NAMES)
            && heap.as_arr(heap.r(schema, kw::ENUM)).is_some_and(|it| it.iter().all(|it| it.str().is_some()))
            && !heap.meta(schema).is_some_and(|it| it.from_const)
        {
            let all = heap.strs_at(schema, kw::ENUM).unwrap();
            let mut distinct = all.clone();
            dedupe(&mut distinct);
            let names = heap.strs(&distinct);
            if distinct.len() < all.len() {
                heap.set(schema, kw::ENUM, names.clone());
            }
            heap.set(schema, kw::TS_ENUM_NAMES, names);
        }
    }

    fn expand_nullable(&mut self, schema: Id, key: Option<K>) {
        if !self.heap.has(schema, kw::NULLABLE) {
            return;
        }
        let dereferenced = self.paths.get(&schema).filter(|it| !it.is_empty()).map(|it| st(just_name(it)));
        let is_dereferenced = self.paths.contains_key(&schema);
        let is_number = |it: &str| it.trim().is_empty() || it.trim().parse::<f64>().is_ok_and(|n| !n.is_nan());
        let enum_name = dereferenced.or_else(|| key.map(s).filter(|it| !is_number(it)));
        let enum_name = enum_name.map(|it| if is_address(&it) { to_safe(&it) } else { it });
        let Some(inner) = normalize_nullable(&mut self.heap, schema, enum_name.as_deref()) else { return };
        let heap = &mut self.heap;
        let has_names = heap.has(inner, kw::TS_ENUM_NAMES);
        if has_names && schema != self.root && heap.r(schema, kw::ID).str().is_some_and(|it| is_address(it)) {
            if type_name(heap.r(inner, kw::TITLE)).is_empty() {
                heap.set(inner, kw::ID, heap.get(schema, kw::ID));
                heap.copy_name_for_id(schema, inner);
            }
            heap.del(schema, kw::ID);
        } else if heap.has(inner, kw::ID) && !is_dereferenced {
            heap.mm(inner).named_by_key = true;
        }
        if has_names {
            if let Some(origin) = heap.origin(schema) {
                heap.mm(inner).origin = Some(origin);
            }
            if let Some(defs) = heap.obj_at(self.root, kw::DEFS) {
                for (key, value) in heap.entries(defs) {
                    if value == V::Ref(schema) {
                        heap.set(defs, key, V::Ref(inner));
                    }
                }
            }
        }
    }

    fn drop_shapeless_members(&mut self, schema: Id, definition_keys: &HMap<Id, K>) {
        let heap = &mut self.heap;
        let V::Ref(list) = heap.get(schema, kw::ALL_OF) else { return };
        let Some(members) = heap.as_arr(&V::Ref(list)).cloned() else { return };
        let (kept, dropped): (Vec<V>, Vec<V>) = members.into_iter().partition(|it| {
            heap.as_obj(it).is_none_or(|member| {
                let key = definition_keys.get(&member).copied().or(heap.definition_key(member)).map(s);
                !heap.is_shapeless(member) || name_of(heap, member, key.as_ref(), self.opts.custom_name.as_ref()).is_some()
            })
        });
        if dropped.is_empty() {
            return;
        }
        note_dropped(heap, if kept.is_empty() { schema } else { list }, dropped);
        if kept.is_empty() {
            heap.del(schema, kw::ALL_OF);
        } else {
            heap.n[list as usize].kind = Kind::Arr(kept);
        }
    }
}

struct Constrain {
    value: V,
    is_list: bool,
    bounds: Vec<V>,
    made: IdSet,
}

impl Heap {
    pub fn format_type(&self, schema: Id, opts: &Opts) -> Option<S> {
        if opts.format_types.is_empty() {
            return None;
        }
        self.r(schema, kw::FORMAT).str().and_then(|it| opts.format_types.get(it)).cloned()
    }
    fn emits_what_it_evaluates(&self, schema: &V, seen: &mut IdSet) -> bool {
        let Some(id) = self.as_obj(schema).filter(|it| seen.insert(*it)) else { return true };
        ![kw::IF, kw::DEPENDENT_SCHEMAS, kw::DYNAMIC_REF, kw::RECURSIVE_REF].iter().any(|it| self.has(id, *it))
            && APPLICATORS.iter().all(|it| self.as_arr(self.r(id, *it)).is_none_or(|it| it.iter().all(|it| self.emits_what_it_evaluates(it, seen))))
    }
}
