//! generator.ts
use crate::ast::*;
use crate::core::*;
use crate::ctx::*;
use crate::items::names_in;
use crate::keys::*;
use crate::layout::{self, flatten, Doc, Text, HARD};
use crate::names::Reserved;
use crate::text::*;
use rustc_hash::{FxHashMap as HMap, FxHashSet as HSet};

const MAX_TUPLE_REPETITION: f64 = 100_000.0;

#[derive(Default)]
pub struct Declarations {
    pub enums: Vec<Vec<A>>,
    pub interfaces: Vec<A>,
    pub items: Vec<A>,
    pub types: Vec<A>,
}

impl Ctx {
    pub fn generate(&mut self, ast: A, definitions: &[A], reserved: &Reserved) -> Vec<String> {
        let mut taken: HSet<S> = reserved.keys().cloned().collect();
        taken.extend(names_in(&self.opts.banner));
        let mut declarations = Declarations::default();
        let mut seen = HSet::default();
        for root in std::iter::once(&ast).chain(definitions) {
            declarations.enums.push(vec![]);
            self.collect(*root, &mut seen, &mut declarations);
        }
        self.declare_repeated_items(&mut declarations, taken);
        self.forget_generated_types();
        self.shows_defaults = true;
        let mut groups: Vec<Vec<Doc>> = vec![];
        groups.push(declarations.types.iter().map(|it| self.standalone_type(*it)).collect());
        groups.push(declarations.interfaces.iter().map(|it| self.standalone_interface(*it)).collect());
        groups.push(declarations.items.iter().map(|it| self.standalone_type(*it)).collect());
        for group in &declarations.enums {
            groups.push(group.iter().map(|it| self.standalone_enum(*it)).collect());
        }
        self.shows_defaults = false;
        let print = |it: Vec<Doc>| it.iter().map(layout::print).collect::<Vec<_>>().join("\n");
        groups.into_iter().filter(|it| !it.is_empty()).map(print).filter(|it| !it.is_empty()).collect()
    }
    fn collect(&self, ast: A, seen: &mut HSet<A>, declarations: &mut Declarations) {
        if !seen.insert(ast) {
            return;
        }
        let one = &self.t[ast];
        if let T::Array { item, .. } = one.t {
            self.collect(item, seen, declarations);
        }
        if self.t.has_name(ast) {
            match one.t {
                T::Enum(_) => declarations.enums.last_mut().unwrap().push(ast),
                T::Interface { .. } => declarations.interfaces.push(ast),
                _ => declarations.types.push(ast),
            }
        }
        if !matches!(one.t, T::Array { .. }) {
            self.t.members(ast).into_iter().for_each(|it| self.collect(it, seen, declarations));
        }
    }

    pub fn forget_generated_types(&mut self) {
        self.texts = Default::default();
        self.flat = HMap::default();
        self.contradictions = HMap::default();
    }
    fn with_defaults<R>(&mut self, shows: bool, generate: impl FnOnce(&mut Ctx) -> R) -> R {
        let before = std::mem::replace(&mut self.shows_defaults, shows);
        let result = generate(self);
        self.shows_defaults = before;
        result
    }
    fn text(&mut self, ast: A) -> Text {
        let cache = self.shows_defaults as usize;
        if let Some(text) = self.texts[cache].get(&ast) {
            return text.clone();
        }
        let text = self.type_text(ast);
        self.texts[cache].insert(ast, text.clone());
        text
    }
    /// The type as text on as few lines as possible: the same text means the same type
    pub fn generate_type(&mut self, ast: A) -> S {
        if let Some(text) = self.flat.get(&ast) {
            return text.clone();
        }
        let text = self.raw_type(ast);
        self.flat.insert(ast, text.clone());
        text
    }
    fn raw_type(&mut self, ast: A) -> S {
        let text = self.with_defaults(false, |it| it.text(ast));
        st(flat_text_of(&text))
    }

