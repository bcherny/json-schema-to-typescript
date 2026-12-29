//! saidTypes.ts, typesOfSchema.ts and the parts of utils.ts about types
use crate::core::*;
use std::rc::Rc;

pub enum Narrowed {
    Same,
    Never,
    To(Vec<V>),
}

pub const TYPE_NAMES: [&str; 8] = ["any", "array", "boolean", "integer", "null", "number", "object", "string"];
pub fn is_type_name(value: &V) -> bool {
    match value {
        V::Null => true,
        V::Str(name) => TYPE_NAMES.contains(&&**name),
        _ => false,
    }
}
pub fn names(list: &[S]) -> Vec<V> {
    list.iter().map(|it| V::Str(it.clone())).collect()
}

impl Heap {
    pub fn unwrap_type(&self, value: &V) -> V {
        match self.as_arr(value).map(|it| &it[..]) {
            Some([only]) => match self.as_obj(only) {
                Some(schema) => self.get(schema, kw::TYPE),
                None => only.clone(),
            },
            _ => value.clone(),
        }
    }
    /// A `type` of one or several names
    pub fn type_value(&mut self, mut types: Vec<V>) -> V {
        if types.len() == 1 { types.pop().unwrap() } else { self.arr(types) }
    }
    /// The value as a list, or a list of it
    pub fn flat(&self, value: &V) -> Vec<V> {
        self.as_arr(value).cloned().unwrap_or_else(|| vec![value.clone()])
    }
    fn narrow_list(&self, types: &[V], is_list: bool, bounds: &[V]) -> Narrowed {
        if bounds.iter().any(|it| it.is_str("any")) {
            return Narrowed::Same;
        }
        let has = |name: &str| bounds.iter().any(|it| it.is_str(name));
        let narrowed: Vec<V> = types
            .iter()
            .filter_map(|name| {
                let stays = bounds.contains(name)
                    || (name.is_str("integer") && has("number"))
                    || !(is_type_name(name) || (is_list && self.as_obj(name).is_some()));
                if stays { Some(name.clone()) } else { (name.is_str("number") && has("integer")).then(|| V::Str(st("integer"))) }
            })
            .collect();
        if narrowed.is_empty() {
            Narrowed::Never
        } else if narrowed == types {
            Narrowed::Same
        } else {
            Narrowed::To(narrowed)
        }
    }
    pub fn narrow_type(&self, schema: Id, bounds: &[V]) -> Narrowed {
        let value = self.unwrap_type(self.r(schema, kw::TYPE));
        if value.is_undef() || value.is_str("any") {
            return Narrowed::Same;
        }
        self.narrow_list(&self.flat(&value), self.as_arr(&value).is_some(), bounds)
    }
    pub fn admits_type(&self, schema: &V, bounds: &[V], seen: &mut Vec<Id>) -> bool {
        let Some(id) = self.as_obj(schema).filter(|it| !seen.contains(it)) else { return *schema != V::Bool(false) };
        if matches!(self.narrow_type(id, bounds), Narrowed::Never) {
            return false;
        }
        seen.push(id);
        [kw::ANY_OF, kw::ONE_OF]
            .iter()
            .all(|it| self.as_arr(self.r(id, *it)).is_none_or(|it| it.iter().any(|it| self.admits_type(it, bounds, seen))))
    }

    ////////////////////////////////////////////     saidTypes.ts

