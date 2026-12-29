//! types/AST.ts
use crate::core::*;
use crate::layout::KeyTemplate;
use std::rc::Rc;

pub type A = u32;
pub type P = u32;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Source {
    CustomName,
    Title,
    Id,
    Definition,
    Ref,
    Key,
}

#[derive(Clone, Default, Debug)]
pub struct Naming {
    pub source: Option<Source>,
    pub title: Option<S>,
    pub definition_key: Option<S>,
    pub origin: Option<Rc<Origin>>,
    pub full_name: Option<S>,
    pub is_definition_copy: bool,
    pub is_property: bool,
}

#[derive(Clone, Debug)]
pub struct Pattern {
    pub ast: A,
    pub pattern: S,
    pub in_key_type: bool,
}

#[derive(Clone, Debug)]
pub enum T {
    /// Still being parsed
    Pending,
    Any,
    Array { item: A, readonly: bool },
    Boolean,
    Enum(Rc<[(S, V)]>),
    Interface { params: Vec<P>, supers: Vec<A>, patterns: Option<Vec<Pattern>> },
    Intersection { params: Vec<A>, dropped: Vec<A> },
    Literal(V),
    Never,
    Number,
    Null,
    Object,
    String,
    Tuple { params: Vec<A>, spread: Option<A>, min: f64, max: Option<f64>, readonly: bool },
    Union { params: Vec<A>, dropped: Vec<A>, of_patterns: bool },
    Unknown,
    Custom(S),
}

#[derive(Clone, Debug)]
pub struct Ast {
    pub t: T,
    pub comment: Option<S>,
    pub key_name: Option<S>,
    pub name: Option<S>,
    pub naming: Option<Box<Naming>>,
    pub deprecated: V,
    pub is_repeated_item: bool,
    pub own_comment: Option<Option<S>>,
}
impl From<T> for Ast {
    fn from(t: T) -> Ast {
        Ast { t, comment: None, key_name: None, name: None, naming: None, deprecated: V::Undef, is_repeated_item: false, own_comment: None }
    }
}

#[derive(Clone, Debug)]
pub struct Param {
    pub ast: A,
    pub key: S,
    pub is_required: bool,
    pub is_pattern: bool,
    pub is_unreachable: bool,
    pub is_index: bool,
    pub key_types: Vec<KeyTemplate>,
    pub readonly: bool,
    pub comment: Option<S>,
    pub deprecated: V,
    pub default_text: Option<S>,
    pub sibling_patterns: Option<Rc<[S]>>,
    pub is_listed: bool,
    pub is_reference: bool,
}
impl Param {
    pub fn new(ast: A, key: S) -> Param {
        Param {
            ast, key, is_required: false, is_pattern: false, is_unreachable: false, is_index: false, key_types: vec![],
            readonly: false, comment: None, deprecated: V::Undef, default_text: None, sibling_patterns: None,
            is_listed: false, is_reference: false,
        }
    }
    /// Whether it is a property (or index signature) that is printed, with the comment of its type
    pub fn is_printed(&self) -> bool {
        !self.is_pattern && !self.is_unreachable
    }
}

#[derive(Default)]
pub struct Types {
    pub a: Vec<Ast>,
    pub p: Vec<Param>,
}

impl std::ops::Index<A> for Types {
    type Output = Ast;
    fn index(&self, id: A) -> &Ast {
        &self.a[id as usize]
    }
}
impl std::ops::IndexMut<A> for Types {
    fn index_mut(&mut self, id: A) -> &mut Ast {
        &mut self.a[id as usize]
    }
}

impl Types {
    pub fn add(&mut self, ast: impl Into<Ast>) -> A {
        self.a.push(ast.into());
        self.a.len() as A - 1
    }
    pub fn param(&mut self, param: Param) -> P {
        self.p.push(param);
        self.p.len() as P - 1
    }
    pub fn pm(&mut self, id: P) -> &mut Param {
        &mut self.p[id as usize]
    }
    pub fn pr(&self, id: P) -> &Param {
        &self.p[id as usize]
    }
    pub fn has_name(&self, id: A) -> bool {
        self[id].name.as_ref().is_some_and(|it| !it.is_empty())
    }
    pub fn has_comment(&self, id: A) -> bool {
        self[id].comment.as_ref().is_some_and(|it| !it.is_empty()) || self[id].deprecated.truthy()
    }
    pub fn naming(&mut self, id: A) -> &mut Naming {
        self[id].naming.get_or_insert_default()
    }
    /// The types that `ast` refers to
    pub fn members(&self, id: A) -> Vec<A> {
        match &self[id].t {
            T::Array { item, .. } => vec![*item],
            T::Interface { params, supers, .. } => params.iter().map(|it| self.pr(*it).ast).chain(supers.iter().copied()).collect(),
            T::Intersection { params, dropped } | T::Union { params, dropped, .. } => params.iter().chain(dropped).copied().collect(),
            T::Tuple { params, spread, .. } => params.iter().copied().chain(*spread).collect(),
            _ => vec![],
        }
    }
    pub fn is_literal_union(&self, id: A) -> bool {
        match &self[id].t {
            T::Literal(_) => true,
            T::Union { params, .. } => params.iter().all(|it| matches!(self[*it].t, T::Literal(_))),
            _ => false,
        }
    }
    fn alternatives(&self, id: A) -> &[A] {
        match &self[id].t {
            T::Union { params, .. } => params,
            T::Intersection { params, .. } if params.len() == 1 => params,
            _ => &[],
        }
    }
    pub fn lists_strings(&self, id: A, seen: &mut Vec<A>) -> bool {
        if seen.contains(&id) {
            return false;
        }
        seen.push(id);
        self.alternatives(id).iter().any(|it| matches!(self[*it].t, T::Literal(V::Str(_))) || self.lists_strings(*it, seen))
    }
    pub fn is_open_enum(&self, id: A) -> bool {
        let mut members = vec![id];
        let mut i = 0;
        while i < members.len() {
            let alternatives = self.alternatives(members[i]);
            if !alternatives.is_empty() {
                for one in alternatives {
                    if !members.contains(one) {
                        members.push(*one);
                    }
                }
            } else if !matches!(self[members[i]].t, T::String | T::Literal(V::Str(_))) {
                return false;
            }
            i += 1;
        }
        self.lists_strings(id, &mut vec![]) && members.iter().any(|it| matches!(self[*it].t, T::String))
    }
    /// A copy without its name
    pub fn unnamed(&mut self, id: A) -> A {
        if matches!(self[id].t, T::Enum(_)) || self[id].name.is_none() {
            return id;
        }
        let ast = Ast { name: None, ..self[id].clone() };
        self.add(ast)
    }
    /// `any`, `unknown`, or a set operation over nothing but those
    pub fn matches_anything(&self, id: A) -> bool {
        self.matches_anything_in(id, &mut vec![])
    }
    fn matches_anything_in(&self, id: A, seen: &mut Vec<A>) -> bool {
        match &self[id].t {
            T::Any | T::Unknown => true,
            T::Intersection { params, .. } | T::Union { params, .. } => {
                if seen.contains(&id) {
                    return false;
                }
                seen.push(id);
                !params.is_empty() && params.iter().all(|it| self.matches_anything_in(*it, seen))
            }
            _ => false,
        }
    }
}