    fn type_text(&mut self, ast: A) -> Text {
        if self.t.has_name(ast) {
            return layout::reference(&to_safe(self.t[ast].name.as_ref().unwrap()));
        }
        match self.t[ast].t.clone() {
            T::Pending => layout::keyword("pending"),
            T::Any => layout::keyword("any"),
            T::Boolean => layout::keyword("boolean"),
            T::Never => layout::keyword("never"),
            T::Number => layout::keyword("number"),
            T::Null => layout::keyword("null"),
            T::Object => layout::keyword("object"),
            T::String => layout::keyword("string"),
            T::Unknown => layout::keyword("unknown"),
            T::Array { item, readonly } => {
                let item = self.text(item);
                layout::array_of(&item, self.is_readonly(readonly))
            }
            T::Interface { .. } => {
                let body = self.interface(ast, false);
                self.intersect_with_bases(ast, body)
            }
            T::Literal(value) => layout::literal(&self.heap, &value),
            T::Tuple { params, spread, min, max, readonly } => self.tuple(ast, params, spread, min, max, readonly),
            T::Intersection { params, .. } | T::Union { params, .. } => self.set_operation(ast, &params),
            T::Custom(text) => layout::verbatim(&text),
            T::Enum(_) => layout::keyword("undefined"),
        }
    }
    fn is_readonly(&self, readonly: bool) -> bool {
        self.opts.readonly || (self.opts.readonly_keyword && readonly)
    }

    fn tuple(&mut self, ast: A, mut params: Vec<A>, mut spread: Option<A>, min: f64, max: Option<f64>, readonly: bool) -> Text {
        let readonly = self.is_readonly(readonly);
        if let Some(max) = max {
            if let Some(rest) = spread.take() {
                while (params.len() as f64) < max {
                    params.push(rest);
                }
            }
        } else if min > params.len() as f64 && spread.is_none() {
            spread = Some(self.top);
        }
        let items: Vec<Text> = params.iter().map(|it| self.text(*it)).collect();
        let rest = spread.map(|it| layout::rest(&self.text(it)));
        let with_rest = |mut items: Vec<Text>| {
            items.extend(rest.clone());
            items
        };
        if items.len() as f64 <= min {
            return layout::tuple(with_rest(items), readonly);
        }
        let min = min.max(0.0).ceil() as usize;
        let last = items.len() as f64 - 1.0;
        let repetition_of = |lengths: Vec<usize>| -> f64 {
            lengths.iter().enumerate().map(|(i, it)| *it as f64 * (last - (i as f64).max(min as f64 - 1.0))).sum()
        };
        let length = |it: &str| it.encode_utf16().count();
        if self.shows_defaults && repetition_of(items.iter().map(|it| length(&flat_text_of(it))).collect()) > MAX_TUPLE_REPETITION {
            return self.with_defaults(false, |it| it.text(ast));
        }
        if max.is_none() && repetition_of(params.iter().map(|it| length(&self.generate_type(*it))).collect()) > MAX_TUPLE_REPETITION {
            let items = items.iter().enumerate().map(|(i, it)| if i < min { it.clone() } else { layout::optional(it) }).collect();
            return layout::tuple(with_rest(items), readonly);
        }
        let tuples = (min..=items.len()).map(|length| {
            let first = items[..length].to_vec();
            layout::tuple(if length == items.len() { with_rest(first) } else { first }, readonly)
        });
        layout::union(tuples.collect())
    }