    pub fn said_types(&mut self, schema: &V) -> Option<Rc<Said>> {
        let id = self.as_obj(schema)?;
        if let Some(known) = self.said.get(&id) {
            return known.clone();
        }
        self.said.insert(id, None);
        let found = self.find_said_types(id).map(Rc::new);
        self.said.insert(id, found.clone());
        found
    }
    fn find_said_types(&mut self, schema: Id) -> Option<Said> {
        if self.has(schema, kw::TS_TYPE) || self.has(schema, kw::REF) {
            return None;
        }
        if let Some(mut types) = self.named_types(schema) {
            if self.has(schema, kw::TYPE) && *self.r(schema, kw::NULLABLE) == V::Bool(true) && !types.iter().any(|it| &**it == "null") {
                types.push(st("null"));
            }
            return Some(Said { types, is_implied: false });
        }
        let mut implied = self.implied_types(schema);
        if self.as_arr(self.r(schema, kw::REQUIRED)).is_some_and(|it| !it.is_empty()) {
            implied.push(st("object"));
        }
        for member in self.list_at(schema, kw::ALL_OF).unwrap_or_default() {
            implied.extend(self.said_types(&member).map_or(vec![], |it| it.types.clone()));
        }
        for key in [kw::ANY_OF, kw::ONE_OF] {
            let members: Vec<_> = self.list_at(schema, key).unwrap_or_default().iter().map(|it| self.said_types(it)).collect();
            if members.iter().all(Option::is_some) {
                implied.extend(members.iter().flatten().flat_map(|it| it.types.clone()));
            }
        }
        dedupe(&mut implied);
        (!implied.is_empty()).then_some(Said { types: implied, is_implied: true })
    }
    pub fn named_types(&mut self, schema: Id) -> Option<Vec<S>> {
        let value = self.unwrap_type(self.r(schema, kw::TYPE));
        let enumerated = self.list_at(schema, kw::ENUM);
        if value.given() {
            let types = self.flat(&value);
            if !types.iter().all(|it| it.str().is_some() && !it.is_str("any") && is_type_name(it)) {
                return None;
            }
            let mut types: Vec<S> = types.iter().map(|it| it.str().unwrap().clone()).collect();
            if enumerated.is_some_and(|it| it.contains(&V::Null)) && !types.iter().any(|it| &**it == "null") {
                types.push(st("null"));
            }
            return Some(types);
        }
        let values = if self.has(schema, kw::CONST) { Some(vec![self.get(schema, kw::CONST)]) } else { enumerated };
        let mut all: Vec<Vec<S>> = vec![];
        if let Some(values) = values {
            let mut types = values.iter().map(|it| self.type_of_value(it)).collect();
            dedupe(&mut types);
            all.push(types);
        }
        for member in self.list_at(schema, kw::ALL_OF).unwrap_or_default() {
            all.extend(self.said_types(&member).filter(|it| !it.is_implied).map(|it| it.types.clone()));
        }
        let implied = self.implied_types(schema);
        for key in [kw::ANY_OF, kw::ONE_OF] {
            all.extend(self.list_at(schema, key).and_then(|it| self.types_of_any(&it, &implied)));
        }
        all.into_iter().reduce(|a, b| self.common(a, b))
    }
    fn types_of_any(&mut self, members: &[V], others: &[S]) -> Option<Vec<S>> {
        let all: Vec<_> = members.iter().filter(|it| **it != V::Bool(false)).map(|it| self.said_types(it)).collect();
        if all.iter().all(|it| it.as_ref().is_none_or(|it| it.is_implied)) || (others.is_empty() && all.iter().any(Option::is_none)) {
            return None;
        }
        let mut types = all.iter().flat_map(|it| it.as_ref().map_or(others.to_vec(), |it| it.types.clone())).collect();
        dedupe(&mut types);
        Some(types)
    }
    pub fn implied_types(&self, schema: Id) -> Vec<S> {
        let mut types = vec![];
        if self.has(schema, kw::PROPERTIES)
            || self.has(schema, kw::PATTERN_PROPERTIES)
            || self.obj_at(schema, kw::ADDITIONAL_PROPERTIES).is_some_and(|it| !self.is_shapeless(it))
        {
            types.push(st("object"));
        }
        if self.has(schema, kw::ITEMS) || self.has(schema, kw::PREFIX_ITEMS) {
            types.push(st("array"));
        }
        types
    }
    fn common(&self, a: Vec<S>, b: Vec<S>) -> Vec<S> {
        if a.is_empty() || b.is_empty() {
            return vec![];
        }
        match self.narrow_list(&names(&a), true, &names(&b)) {
            Narrowed::Same => a,
            Narrowed::Never => vec![],
            Narrowed::To(types) => types.iter().filter_map(|it| it.str().cloned()).collect(),
        }
    }
    pub fn type_of_value(&self, value: &V) -> S {
        st(match value {
            V::Null => "null",
            V::Bool(_) => "boolean",
            V::Num(_) => "number",
            V::Str(_) => "string",
            V::Ref(id) if !self.is_obj(*id) => "array",
            V::Undef => "undefined",
            _ => "object",
        })
    }
    /// A schema for what `member` is for, and for any value of the `others`
    pub fn or_other_types(&mut self, member: Id, others: Vec<S>, holder: Id) -> Id {
        let any = self.any_of_types(&others, holder);
        let list = self.ids(&[member, any]);
        let schema = self.object([(kw::ANY_OF, list)]);
        self.mm(schema).made_of = Some(Rc::new((member, others, holder)));
        schema
    }
    pub fn any_of_types(&mut self, types: &[S], holder: Id) -> Id {
        let value = self.type_value(names(types));
        let schema = self.object([(kw::TYPE, value)]);
        let has = |name: &str| types.iter().any(|it| &**it == name);
        if has("object") {
            self.set(schema, kw::ADDITIONAL_PROPERTIES, V::Bool(true));
        }
        let items = self.get(holder, kw::ITEMS);
        if has("array") && self.as_arr(&items).is_none() && !self.has(holder, kw::PREFIX_ITEMS) && items.given() {
            self.set(schema, kw::ITEMS, items);
        }
        if has("string") && self.has(holder, kw::FORMAT) {
            self.set(schema, kw::FORMAT, self.get(holder, kw::FORMAT));
        }
        self.mm(schema).array_holder = Some(holder);
        schema
    }
}
pub fn dedupe(list: &mut Vec<S>) {
    let mut seen: Vec<S> = vec![];
    list.retain(|it| {
        let is_new = !seen.contains(it);
        if is_new {
            seen.push(it.clone());
        }
        is_new
    });
}
/// The types in `types` that `others` don't have
pub fn without(types: &[S], others: &[S]) -> Vec<S> {
    let has = |name: &str| others.iter().any(|it| &**it == name);
    types.iter().filter(|it| !has(it) && !(&***it == "integer" && has("number"))).cloned().collect()
}

