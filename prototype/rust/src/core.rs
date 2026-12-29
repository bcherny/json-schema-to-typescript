//! JSON values as JavaScript has them: objects with an identity, that can be shared, changed and lead back to
//! themselves, with keys in JavaScript's order. The compiler is a port of code that depends on all of that.
use rustc_hash::{FxHashMap, FxHashSet};
use std::cell::RefCell;
use std::rc::Rc;

pub type S = Rc<str>;
pub type Id = u32;
/// An interned key. With the top bit set, it is an array index, which JavaScript puts before all other keys
pub type K = u32;
const INDEX: u32 = 1 << 31;

#[derive(Clone, Debug, PartialEq, Default)]
pub enum V {
    #[default]
    Undef,
    Null,
    Bool(bool),
    Num(f64),
    Str(S),
    Ref(Id),
    /// A `$ref` that was linked: its number in `links`
    Link(u32),
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub enum VKey {
    Tag(u8),
    Num(u64),
    Str(S),
    Ref(Id),
}

impl V {
    pub fn is_undef(&self) -> bool {
        matches!(self, V::Undef)
    }
    pub fn given(&self) -> bool {
        !self.is_undef()
    }
    pub fn str(&self) -> Option<&S> {
        if let V::Str(s) = self { Some(s) } else { None }
    }
    pub fn num(&self) -> Option<f64> {
        if let V::Num(n) = self { Some(*n) } else { None }
    }
    pub fn is_str(&self, text: &str) -> bool {
        matches!(self, V::Str(s) if &**s == text)
    }
    pub fn truthy(&self) -> bool {
        match self {
            V::Undef | V::Null | V::Bool(false) => false,
            V::Num(n) => *n != 0.0 && !n.is_nan(),
            V::Str(s) => !s.is_empty(),
            _ => true,
        }
    }
    pub fn key(&self) -> VKey {
        match self {
            V::Undef => VKey::Tag(0),
            V::Null => VKey::Tag(1),
            V::Bool(false) => VKey::Tag(2),
            V::Bool(true) => VKey::Tag(3),
            V::Num(n) => VKey::Num(if *n == 0.0 { 0 } else { n.to_bits() }),
            V::Str(s) => VKey::Str(s.clone()),
            V::Ref(id) => VKey::Ref(*id),
            V::Link(n) => VKey::Num(u64::MAX - *n as u64),
        }
    }
}

////////////////////////////////////////////     keys

struct Interner {
    names: Vec<S>,
    numbers: FxHashMap<S, K>,
}

thread_local! {
    static INTERNER: RefCell<Interner> = RefCell::new({
        let mut interner = Interner { names: vec![], numbers: FxHashMap::default() };
        for (i, name) in NAMES.iter().enumerate() {
            let name: S = Rc::from(*name);
            interner.names.push(name.clone());
            interner.numbers.insert(name, i as K);
        }
        interner
    });
}

fn index_of(text: &str) -> Option<u32> {
    let bytes = text.as_bytes();
    if bytes.is_empty() || bytes.len() > 10 || !bytes.iter().all(u8::is_ascii_digit) || (bytes[0] == b'0' && bytes.len() > 1) {
        return None;
    }
    text.parse::<u32>().ok().filter(|n| *n < INDEX)
}

/// The key with this name
pub fn k(text: &str) -> K {
    if let Some(n) = index_of(text) {
        return INDEX | n;
    }
    INTERNER.with_borrow_mut(|interner| {
        if let Some(found) = interner.numbers.get(text) {
            return *found;
        }
        let name: S = Rc::from(text);
        let number = interner.names.len() as K;
        interner.names.push(name.clone());
        interner.numbers.insert(name, number);
        number
    })
}

pub fn index_key(i: usize) -> K {
    INDEX | i as u32
}

/// The name of a key
pub fn s(key: K) -> S {
    if key & INDEX != 0 {
        return Rc::from((key & !INDEX).to_string());
    }
    INTERNER.with_borrow(|interner| interner.names[key as usize].clone())
}

pub fn st(text: impl AsRef<str>) -> S {
    Rc::from(text.as_ref())
}

////////////////////////////////////////////     objects

#[derive(Clone, Default, Debug)]
pub struct Map {
    pub e: Vec<(K, V)>,
    index: Option<Box<FxHashMap<K, u32>>>,
}

const LARGE: usize = 24;

impl Map {
    pub fn pos(&self, key: K) -> Option<usize> {
        match &self.index {
            Some(index) => index.get(&key).map(|i| *i as usize),
            None => self.e.iter().position(|e| e.0 == key),
        }
    }
    pub fn get(&self, key: K) -> Option<&V> {
        self.pos(key).map(|i| &self.e[i].1)
    }
    pub fn set(&mut self, key: K, value: V) {
        if let Some(i) = self.pos(key) {
            self.e[i].1 = value;
            return;
        }
        if key & INDEX != 0 {
            let at = self.e.iter().position(|e| e.0 & INDEX == 0 || e.0 > key).unwrap_or(self.e.len());
            let is_last = at == self.e.len();
            self.e.insert(at, (key, value));
            if !is_last {
                return self.reindex();
            }
        } else {
            self.e.push((key, value));
        }
        match &mut self.index {
            Some(index) => {
                index.insert(key, self.e.len() as u32 - 1);
            }
            None if self.e.len() > LARGE => self.reindex(),
            None => {}
        }
    }
    pub fn del(&mut self, key: K) {
        if let Some(i) = self.pos(key) {
            self.e.remove(i);
            self.reindex();
        }
    }
    fn reindex(&mut self) {
        self.index = (self.e.len() > LARGE)
            .then(|| Box::new(self.e.iter().enumerate().map(|(i, e)| (e.0, i as u32)).collect()));
    }
}

impl FromIterator<(K, V)> for Map {
    fn from_iter<T: IntoIterator<Item = (K, V)>>(entries: T) -> Map {
        let mut map = Map::default();
        entries.into_iter().for_each(|(key, value)| map.set(key, value));
        map
    }
}

#[derive(Clone, Debug)]
pub enum Kind {
    Obj(Map),
    Arr(Vec<V>),
}

/// What the TypeScript keeps under symbols. A copy of an object doesn't have it
#[derive(Clone, Default)]
pub struct Meta {
    pub intersection: Option<Id>,
    pub definition_key: Option<K>,
    pub origin: Option<Rc<Origin>>,
    /// (isId, isDefinition)
    pub referenced: Option<(bool, bool)>,
    /// (properties, key)
    pub written_in: Option<(Id, K)>,
    pub named_by_key: bool,
    pub name_for_id: Option<S>,
    pub unresolved: Option<S>,
    // what the TypeScript has in a `WeakMap`
    pub item_limits: Option<(V, V)>,
    pub items_multiplier: Option<f64>,
    pub made_of: Option<Rc<(Id, Vec<S>, Id)>>,
    pub array_holder: Option<Id>,
    pub from_const: bool,
    pub dropped: Vec<V>,
    pub written: Option<Rc<FxHashMap<K, Default_>>>,
}
/// The default of a property, as text. `Some(None)`: not clear
pub type Default_ = Option<Option<S>>;

#[derive(Debug)]
pub struct Said {
    pub types: Vec<S>,
    pub is_implied: bool,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Origin {
    pub file: Option<S>,
    pub key: Option<S>,
    pub within: Vec<S>,
    pub groups: Vec<S>,
}

pub struct Node {
    pub kind: Kind,
    pub shared: bool,
    /// A bit for each `SchemaType`
    pub types: u32,
    pub meta: Option<Box<Meta>>,
}

pub type IdSet = FxHashSet<Id>;

/// An error in the schema. Unwinds to `compile`
pub struct UserError(pub String);
pub fn fail(message: impl Into<String>) -> ! {
    std::panic::resume_unwind(Box::new(UserError(message.into())))
}

////////////////////////////////////////////     keywords

pub const TYPED: u8 = 1;
pub const REFINES: u8 = 2;
pub const META: u8 = 4;
pub const ANNOTATION: u8 = 8;
pub const FALLBACK: u8 = 16;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Holds {
    Schema,
    SchemaOrBoolean,
    SchemaOrArray,
    Array,
    Map,
    Json,
    Data,
}

macro_rules! keywords {
    ($(($id:ident, $name:expr, $holds:ident, $flags:expr)),* ; $($other:ident = $text:expr),* $(,)?) => {
        #[allow(non_camel_case_types, clippy::upper_case_acronyms)]
        #[repr(u32)]
        enum Number { $($id,)* COUNT, $($other,)* }
        pub mod kw {
            use super::{K, Number};
            $(pub const $id: K = Number::$id as K;)*
            $(pub const $other: K = Number::$other as K;)*
        }
        const NAMES: &[&str] = &[$($name,)* "\0", $($text,)*];
        const KEYWORD_COUNT: usize = Number::COUNT as usize;
        static KEYWORDS: [(Holds, u8); KEYWORD_COUNT] = [$((Holds::$holds, $flags),)*];
    };
}

keywords! {
    (ANY_OF, "anyOf", Array, TYPED),
    (ALL_OF, "allOf", Array, TYPED),
    (ONE_OF, "oneOf", Array, TYPED),
    (PROPERTIES, "properties", Map, TYPED),
    (PATTERN_PROPERTIES, "patternProperties", Map, TYPED),
    (ADDITIONAL_PROPERTIES, "additionalProperties", SchemaOrBoolean, TYPED),
    (UNEVALUATED_PROPERTIES, "unevaluatedProperties", SchemaOrBoolean, REFINES),
    (ITEMS, "items", SchemaOrArray, TYPED),
    (PREFIX_ITEMS, "prefixItems", Array, TYPED),
    (ADDITIONAL_ITEMS, "additionalItems", SchemaOrBoolean, REFINES),
    (UNEVALUATED_ITEMS, "unevaluatedItems", SchemaOrBoolean, REFINES),
    (PROPERTY_NAMES, "propertyNames", SchemaOrBoolean, REFINES),
    (DEPENDENCIES, "dependencies", Map, 0),
    (DEPENDENT_REQUIRED, "dependentRequired", Data, REFINES),
    (DEFINITIONS, "definitions", Map, META),
    (DEFS, "$defs", Map, META),
    (NOT, "not", Schema, 0),
    (IF, "if", Schema, 0),
    (THEN, "then", Schema, 0),
    (ELSE, "else", Schema, 0),
    (EXTENDS, "extends", SchemaOrArray, TYPED),
    (LEGACY_ID, "id", Data, META),
    (ID, "$id", Data, META),
    (SCHEMA, "$schema", Data, META),
    (COMMENT, "$comment", Data, ANNOTATION),
    (TITLE, "title", Data, META),
    (DESCRIPTION, "description", Data, META | ANNOTATION),
    (DEPRECATED, "deprecated", Data, META | ANNOTATION),
    (READ_ONLY, "readOnly", Data, ANNOTATION),
    (WRITE_ONLY, "writeOnly", Data, ANNOTATION),
    (DEFAULT, "default", Json, FALLBACK),
    (EXAMPLES, "examples", Json, ANNOTATION),
    (ENUM, "enum", Json, TYPED),
    (CONST, "const", Json, TYPED),
    (TYPE, "type", Data, TYPED),
    (MULTIPLE_OF, "multipleOf", Data, 0),
    (MAXIMUM, "maximum", Data, 0),
    (EXCLUSIVE_MAXIMUM, "exclusiveMaximum", Data, 0),
    (MINIMUM, "minimum", Data, 0),
    (EXCLUSIVE_MINIMUM, "exclusiveMinimum", Data, 0),
    (MAX_LENGTH, "maxLength", Data, 0),
    (MIN_LENGTH, "minLength", Data, 0),
    (PATTERN, "pattern", Data, 0),
    (MAX_ITEMS, "maxItems", Data, REFINES),
    (MIN_ITEMS, "minItems", Data, REFINES),
    (UNIQUE_ITEMS, "uniqueItems", Data, 0),
    (MAX_PROPERTIES, "maxProperties", Data, 0),
    (MIN_PROPERTIES, "minProperties", Data, REFINES),
    (REQUIRED, "required", Data, TYPED),
    (FORMAT, "format", Data, REFINES),
    (TS_TYPE, "tsType", Data, TYPED),
    (TS_ENUM_NAMES, "tsEnumNames", Data, TYPED);
    REF = "$ref", NULLABLE = "nullable", ANCHOR = "$anchor", DYNAMIC_ANCHOR = "$dynamicAnchor",
    DYNAMIC_REF = "$dynamicRef", RECURSIVE_REF = "$recursiveRef", RECURSIVE_ANCHOR = "$recursiveAnchor",
    DEPENDENT_SCHEMAS = "dependentSchemas", CONTAINS = "contains", CONTENT_SCHEMA = "contentSchema",
    INDEX_SIGNATURE = "[k: string]",
}

/// The keywords that hold schemas, in the order that they are visited in. (13 is `dependentRequired`, which doesn't)
pub const HOLDING: std::ops::Range<K> = 0..21;

pub fn is_keyword(key: K) -> bool {
    (key as usize) < KEYWORD_COUNT
}
pub fn holds(key: K) -> Option<Holds> {
    KEYWORDS.get(key as usize).map(|it| it.0)
}
fn flags(key: K) -> u8 {
    KEYWORDS.get(key as usize).map_or(0, |it| it.1)
}
pub fn holds_schemas(key: K) -> bool {
    holds(key).is_some_and(|it| !matches!(it, Holds::Json | Holds::Data))
}
pub fn is_json_data(key: K) -> bool {
    holds(key) == Some(Holds::Json)
}
pub fn is_meta(key: K) -> bool {
    flags(key) & META != 0 && key != kw::LEGACY_ID
}
pub fn is_type_relevant(key: K) -> bool {
    flags(key) & (TYPED | REFINES) != 0 || key == kw::ID || key == kw::LEGACY_ID
}
pub fn is_extending(key: K) -> bool {
    key == kw::REQUIRED
        || (flags(key) & TYPED != 0 && matches!(holds(key), Some(Holds::Map | Holds::Array | Holds::SchemaOrArray)))
}
pub fn is_validation(key: K) -> bool {
    is_keyword(key) && flags(key) & (META | ANNOTATION | FALLBACK) == 0
}
pub fn is_structural(key: K) -> bool {
    flags(key) & TYPED != 0
}
pub fn is_descriptive(key: K) -> bool {
    flags(key) & (META | ANNOTATION) != 0
}
pub fn is_annotation(key: K) -> bool {
    flags(key) & ANNOTATION != 0
}
/// Its position among the keywords that `traverse` goes into, or -1 for one that it passes over, if it is one
fn keyword_order(key: K) -> Option<i32> {
    match holds(key) {
        None => None,
        Some(_) if key == kw::EXTENDS || key == kw::EXAMPLES => None,
        Some(Holds::Json | Holds::Data) => Some(-1),
        Some(_) => Some(key as i32),
    }
}
pub fn is_container_keyword(key: K) -> bool {
    matches!(holds(key), Some(Holds::Array | Holds::Map)) || key == kw::ENUM || key == kw::REQUIRED
}

////////////////////////////////////////////     the arena

#[derive(Default)]
pub struct Heap {
    pub n: Vec<Node>,
    pub said: FxHashMap<Id, Option<Rc<Said>>>,
}

pub type Visit<'a, T> = &'a mut dyn FnMut(&mut T, Id, Option<K>, Option<Id>);

/// Gives anything that has a `Heap` its methods
pub trait HasHeap: Sized {
    fn h(&self) -> &Heap;
    fn hm(&mut self) -> &mut Heap;