    fn set_operation(&mut self, ast: A, params: &[A]) -> Text {
        let is_union = matches!(self.t[ast].t, T::Union { .. });
        if params.is_empty() {
            if is_union {
                return layout::keyword("never");
            }
            let top = self.text(self.top);
            return layout::object(vec![layout::Member { comment: None, head: layout::index_signature(&[]), t: top }], false);
        }
        let is_open = self.is_open(ast);
        let mut members = vec![];
        for param in params {
            let text = self.member(*param, is_open);
            if is_union && params.len() > 1 && matches!(self.t[*param].t, T::Custom(_)) && !self.t.has_name(*param) && !text.members.is_empty() {
                members.extend(text.members.iter().cloned());
            } else {
                members.push(text);
            }
        }
        if params.len() == 1 {
            return members.pop().unwrap();
        }
        if is_union { layout::union(members) } else { layout::intersection(members) }
    }
    fn member(&mut self, ast: A, is_of_open: bool) -> Text {
        let member = self.set_operation_member(ast);
        let mut text = self.text(member);
        if is_of_open && matches!(self.t[member].t, T::String) {
            text = layout::intersection(vec![text, layout::object(vec![], false)]);
        }
        if text.comment.is_none() {
            text.comment = self.member_comment(member);
        }
        text
    }
    fn is_open(&self, ast: A) -> bool {
        match &self.t[ast].t {
            T::Union { params, .. } => {
                params.iter().any(|it| matches!(self.t[self.set_operation_member(*it)].t, T::String)) && self.t.lists_strings(ast, &mut vec![])
            }
            _ => false,
        }
    }
    fn set_operation_member(&self, mut ast: A) -> A {
        while let T::Union { params, .. } | T::Intersection { params, .. } = &self.t[ast].t {
            if params.len() != 1 || self.t.has_name(ast) || self.t.is_literal_union(ast) {
                break;
            }
            ast = params[0];
        }
        ast
    }
    fn member_comment(&self, ast: A) -> Option<Doc> {
        let one = &self.t[ast];
        let is_unit = matches!(one.t, T::Interface { .. }) || self.t.is_literal_union(ast);
        let is_shown = is_unit || (matches!(one.t, T::Intersection { .. }) && one.deprecated.truthy());
        (is_shown && self.t.has_comment(ast) && !self.t.has_name(ast)).then(|| comment(one.comment.as_deref(), &one.deprecated, None))
    }

    fn is_any(&self, ast: A) -> bool {
        matches!(self.t[ast].t, T::Any) || matches!(&self.t[ast].t, T::Custom(text) if text.trim_matches(is_space) == "any")
    }
    fn is_unknown(&self, ast: A) -> bool {
        matches!(self.t[ast].t, T::Unknown) || matches!(&self.t[ast].t, T::Custom(text) if text.trim_matches(is_space) == "unknown")
    }
    fn or_undefined(&self, ast: A, text: Text) -> Text {
        if self.is_any(ast) || self.is_unknown(ast) {
            return text;
        }
        if matches!(&self.t[ast].t, T::Custom(text) if layout::union_of_names(text).iter().any(|it| it == "undefined")) {
            return text;
        }
        self.with_undefined(ast, text)
    }
    fn with_undefined(&self, ast: A, text: Text) -> Text {
        let is_flat = !matches!(self.t[ast].t, T::Tuple { .. }) && text.comment.is_none() && !text.members.is_empty();
        let mut members = if is_flat { text.members.to_vec() } else { vec![text] };
        members.push(layout::keyword("undefined"));
        layout::union(members)
    }

