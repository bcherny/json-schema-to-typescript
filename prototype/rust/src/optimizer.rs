//! optimizer.ts
use crate::ast::*;
use crate::core::*;
use crate::ctx::*;
use crate::names::keep_shared_defaults;
use rustc_hash::FxHashMap as HMap;

impl Ctx {
    pub fn optimize(&mut self, ast: A) -> A {
        if let Some(done) = self.optimized.get(&ast) {
            return done.unwrap_or(ast);
        }
        self.optimized.insert(ast, None);
        self.optimize_node(ast);
        self.optimized.insert(ast, Some(ast));
        ast
    }
    fn optimize_all(&mut self, all: Vec<A>) {
        // (every type stays the same node, so there is nothing to replace)
        all.into_iter().for_each(|it| {
            self.optimize(it);
        });
    }
    fn params_mut(&mut self, ast: A) -> (&mut Vec<A>, &mut Vec<A>) {
        match &mut self.t[ast].t {
            T::Union { params, dropped, .. } | T::Intersection { params, dropped } => (params, dropped),
            _ => unreachable!(),
        }
    }

    /// The TypeScript returns the node, changed in place, in all cases
    fn optimize_node(&mut self, ast: A) {
        let mut all = match &self.t[ast].t {
            T::Union { params, .. } | T::Intersection { params, .. } => params.clone(),
            T::Array { .. } | T::Interface { .. } | T::Tuple { .. } => return self.optimize_all(self.t.members(ast)),
            _ => return,
        };
        self.optimize_all(all.clone());
        let is_union = matches!(self.t[ast].t, T::Union { .. });
        let nested = |t: &Types, one: A| {
            matches!((&t[one].t, is_union), (T::Union { .. }, true) | (T::Intersection { .. }, false))
                && !t.has_name(one)
                && !(t.has_comment(one) && t.is_literal_union(one))
                && one != ast
        };
        if all.iter().any(|it| nested(&self.t, *it)) {
            let mut flat: Vec<A> = vec![];
            let mut dropped: Vec<A> = vec![];
            for one in all {
                match &self.t[one].t {
                    T::Union { params, dropped: own, .. } | T::Intersection { params, dropped: own } if nested(&self.t, one) => {
                        flat.extend(params);
                        dropped.extend(own);
                    }
                    _ => flat.push(one),
                }
            }
            all = flat;
            self.params_mut(ast).1.extend(dropped);
            *self.params_mut(ast).0 = all.clone();
        }
        if all.len() == 1 {
            return;
        }
        if is_union {
            let is_empty = |t: &Types, it: A| matches!(t[it].t, T::Never) && !t.has_name(it);
            if !all.iter().all(|it| is_empty(&self.t, *it)) {
                all.retain(|it| !is_empty(&self.t, *it));
            }
        } else {
            let count = all.iter().filter(|it| !self.t.matches_anything(**it)).count();
            if count > 0 && count < all.len() {
                all.retain(|it| !self.t.matches_anything(*it));
            }
            let is_string = |t: &Types, it: A| matches!(t[it].t, T::String) && !t.has_name(it);
            if !self.t[ast].deprecated.truthy()
                && all.iter().any(|it| is_string(&self.t, *it))
                && all.iter().any(|it| self.t.is_open_enum(*it))
            {
                all.retain(|it| !is_string(&self.t, *it));
            }
        }
        *self.params_mut(ast).0 = all.clone();
        for is_any in [true, false] {
            if all.iter().any(|it| if is_any { matches!(self.t[*it].t, T::Any) } else { matches!(self.t[*it].t, T::Unknown) }) {
                self.t[ast].t = if is_any { T::Any } else { T::Unknown };
                return;
            }
        }
        if all.iter().any(|it| self.t[*it].name.is_some()) {
            let first = self.structural_type(all[0]);
            if all[1..].iter().all(|it| self.structural_type(*it) == first) {
                let (named, unnamed): (Vec<A>, Vec<A>) = all.iter().partition(|it| self.t[**it].name.is_some());
                self.params_mut(ast).1.extend(&unnamed);
                if is_union {
                    for kept in &named {
                        unnamed.iter().for_each(|it| keep_shared_defaults(&mut self.t, *kept, *it, false));
                    }
                }
                *self.params_mut(ast).0 = named.clone();
                all = named;
            }
        }
        let mut types: HMap<S, A> = HMap::default();
        let mut kept = vec![];
        let mut dropped = vec![];
        for one in &all {
            let text = self.generate_type(*one);
            match types.get(&text) {
                Some(same) => {
                    if is_union || !self.t.has_name(*same) {
                        keep_shared_defaults(&mut self.t, *same, *one, !is_union);
                    }
                    dropped.push(*one);
                }
                None => {
                    types.insert(text, *one);
                    kept.push(*one);
                }
            }
        }
        if !dropped.is_empty() {
            // (one that is a member twice is both kept and not "dropped")
            dropped.retain(|it| !kept.contains(it));
            self.params_mut(ast).1.extend(dropped);
            *self.params_mut(ast).0 = kept.clone();
        }
        self.optimize_all(kept);
    }

    fn structural_type(&mut self, ast: A) -> S {
        if let Some(cached) = self.structural.get(&ast) {
            return cached.clone();
        }
        let unnamed = self.t.unnamed(ast);
        let text = self.generate_type(unnamed);
        let renders_from_others = match &self.t[ast].t {
            T::Interface { params, .. } => {
                params.iter().map(|it| self.t.pr(*it)).any(|it| it.is_index && !matches!(self.t[it.ast].t, T::Any | T::Unknown))
            }
            _ => false,
        };
        if matches!(self.optimized.get(&ast), Some(Some(_))) && !renders_from_others {
            self.structural.insert(ast, text.clone());
        }
        text
    }
}