////////////////////////////////////////////     typesOfSchema.ts

pub mod ty {
    pub const ALL_OF: u32 = 1;
    pub const ANY: u32 = 1 << 1;
    pub const ANY_OF: u32 = 1 << 2;
    pub const BOOLEAN: u32 = 1 << 3;
    pub const NAMED_ENUM: u32 = 1 << 4;
    pub const NAMED_SCHEMA: u32 = 1 << 5;
    pub const NEVER: u32 = 1 << 6;
    pub const NULL: u32 = 1 << 7;
    pub const NUMBER: u32 = 1 << 8;
    pub const OBJECT: u32 = 1 << 9;
    pub const ONE_OF: u32 = 1 << 10;
    pub const REFERENCE: u32 = 1 << 11;
    pub const STRING: u32 = 1 << 12;
    pub const TYPED_ARRAY: u32 = 1 << 13;
    pub const UNION: u32 = 1 << 14;
    pub const UNNAMED_ENUM: u32 = 1 << 15;
    pub const UNNAMED_SCHEMA: u32 = 1 << 16;
    pub const UNTYPED_ARRAY: u32 = 1 << 17;
    pub const CUSTOM_TYPE: u32 = 1 << 18;
}
/// In the order of the types
pub fn bits(mut types: u32) -> impl Iterator<Item = u32> {
    std::iter::from_fn(move || {
        let bit = types & types.wrapping_neg();
        types &= types.wrapping_sub(1);
        (bit != 0).then_some(bit)
    })
}