    fn signature_siblings(&self, params: &[P], signature: P, supers: &[A]) -> Vec<P> {
        let mut siblings: Vec<P> = params.iter().copied().filter(|it| *it != signature).collect();
        self.collect_inherited(supers, &mut HSet::default(), &mut siblings);
        let key_types = &self.t.pr(signature).key_types;
        siblings.retain(|it| {
            let sibling = self.t.pr(*it);
            if sibling.is_index {
                sibling.key_types.iter().any(|key| key_types.is_empty() || key_types.iter().any(|it| is_within(key, it)))
            } else {
                key_types.is_empty() || key_types.iter().any(|it| matches_key(it, &sibling.key))
            }
        });
        siblings
    }
    fn collect_inherited(&self, supers: &[A], visited: &mut HSet<A>, siblings: &mut Vec<P>) {
        for base in supers {
            if !visited.insert(*base) {
                continue;
            }
            if let T::Interface { params, supers, .. } = &self.t[*base].t {
                siblings.extend(params.iter().filter(|it| self.t.pr(**it).is_printed() && !self.t.pr(**it).is_index));
                self.collect_inherited(supers, visited, siblings);
            }
        }
    }
    fn add_signature_member(&mut self, ast: A, of: A, members: &mut Vec<A>) {
        match self.t[ast].t.clone() {
            T::Union { params, of_patterns, .. } if !self.t.has_name(ast) => {
                for one in params {
                    let has_own = self.t[one].own_comment.as_ref().is_some_and(|it| it.as_ref().is_some_and(|it| !it.is_empty()));
                    if ast == of && !of_patterns && !has_own && self.t.has_comment(one) && self.t.is_literal_union(one) {
                        members.push(one);
                    } else {
                        self.add_signature_member(one, of, members);
                    }
                }
            }
            T::Custom(text) if !self.t.has_name(ast) && !layout::union_of_names(&text).is_empty() => {
                for name in layout::union_of_names(&text) {
                    members.push(self.t.add(T::Custom(st(name))));
                }
            }
            _ => members.push(ast),
        }
    }
    fn signature_type(&mut self, signature: P, params: &[P], supers: &[A]) -> Option<Text> {
        let own = self.t.pr(signature).ast;
        if self.is_any(own) || self.is_unknown(own) {
            return None;
        }
        let is_for_all = self.t.pr(signature).key_types.is_empty();
        let is_strict = self.opts.strict_index_signatures;
        let mut members = vec![];
        self.add_signature_member(own, own, &mut members);
        let mut needs_undefined = is_strict;
        let mut accepts_anything = false;
        for one in self.signature_siblings(params, signature, supers) {
            let sibling = self.t.pr(one);
            if self.is_any(sibling.ast) {
                accepts_anything |= if sibling.is_index {
                    is_for_all
                } else {
                    params.contains(&one)
                        && (matches!(self.t[own].t, T::Never)
                            || sibling.sibling_patterns.as_ref().is_some_and(|it| !it.iter().any(|it| test_pattern(it, &sibling.key))))
                };
                continue;
            }
            needs_undefined |= !sibling.is_required;
            let ast = sibling.ast;
            if !matches!(self.t[ast].t, T::Never) {
                self.add_signature_member(ast, own, &mut members);
            }
        }
        let top = if members.iter().any(|it| self.is_any(*it)) {
            Some("any")
        } else if members.iter().any(|it| self.is_unknown(*it)) {
            Some("unknown")
        } else {
            accepts_anything.then_some("any")
        };
        if let Some(top) = top {
            let top = layout::keyword(top);
            return Some(if is_strict { layout::union(vec![top, layout::keyword("undefined")]) } else { top });
        }
        if members.is_empty() || (members.len() == 1 && !needs_undefined) {
            return None;
        }
        let is_open = self.is_open(own);
        let differing = self.differing_defaults(&members);
        let mut seen: HSet<S> = HSet::default();
        let mut texts = vec![];
        for member in members {
            let text = self.generate_type(member);
            let is_leaf = matches!(
                self.t[member].t,
                T::Boolean | T::Custom(_) | T::Literal(_) | T::Never | T::Null | T::Number | T::Object | T::String
            );
            let underlying = if self.t.has_name(member) && is_leaf {
                let unnamed = self.t.unnamed(member);
                self.raw_type(unnamed)
            } else {
                text.clone()
            };
            if seen.contains(&text) || seen.contains(&underlying) {
                continue;
            }
            let shows = self.shows_defaults && !differing.contains(&text);
            seen.extend([text, underlying]);
            texts.push(self.with_defaults(shows, |ctx| {
                if matches!(ctx.t[member].t, T::Interface { .. }) { ctx.text(member) } else { ctx.member(member, is_open) }
            }));
        }
        if needs_undefined && !seen.contains("undefined") {
            texts.push(layout::keyword("undefined"));
        }
        Some(if texts.len() == 1 { texts.pop().unwrap() } else { layout::union(texts) })
    }
    fn differing_defaults(&mut self, asts: &[A]) -> HSet<S> {
        let mut texts: HMap<S, String> = HMap::default();
        let mut differing = HSet::default();
        if self.shows_defaults {
            for ast in asts {
                let key = self.generate_type(*ast);
                let text = flatten(&self.text(*ast).doc);
                if texts.get(&key).is_some_and(|it| *it != text) {
                    differing.insert(key.clone());
                }
                texts.insert(key, text);
            }
        }
        differing
    }