    /// `schema` and what it is made of, each once: see `traverse` in utils.ts
    fn traverse(&mut self, id: Id, visit: Visit<Self>) {
        self.traverse_in(id, visit, &mut IdSet::default(), None, None, false)
    }
    fn traverse_in(&mut self, id: Id, visit: Visit<Self>, done: &mut IdSet, key: Option<K>, parent: Option<Id>, scan: bool) {
        if !self.h().is_obj(id) || !done.insert(id) {
            return;
        }
        visit(self, id, key, parent);
        let mut keywords = 0u32;
        let mut others: Vec<K> = vec![];
        for (key, value) in &self.h().o(id).e {
            match keyword_order(*key) {
                Some(-1) => {}
                Some(order) => keywords |= 1 << order,
                None if (scan || *key == kw::EXTENDS) && matches!(value, V::Ref(_)) => others.push(*key),
                None => {}
            }
        }
        while keywords != 0 {
            let keyword = keywords.trailing_zeros();
            keywords &= keywords - 1;
            let V::Ref(child) = self.h().get(id, keyword) else { continue };
            match holds(keyword).unwrap() {
                Holds::Map => self.traverse_map(child, visit, done, id, scan),
                Holds::Array | Holds::SchemaOrArray if !self.h().is_obj(child) => self.traverse_list(child, visit, done, id, scan),
                _ => self.traverse_in(child, visit, done, None, Some(id), scan),
            }
        }
        if let Some(intersection) = self.h().intersection(id) {
            if let V::Ref(list) = self.h().get(intersection, kw::ALL_OF) {
                self.traverse_list(list, visit, done, id, scan);
            }
        }
        for key in others {
            let V::Ref(child) = self.h().get(id, key) else { continue };
            if key == kw::EXTENDS {
                if self.h().is_obj(child) {
                    self.traverse_in(child, visit, done, None, Some(id), scan);
                } else {
                    self.traverse_list(child, visit, done, id, scan);
                }
            } else if self.h().is_obj(child) {
                self.traverse_map(child, visit, done, child, scan);
            } else {
                self.traverse_list(child, visit, done, child, scan);
            }
        }
    }
    fn traverse_map(&mut self, map: Id, visit: Visit<Self>, done: &mut IdSet, parent: Id, scan: bool) {
        if !self.h().is_obj(map) {
            return self.traverse_list(map, visit, done, parent, scan);
        }
        for key in self.h().keys(map) {
            if let V::Ref(child) = self.h().get(map, key) {
                self.traverse_in(child, visit, done, Some(key), Some(parent), scan);
            }
        }
    }
    fn traverse_list(&mut self, list: Id, visit: Visit<Self>, done: &mut IdSet, parent: Id, scan: bool) {
        for (i, value) in self.h().list(list).to_vec().into_iter().enumerate() {
            if let V::Ref(child) = value {
                self.traverse_in(child, visit, done, Some(index_key(i)), Some(parent), scan);
            }
        }
    }
}
impl HasHeap for Heap {
    fn h(&self) -> &Heap {
        self
    }
    fn hm(&mut self) -> &mut Heap {
        self
    }
}

impl Heap {
    fn add(&mut self, kind: Kind) -> Id {
        self.n.push(Node { kind, shared: false, types: 0, meta: None });
        self.n.len() as Id - 1
    }
    pub fn obj(&mut self, map: Map) -> Id {
        self.add(Kind::Obj(map))
    }
    pub fn object<const N: usize>(&mut self, entries: [(K, V); N]) -> Id {
        self.obj(entries.into_iter().collect())
    }
    pub fn arr(&mut self, list: Vec<V>) -> V {
        V::Ref(self.add(Kind::Arr(list)))
    }
    pub fn ids(&mut self, list: &[Id]) -> V {
        self.arr(list.iter().map(|it| V::Ref(*it)).collect())
    }
    pub fn is_obj(&self, id: Id) -> bool {
        matches!(self.n[id as usize].kind, Kind::Obj(_))
    }
    /// The object that `value` is, if it is one
    pub fn as_obj(&self, value: &V) -> Option<Id> {
        match value {
            V::Ref(id) if self.is_obj(*id) => Some(*id),
            _ => None,
        }
    }
    pub fn as_arr(&self, value: &V) -> Option<&Vec<V>> {
        match value {
            V::Ref(id) => match &self.n[*id as usize].kind {
                Kind::Arr(list) => Some(list),
                _ => None,
            },
            _ => None,
        }
    }
    pub fn o(&self, id: Id) -> &Map {
        match &self.n[id as usize].kind {
            Kind::Obj(map) => map,
            _ => panic!("a list"),
        }
    }
    pub fn om(&mut self, id: Id) -> &mut Map {
        match &mut self.n[id as usize].kind {
            Kind::Obj(map) => map,
            _ => panic!("a list"),
        }
    }
    pub fn list(&self, id: Id) -> &[V] {
        match &self.n[id as usize].kind {
            Kind::Arr(list) => list,
            _ => &[],
        }
    }
    pub fn r(&self, id: Id, key: K) -> &V {
        const UNDEF: &V = &V::Undef;
        match &self.n[id as usize].kind {
            Kind::Obj(map) => map.get(key).unwrap_or(UNDEF),
            _ => UNDEF,
        }
    }
    pub fn get(&self, id: Id, key: K) -> V {
        self.r(id, key).clone()
    }
    pub fn has(&self, id: Id, key: K) -> bool {
        self.r(id, key).given()
    }
    pub fn set(&mut self, id: Id, key: K, value: V) {
        self.om(id).set(key, value);
    }
    pub fn del(&mut self, id: Id, key: K) {
        self.om(id).del(key);
    }
    pub fn keys(&self, id: Id) -> Vec<K> {
        match &self.n[id as usize].kind {
            Kind::Obj(map) => map.e.iter().map(|it| it.0).collect(),
            Kind::Arr(list) => (0..list.len()).map(index_key).collect(),
        }
    }
    pub fn entries(&self, id: Id) -> Vec<(K, V)> {
        match &self.n[id as usize].kind {
            Kind::Obj(map) => map.e.clone(),
            Kind::Arr(list) => list.iter().cloned().enumerate().map(|(i, it)| (index_key(i), it)).collect(),
        }
    }
    /// The entries of the object at that key, or none
    pub fn entries_at(&self, id: Id, key: K) -> Vec<(K, V)> {
        match self.r(id, key) {
            V::Ref(map) => self.entries(*map),
            _ => vec![],
        }
    }
    /// The objects in the list at that key, or none
    pub fn schemas_at(&self, id: Id, key: K) -> Vec<Id> {
        self.as_arr(self.r(id, key)).map_or(vec![], |it| it.iter().filter_map(|it| self.as_obj(it)).collect())
    }
    pub fn list_at(&self, id: Id, key: K) -> Option<Vec<V>> {
        self.as_arr(self.r(id, key)).cloned()
    }
    pub fn obj_at(&self, id: Id, key: K) -> Option<Id> {
        self.as_obj(self.r(id, key))
    }
    pub fn copy(&mut self, id: Id) -> Id {
        let map = self.o(id).clone();
        self.obj(map)
    }
    pub fn meta(&self, id: Id) -> Option<&Meta> {
        self.n[id as usize].meta.as_deref()
    }
    pub fn mm(&mut self, id: Id) -> &mut Meta {
        self.n[id as usize].meta.get_or_insert_default()
    }
    pub fn intersection(&self, id: Id) -> Option<Id> {
        self.meta(id).and_then(|it| it.intersection)
    }
    pub fn definition_key(&self, id: Id) -> Option<K> {
        self.meta(id).and_then(|it| it.definition_key)
    }
    pub fn origin(&self, id: Id) -> Option<Rc<Origin>> {
        self.meta(id).and_then(|it| it.origin.clone())
    }
    pub fn shared(&self, id: Id) -> bool {
        self.n[id as usize].shared
    }
    pub fn copy_name_for_id(&mut self, from: Id, to: Id) {
        if let Some(name) = self.meta(from).and_then(|it| it.name_for_id.clone()) {
            self.mm(to).name_for_id = Some(name);
        }
    }