impl Heap {
    pub fn is_compound(&self, schema: Id) -> bool {
        self.as_arr(self.r(schema, kw::TYPE)).is_some() || [kw::ALL_OF, kw::ANY_OF, kw::ONE_OF].iter().any(|it| self.has(schema, *it))
    }
    pub fn allows_anything(&self, schema: &V) -> bool {
        *schema == V::Bool(true) || self.as_obj(schema).is_some_and(|it| self.o(it).e.iter().all(|it| is_descriptive(it.0)))
    }
    pub fn is_shapeless(&self, schema: Id) -> bool {
        !self.has(schema, kw::REF)
            && !self.allows_anything(self.r(schema, kw::NOT))
            && self.o(schema).e.iter().all(|(key, value)| {
                !is_structural(*key) || value.is_undef() || (*key == kw::ADDITIONAL_PROPERTIES && *value == V::Bool(true))
            })
    }
    fn matched_types(&self, schema: Id) -> u32 {
        let map = self.o(schema);
        let mut types = 0;
        let value = self.r(schema, kw::TYPE);
        let is_list = self.as_arr(value).is_some();
        let has_enum = self.has(schema, kw::ENUM);
        let has_names = self.has(schema, kw::TS_ENUM_NAMES);
        let mut add = |bit: u32, is: bool| types |= if is { bit } else { 0 };
        add(ty::ALL_OF, map.get(kw::ALL_OF).is_some());
        add(ty::ANY, value.is_str("any"));
        add(ty::ANY_OF, !is_list && self.has(schema, kw::ANY_OF));
        add(ty::ONE_OF, !is_list && self.has(schema, kw::ONE_OF));
        add(ty::NAMED_ENUM, has_enum && has_names);
        add(ty::NULL, value.is_str("null") || *value == V::Null);
        add(ty::REFERENCE, self.has(schema, kw::REF));
        add(ty::UNION, is_list);
        let has_items = self.has(schema, kw::ITEMS);
        add(ty::TYPED_ARRAY, has_items && (!value.truthy() || value.is_str("array")));
        add(ty::UNTYPED_ARRAY, !has_items && value.is_str("array"));
        if !has_enum {
            let default = if value.is_undef() && !self.is_compound(schema) { self.r(schema, kw::DEFAULT) } else { &V::Undef };
            add(ty::BOOLEAN, value.is_str("boolean") || matches!(default, V::Bool(_)));
            add(ty::NUMBER, value.is_str("integer") || value.is_str("number") || matches!(default, V::Num(_)));
            add(ty::STRING, value.is_str("string") || matches!(default, V::Str(_)));
        } else {
            let is_for = ["boolean", "integer", "number", "string"].iter().any(|it| value.is_str(it));
            add(ty::UNNAMED_ENUM, !has_names && (!value.truthy() || is_for));
        }
        let is_object = value.is_str("object");
        let rest = self.obj_at(schema, kw::ADDITIONAL_PROPERTIES);
        if is_object || value.is_undef() {
            let has_shape = self.has(schema, kw::PATTERN_PROPERTIES)
                || self.has(schema, kw::PROPERTIES)
                || rest.is_some_and(|it| !self.is_shapeless(it));
            add(if self.has(schema, kw::ID) { ty::NAMED_SCHEMA } else { ty::UNNAMED_SCHEMA }, has_shape);
        }
        const OTHERS: [K; 6] = [kw::ALL_OF, kw::ANY_OF, kw::ONE_OF, kw::PATTERN_PROPERTIES, kw::PROPERTIES, kw::REQUIRED];
        add(ty::OBJECT, is_object && rest.is_none() && !OTHERS.iter().any(|it| self.r(schema, *it).truthy()));
        types
    }
    pub fn types_of_schema(&self, schema: Id) -> u32 {
        if self.r(schema, kw::TS_TYPE).truthy() {
            return ty::CUSTOM_TYPE;
        }
        if self.allows_anything(self.r(schema, kw::NOT)) {
            return ty::NEVER;
        }
        match self.matched_types(schema) {
            0 if self.is_shapeless(schema) => ty::ANY,
            0 => ty::UNNAMED_SCHEMA,
            types => types,
        }
    }
    pub fn has_own_type(&self, schema: Id) -> bool {
        self.r(schema, kw::TS_TYPE).truthy() || self.matched_types(schema) != 0
    }
    pub fn apply_schema_typing(&mut self, schema: Id) {
        let all = self.types_of_schema(schema);
        if all.count_ones() == 1 {
            self.n[schema as usize].types = all;
            return;
        }
        self.n[schema as usize].types = all & !ty::ALL_OF;
        let mut map = Map::default();
        for key in [kw::ID, kw::DESCRIPTION, k("name"), kw::TITLE, kw::ALL_OF] {
            let value = self.get(schema, key);
            if value.given() {
                map.set(key, value);
                self.del(schema, key);
            }
        }
        if map.get(kw::ALL_OF).is_none() {
            map.set(kw::ALL_OF, self.arr(vec![]));
        }
        map.set(kw::REQUIRED, self.arr(vec![]));
        map.set(kw::ADDITIONAL_PROPERTIES, V::Bool(false));
        let intersection = self.obj(map);
        self.n[intersection as usize].types = ty::ALL_OF;
        self.mm(schema).intersection = Some(intersection);
    }
}