    fn interface(&mut self, ast: A, is_declaration: bool) -> Text {
        let T::Interface { params, supers, .. } = self.t[ast].t.clone() else { unreachable!() };
        let params: Vec<P> = params.into_iter().filter(|it| self.t.pr(*it).is_printed()).collect();
        let mut members = Vec::with_capacity(params.len());
        for id in &params {
            let param = self.t.pr(*id).clone();
            let text = self.text(param.ast);
            let t = if param.is_index {
                match self.signature_type(*id, &params, &supers) {
                    Some(widened) => widened,
                    None if self.opts.strict_index_signatures => self.with_undefined(param.ast, text),
                    None => text,
                }
            } else if self.opts.undefined_optional && !param.is_required {
                self.or_undefined(param.ast, text)
            } else {
                text
            };
            let default = if self.shows_defaults { param.default_text.as_deref() } else { None };
            let one = &self.t[param.ast];
            let (text, deprecated) = if self.t.has_name(param.ast) && !one.is_repeated_item {
                (param.comment.clone(), &param.deprecated)
            } else {
                (self.with_items_comment(param.ast), &one.deprecated)
            };
            let has_comment = text.as_ref().is_some_and(|it| !it.is_empty()) || deprecated.truthy() || default.is_some();
            let name = if param.is_index { layout::index_signature(&param.key_types) } else { layout::text(layout::property_name(&param.key)) };
            let mut head = vec![];
            if self.is_readonly(param.readonly) {
                head.push(layout::text("readonly "));
            }
            head.push(name);
            if !param.is_required {
                head.push(layout::text("?"));
            }
            members.push(layout::Member {
                comment: has_comment.then(|| comment(text.as_deref(), deprecated, default)),
                head: if head.len() == 1 { head.pop().unwrap() } else { layout::list(head) },
                t,
            });
        }
        layout::object(members, false)
    }

    /// The comment of the type, with that of its items
    fn with_items_comment(&self, ast: A) -> Option<S> {
        let own = self.t[ast].comment.clone();
        match (self.items_comment(ast), own) {
            (None, own) => own,
            (Some(items), Some(own)) if !own.is_empty() => Some(st(format!("{own}\n\n{items}"))),
            (Some(items), _) => Some(st(items)),
        }
    }
    fn items_comment(&self, ast: A) -> Option<String> {
        if let T::Intersection { params, .. } = &self.t[ast].t {
            let mut comments = params.iter().filter(|it| !self.t.has_name(**it)).filter_map(|it| self.items_comment(*it));
            let first = comments.next();
            return if comments.next().is_some() { None } else { first };
        }
        if !matches!(self.t[ast].t, T::Array { .. } | T::Tuple { .. }) {
            return None;
        }
        let mut comments = self.t.members(ast).into_iter().map(|it| {
            if self.t.has_name(it) || matches!(self.t[it].t, T::Array { .. } | T::Tuple { .. }) { None } else { self.t[it].comment.as_ref() }
        });
        let first = comments.next()??;
        (comments.all(|it| it == Some(first)) && !first.is_empty() && !has_tag(first)).then(|| format!("Items: {first}"))
    }
    fn with_comment(&self, text: Option<S>, deprecated: &V, declaration: Doc) -> Doc {
        if text.as_ref().is_some_and(|it| !it.is_empty()) || deprecated.truthy() {
            layout::list(vec![comment(text.as_deref(), deprecated, None), HARD, declaration])
        } else {
            declaration
        }
    }