    pub fn strs(&mut self, list: &[S]) -> V {
        self.arr(list.iter().map(|it| V::Str(it.clone())).collect())
    }
    /// The strings in the list at that key, if it is one
    pub fn strs_at(&self, id: Id, key: K) -> Option<Vec<S>> {
        self.as_arr(self.r(id, key)).map(|it| it.iter().filter_map(|it| it.str().cloned()).collect())
    }

    /// Whether two values hold the same: `isDeepEqual`
    pub fn equal(&self, a: &V, b: &V) -> bool {
        self.equal_in(a, b, &mut FxHashSet::default())
    }
    fn equal_in(&self, a: &V, b: &V, compared: &mut FxHashSet<(Id, Id)>) -> bool {
        let (V::Ref(x), V::Ref(y)) = (a, b) else { return a == b };
        if x == y || !compared.insert((*x, *y)) {
            return true;
        }
        match (&self.n[*x as usize].kind, &self.n[*y as usize].kind) {
            (Kind::Arr(x), Kind::Arr(y)) => {
                x.len() == y.len() && x.iter().zip(y).all(|(x, y)| self.equal_in(x, y, compared))
            }
            (Kind::Obj(x), Kind::Obj(y)) => {
                x.e.len() == y.e.len()
                    && x.e.iter().all(|(key, x)| y.get(*key).is_some_and(|y| self.equal_in(x, y, compared)))
            }
            _ => false,
        }
    }
    pub fn is_schema_like(&self, id: Id, parent: Option<Id>) -> bool {
        self.is_obj(id)
            && parent.is_none_or(|parent| match &self.n[parent as usize].kind {
                Kind::Obj(map) => !map.e.iter().any(|(key, value)| *value == V::Ref(id) && is_container_keyword(*key)),
                _ => true,
            })
    }
}
