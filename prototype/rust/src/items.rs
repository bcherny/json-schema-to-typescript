//! items.ts
use crate::ast::*;
use crate::core::*;
use crate::ctx::*;
use crate::generator::Declarations;
use crate::names::{group_by, is_plain, part_of_name};
use crate::text::*;
use rustc_hash::{FxHashMap as HMap, FxHashSet as HSet};

struct Written {
    ast: A,
    name: S,
    path: S,
    is_item: bool,
    is_fixed: bool,
    is_reference: bool,
}

pub fn names_in(text: &str) -> impl Iterator<Item = S> + '_ {
    text.split(|c: char| !(is_id_continue(c) || c == '$')).filter(|it| !it.is_empty()).map(st)
}

impl Ctx {
    pub fn declare_repeated_items(&mut self, declarations: &mut Declarations, mut taken: HSet<S>) {
        let declared: Vec<A> = declarations.types.iter().chain(&declarations.interfaces).copied().collect();
        taken.extend(declared.iter().chain(declarations.enums.iter().flatten()).filter_map(|it| self.t[*it].name.clone()));
        if !self.t.a.iter().any(|it| matches!(it.t, T::Tuple { .. })) {
            return;
        }
        let mut repeated: HSet<A> = HSet::default();
        let mut found: Vec<(A, S)> = vec![];
        let mut seen: HSet<A> = HSet::default();
        let mut level: Vec<Written> = declared
            .iter()
            .map(|ast| {
                let name = self.t[*ast].name.clone().unwrap();
                Written { ast: *ast, path: name.clone(), name, is_item: false, is_fixed: false, is_reference: false }
            })
            .collect();
        let mut references: Vec<Written> = vec![];
        while !level.is_empty() || !references.is_empty() {
            if level.is_empty() {
                level = std::mem::take(&mut references);
            }
            level.sort_by(|a, b| compare(&a.name, &b.name).then_with(|| compare(&a.path, &b.path)));
            let mut next = vec![];
            for place in level {
                let ast = place.ast;
                if !seen.insert(ast) {
                    continue;
                }
                found.push((ast, if place.is_item { place.name.clone() } else { st(format!("{}Item", place.name)) }));
                match &self.t[ast].t {
                    T::Custom(text) => taken.extend(names_in(text)),
                    T::Tuple { .. } if !place.is_fixed => repeated.extend(self.repeated_item(ast, &place.name)),
                    _ => {}
                }
                for member in self.written_in(&place) {
                    if self.t.has_name(member.ast) {
                        taken.insert(self.t[member.ast].name.clone().unwrap());
                    } else if member.is_reference {
                        references.push(member);
                    } else {
                        next.push(member);
                    }
                }
            }
            level = next;
        }
        found.retain(|it| repeated.contains(&it.0));
        for (name, namesakes) in group_by(found.clone(), |it| it.1.clone()) {
            let mut number = if namesakes.len() > 1 { 1 } else { 0 };
            for (ast, _) in namesakes {
                let mut unique = if number > 0 { st(format!("{name}{number}")) } else { name.clone() };
                while taken.contains(&unique) {
                    number += 1;
                    unique = st(format!("{name}{number}"));
                }
                number += 1;
                taken.insert(unique.clone());
                self.t[ast].name = Some(unique);
                self.t[ast].is_repeated_item = true;
            }
        }
        declarations.items = found.into_iter().map(|it| it.0).collect();
    }

    fn written_in(&self, place: &Written) -> Vec<Written> {
        let with = |ast: A| Written {
            ast,
            name: place.name.clone(),
            path: place.path.clone(),
            is_item: place.is_item,
            is_fixed: place.is_fixed,
            is_reference: false,
        };
        match &self.t[place.ast].t {
            T::Interface { params, supers, .. } => {
                let is_fixed = place.is_fixed || self.repeats_properties(params, supers);
                let printed = params.iter().map(|it| self.t.pr(*it)).filter(|it| it.is_printed());
                printed
                    .map(|it| Written {
                        ast: it.ast,
                        name: if it.is_index { place.name.clone() } else { st(format!("{}{}", place.name, part_of_name(&it.key))) },
                        path: st(format!("{}\0{}", place.path, it.key)),
                        is_item: false,
                        is_fixed,
                        is_reference: it.is_reference,
                    })
                    .chain(supers.iter().map(|it| Written { is_fixed, ..with(*it) }))
                    .collect()
            }
            T::Intersection { params, .. } | T::Union { params, .. } => params.iter().map(|it| with(*it)).collect(),
            T::Array { .. } | T::Tuple { .. } => {
                let name = st(format!("{}Item", place.name));
                self.items_of(place.ast).into_iter().map(|it| Written { name: name.clone(), is_item: true, ..with(it) }).collect()
            }
            _ => vec![],
        }
    }
    fn repeats_properties(&self, params: &[P], supers: &[A]) -> bool {
        let printed: Vec<&Param> = params.iter().map(|it| self.t.pr(*it)).filter(|it| it.is_printed()).collect();
        let is_anything = |ast: A| {
            self.t.matches_anything(ast)
                || matches!(&self.t[ast].t, T::Custom(text) if matches!(text.trim_matches(is_space), "any" | "unknown"))
        };
        (printed.len() > 1 || !supers.is_empty())
            && printed.iter().any(|it| it.is_index && !is_anything(it.ast) && !matches!(self.t[it.ast].t, T::Never))
    }
    fn items_of(&self, list: A) -> Vec<A> {
        match &self.t[list].t {
            T::Tuple { params, max: Some(max), .. } if params.len() as f64 >= *max => params.clone(),
            _ => self.t.members(list),
        }
    }
    fn repeated_item(&mut self, list: A, name: &str) -> Option<A> {
        let members = self.items_of(list);
        let T::Tuple { params, spread, min, max, .. } = &self.t[list].t else { return None };
        let count = params.len() as f64;
        let length = max.filter(|it| spread.is_some()).map_or(count, |it| it.max(count));
        let mut copies = if spread.is_some() && max.is_none() { 1.0 } else { 0.0 };
        let mut i = min.min(length);
        while i <= length {
            copies += i;
            i += 1.0;
        }
        let mut item = *members.first()?;
        if members.iter().any(|it| *it != item) || copies <= 2.0 || (max.is_none() && count > *min) {
            return None;
        }
        let mut item_name = format!("{name}Item");
        while !self.t.has_name(item) {
            item = match &self.t[item].t {
                T::Array { item, .. } => {
                    item_name.push_str("Item");
                    *item
                }
                T::Union { params, .. } | T::Intersection { params, .. } if params.len() == 1 => params[0],
                _ => break,
            }
        }
        if self.t.has_name(item)
            || is_plain(&self.t, item, &|it| false, false, &mut vec![])
            || matches!(&self.t[item].t, T::Interface { supers, .. } if !supers.is_empty())
        {
            return None;
        }
        let length = |it: &str| it.encode_utf16().count() as f64;
        let text = length(&self.generate_type(item));
        let name = length(&item_name);
        (copies * name + 15.0 + name + text < copies * text).then_some(item)
    }
}
#[allow(dead_code)]
type Unused = HMap<A, S>;