    fn standalone_enum(&mut self, ast: A) -> Doc {
        let T::Enum(members) = self.t[ast].t.clone() else { unreachable!() };
        let members = members.iter().map(|(name, value)| (layout::property_name(name), layout::literal(&self.heap, value).doc)).collect();
        let one = &self.t[ast];
        let declaration = layout::enumeration(&to_safe(one.name.as_ref().unwrap()), self.opts.enable_const_enums, members);
        self.with_comment(one.comment.clone(), &one.deprecated, declaration)
    }
    fn standalone_type(&mut self, ast: A) -> Doc {
        let unnamed = self.t.unnamed(ast);
        let text = self.text(unnamed);
        let one = &self.t[ast];
        let declaration = layout::type_alias(&to_safe(one.name.as_ref().unwrap()), &text);
        self.with_comment(self.with_items_comment(ast), &one.deprecated, declaration)
    }
    fn standalone_interface(&mut self, ast: A) -> Doc {
        let name = to_safe(self.t[ast].name.as_ref().unwrap());
        let is_interface = self.is_declared_as_interface(ast);
        let body = self.interface(ast, is_interface);
        let declaration = if is_interface {
            let T::Interface { supers, .. } = &self.t[ast].t else { unreachable!() };
            let bases: Vec<S> = supers.iter().map(|it| to_safe(self.t[*it].name.as_ref().unwrap())).collect();
            layout::interface(&name, &bases, &body)
        } else {
            let text = self.intersect_with_bases(ast, body);
            layout::type_alias(&name, &text)
        };
        let one = &self.t[ast];
        self.with_comment(one.comment.clone(), &one.deprecated, declaration)
    }

    ////////////////////////////////////////////     `extends`

    fn supers(&self, ast: A) -> Vec<A> {
        if let T::Interface { supers, .. } = &self.t[ast].t { supers.clone() } else { vec![] }
    }
    fn printed(&self, ast: A) -> Vec<P> {
        match &self.t[ast].t {
            T::Interface { params, .. } => params.iter().copied().filter(|it| self.t.pr(*it).is_printed()).collect(),
            _ => vec![],
        }
    }
    fn intersect_with_bases(&mut self, ast: A, body: Text) -> Text {
        let mut bases = self.supers(ast);
        if bases.is_empty() {
            return body;
        }
        bases.retain(|it| {
            !self.t.matches_anything(*it)
                && !self.is_made_of(*it, ast, &mut HSet::default())
                && (self.t.has_name(ast) || !self.is_closed_empty(*it))
        });
        if bases.is_empty() {
            return body;
        }
        let is_body_needed = !self.printed(ast).is_empty() || !bases.iter().any(|it| matches!(self.t[*it].t, T::Interface { .. }));
        let mut members: Vec<Text> = bases.iter().map(|it| self.text(*it)).collect();
        if is_body_needed {
            members.push(body);
        }
        if members.len() == 1 { members.pop().unwrap() } else { layout::intersection(members) }
    }
    fn is_made_of(&mut self, ast: A, part: A, seen: &mut HSet<A>) -> bool {
        if ast == part {
            return true;
        }
        if !seen.insert(ast) {
            return false;
        }
        match self.t[ast].t.clone() {
            T::Interface { supers, .. } => !self.is_declared_as_interface(ast) && supers.iter().any(|it| self.is_made_of(*it, part, seen)),
            T::Intersection { params, .. } | T::Union { params, .. } => params.iter().any(|it| self.is_made_of(*it, part, seen)),
            _ => false,
        }
    }
    fn is_declared_as_interface(&mut self, ast: A) -> bool {
        self.t.has_name(ast)
            && !self.opts.only_types
            && self.supers(ast).iter().all(|it| self.is_extendable(*it, &mut HSet::default()))
            && !self.contradicts_bases(ast)
    }
    fn is_extendable(&mut self, ast: A, seen: &mut HSet<A>) -> bool {
        if !seen.insert(ast) {
            return true;
        }
        matches!(self.t[ast].t, T::Interface { .. })
            && self.t.has_name(ast)
            && !self.t[ast].is_repeated_item
            && !self.is_closed_empty(ast)
            && self.supers(ast).iter().all(|it| self.is_extendable(*it, seen))
            && !self.contradicts_bases(ast)
    }
    fn is_closed_empty(&self, ast: A) -> bool {
        match self.printed(ast)[..] {
            [only] => self.t.pr(only).is_index && matches!(self.t[self.t.pr(only).ast].t, T::Never),
            _ => false,
        }
    }
    fn contradicts_bases(&mut self, ast: A) -> bool {
        if let Some(known) = self.contradictions.get(&ast) {
            return *known;
        }
        let found = self.find_contradiction(ast);
        self.contradictions.insert(ast, found);
        found
    }
    fn members_of_base(&self, base: A, all: &mut HSet<A>) -> Vec<P> {
        if all.contains(&base) || !matches!(self.t[base].t, T::Interface { .. }) {
            return vec![];
        }
        all.insert(base);
        let mut members = self.printed(base);
        self.supers(base).iter().for_each(|it| members.extend(self.members_of_base(*it, all)));
        members
    }
    fn find_contradiction(&self, ast: A) -> bool {
        let mut sources = vec![self.printed(ast)];
        sources.extend(self.supers(ast).iter().map(|it| self.members_of_base(*it, &mut HSet::default())));
        let param = |it: &P| self.t.pr(*it);
        let changes = |own: &Param| {
            let inherited = sources[1..].iter().flatten().map(param).filter(|it| !it.is_index);
            inherited.into_iter().any(|it| self.changes_inherited(own, it))
        };
        if sources.len() > 1 && (sources[0].iter().map(param).any(|it| !it.is_index && changes(it)) || self.disagree_on_enum(ast)) {
            return true;
        }
        sources.iter().enumerate().any(|(i, members)| {
            let signatures = members.iter().filter(|it| param(it).is_index && !param(it).key_types.is_empty());
            signatures.into_iter().any(|signature| {
                sources.iter().enumerate().any(|(j, others)| {
                    i != j && others.iter().any(|it| it != signature && self.contradicts(param(signature), param(it)))
                })
            })
        })
    }
    fn disagree_on_enum(&self, ast: A) -> bool {
        let supers = self.supers(ast);
        if supers.len() < 2 {
            return false;
        }
        let own: HSet<S> = self.printed(ast).iter().map(|it| self.t.pr(*it)).filter(|it| !it.is_index).map(|it| it.key.clone()).collect();
        let mut found: HMap<S, A> = HMap::default();
        supers.iter().any(|base| {
            let mut properties = HMap::default();
            self.properties_of(*base, &mut HSet::default(), &mut properties);
            properties.into_iter().any(|(key, ast)| {
                let other = *found.entry(key.clone()).or_insert(ast);
                let (a, b) = (self.set_operation_member(ast), self.set_operation_member(other));
                let is_same = a == b || (self.t.has_name(a) && self.t[a].name == self.t[b].name);
                !is_same && !own.contains(&key) && (self.has_open_union(other) || self.has_open_union(ast))
            })
        })
    }
    fn properties_of(&self, ast: A, seen: &mut HSet<A>, found: &mut HMap<S, A>) {
        if !matches!(self.t[ast].t, T::Interface { .. }) || !seen.insert(ast) {
            return;
        }
        self.supers(ast).iter().for_each(|it| self.properties_of(*it, seen, found));
        found.extend(self.printed(ast).iter().map(|it| self.t.pr(*it)).filter(|it| !it.is_index).map(|it| (it.key.clone(), it.ast)));
    }
    fn has_open_union(&self, ast: A) -> bool {
        let mut seen: HSet<A> = HSet::default();
        let mut pending = vec![ast];
        while let Some(part) = pending.pop() {
            if seen.insert(part) {
                if self.is_open(part) {
                    return true;
                }
                pending.extend(self.t.members(part));
            }
        }
        false
    }
    fn changes_inherited(&self, param: &Param, inherited: &Param) -> bool {
        if param.key != inherited.key {
            return false;
        }
        if inherited.is_required && !param.is_required {
            return true;
        }
        let (a, b) = (&self.t[param.ast].t, &self.t[inherited.ast].t);
        let is_leaf = matches!(a, T::Any | T::Boolean | T::Never | T::Number | T::Null | T::Object | T::String | T::Unknown);
        let is_same = param.ast == inherited.ast || (is_leaf && std::mem::discriminant(a) == std::mem::discriminant(b));
        param.is_listed && !is_same && !self.is_any(param.ast) && !self.is_any(inherited.ast) && !self.is_unknown(inherited.ast)
    }
    fn contradicts(&self, signature: &Param, other: &Param) -> bool {
        let accepts_anything = self.is_any(signature.ast) || self.is_unknown(signature.ast);
        if !other.is_index {
            return !accepts_anything && signature.key_types.iter().any(|it| matches_key(it, &other.key));
        }
        if other.key_types.is_empty() {
            return !self.is_any(other.ast) && !self.is_unknown(other.ast);
        }
        !accepts_anything && signature.key_types.iter().any(|a| other.key_types.iter().any(|b| may_overlap(a, b)))
    }
}

fn flat_text_of(text: &Text) -> String {
    match &text.comment {
        None => flatten(&text.doc),
        Some(comment) => format!("{}\n{}", flatten(comment), flatten(&text.doc)),
    }
}

////////////////////////////////////////////     comments

thread_local! {
    static RE: [regress::Regex; 5] = [
        r"^@deprecated(\s|:|$)",
        r"^@(min|max)Items \d+$|`[^`@\n]*`",
        r"(^|\s)@default(Value)?\b",
        r"^\s*@\w",
        r"`[^`]*`|(\s)(@\w(?:[\w./-]*\w)?)",
    ].map(|it| regress::Regex::with_flags(it, if it.starts_with("^@(") { "m" } else { "" }).unwrap());
}

fn comment(text: Option<&str>, deprecated: &V, default: Option<&str>) -> Doc {
    let is_match = |which: usize, text: &str| text.contains('@') && RE.with(|it| it[which].find(text).is_some());
    let said = text.unwrap_or("");
    let mut lines = text.map_or(vec![], comment_lines);
    if deprecated.truthy() && !is_match(0, said) {
        let rest = RE.with(|it| it[1].replace_all(&lines.join("\n"), "").to_string());
        let tag = match deprecated {
            V::Str(text) => comment_lines(&deprecation(text)),
            _ => vec!["@deprecated".into()],
        };
        let at = if rest.contains(['@', '`']) { 0 } else { lines.len() };
        lines.splice(at..at, tag);
    }
    if let Some(default) = default {
        if !is_match(2, said) {
            if !(lines.is_empty() || is_match(3, lines.last().unwrap())) {
                lines.push("".into());
            }
            lines.push(format!("@default {default}"));
        }
    }
    layout::block_comment(lines)
}
fn deprecation(text: &str) -> String {
    let text = format!("@deprecated {text}");
    let mut out = String::new();
    let mut at = 0;
    RE.with(|it| {
        for found in it[4].find_iter(&text) {
            out.push_str(&text[at..found.start()]);
            match (found.group(1), found.group(2)) {
                (Some(space), Some(name)) => out.push_str(&format!("{}`{}`", &text[space], &text[name])),
                _ => out.push_str(&text[found.range()]),
            }
            at = found.end();
        }
    });
    out + &text[at..]
}
fn comment_lines(text: &str) -> Vec<String> {
    text.replace("*/", "* /").replace("\r\n", "\n").replace('\r', "\n").split('\n').map(String::from).collect()
}
