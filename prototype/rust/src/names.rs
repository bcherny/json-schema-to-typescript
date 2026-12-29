//! names.ts, and `SameTypes` of defaults.ts
use crate::ast::*;
use crate::core::*;
use crate::json::stringify;
use crate::text::*;
use rustc_hash::{FxHashMap as HMap, FxHashSet as HSet};
use std::cell::RefCell;
use std::cmp::Ordering;
use std::hash::Hash;
use std::rc::Rc;

pub const NO_NAME: &str = "NoName";
pub type Reserved = HMap<S, HSet<Option<S>>>;
const RESERVED_TYPE_NAMES: [&str; 7] = ["Array", "Map", "Object", "Promise", "RegExp", "Set", "Symbol"];

pub fn root_name_from_file(file: &str) -> S {
    let name = to_safe(basename(file));
    if name.is_empty() { st(NO_NAME) } else { name }
}
pub fn is_address(id: &str) -> bool {
    let is_url = id.split_once("://").is_some_and(|(scheme, it)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic()) && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    });
    let lower = id.strip_suffix('#').unwrap_or(id).to_ascii_lowercase();
    is_url || [".json", ".yaml", ".yml"].iter().any(|it| lower.ends_with(it))
}
fn is_vague(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let lower = lower.strip_suffix(".schema").unwrap_or(&lower);
    let number = lower.strip_prefix('v').unwrap_or(lower);
    lower == "date" || lower == "schema" || number.chars().all(|c| c.is_ascii_digit() || "._-".contains(c))
}
fn name_from_id(id: Option<&S>) -> (S, Option<S>) {
    let Some(id) = id else { return (st(""), None) };
    let full = to_safe(id);
    let name = if is_address(id) { name_from_end(id) } else { st("") };
    if !name.is_empty() && name != full { (name, Some(full)) } else { (full, None) }
}
fn name_from_end(address: &str) -> S {
    let (url, fragment) = split_ref(address);
    let url = url.split('?').next().unwrap();
    let location = match url.split_once("://") {
        Some((scheme, rest)) if !scheme.is_empty() && !scheme.contains([':', '/']) => rest.find('/').map_or("", |it| &rest[it..]),
        _ => url,
    };
    let last = if fragment.is_empty() { location } else { fragment }.split('/').rfind(|it| !it.is_empty()).unwrap_or("");
    let last = decode_percent(last);
    let name = strip_schema_extension(&last);
    if is_vague(name) { st("") } else { to_safe(name) }
}
pub fn name_after_file(heap: &mut Heap, schema: &V, file: &str, is_chosen: bool) {
    let value = root_name_from_file(file);
    let Some(schema) = heap.as_obj(schema) else { return };
    let id = [kw::ID, kw::LEGACY_ID].iter().map(|it| heap.r(schema, *it)).find(|it| !matches!(it, V::Undef | V::Null));
    let Some(V::Str(address)) = id else { return };
    if &*value == NO_NAME || !is_address(address) {
        return;
    }
    let chars: Vec<char> = address.chars().collect();
    let is_id_better = (if is_chosen { file == strip_schema_extension(address) } else { is_vague(basename(file)) })
        && (chars.windows(2).any(|it| it[1] == '/' && it[0] != '.' && it[0] != '/') || !name_from_end(address).is_empty());
    if !is_id_better {
        heap.mm(schema).name_for_id = Some(value);
    }
}

pub struct Wish {
    pub name: S,
    pub source: Source,
    pub full_name: Option<S>,
}
pub type CustomName = Box<dyn Fn(&Heap, Id, Option<&str>) -> Option<S>>;

/// The name that a schema asks for, if any, and where it is from
pub fn name_of(heap: &Heap, schema: Id, definition_key: Option<&S>, custom_name: Option<&CustomName>) -> Option<Wish> {
    let meta = heap.meta(schema);
    let id = heap.r(schema, kw::ID).str();
    let source_of_id = if meta.and_then(|it| it.referenced).is_some_and(|it| it.0) {
        Source::Ref
    } else if meta.is_some_and(|it| it.named_by_key) {
        Source::Key
    } else {
        Source::Id
    };
    let (by_id, full_name) = name_from_id(id);
    let wish = |name: S, source| (!name.is_empty()).then_some(Wish { name, source, full_name: None });
    if let Some(custom_name) = custom_name {
        let custom = custom_name(heap, schema, definition_key.map(|it| &**it));
        if custom.as_ref() == id && !by_id.is_empty() {
            return Some(Wish { name: by_id, source: source_of_id, full_name });
        }
        if let Some(custom) = custom {
            let source = if Some(&custom) == definition_key { Source::Definition } else { Source::CustomName };
            if let Some(wish) = wish(to_safe(&custom), source) {
                return Some(wish);
            }
        }
    }
    if let Some(wish) = heap.r(schema, kw::TITLE).str().and_then(|it| wish(to_safe(it), Source::Title)) {
        return Some(wish);
    }
    if !by_id.is_empty() {
        return Some(match meta.and_then(|it| it.name_for_id.clone()) {
            Some(name) => Wish { name, source: source_of_id, full_name: None },
            None => Wish { name: by_id, source: source_of_id, full_name },
        });
    }
    definition_key.and_then(|it| wish(to_safe(it), Source::Definition))
}

/// (to, its position among the ones of the same type, the property it is in, whether it is one of the `patternProperties`)
type Edge = (A, u32, Option<P>, bool);

fn edges(t: &Types, ast: A, out: &mut Vec<Edge>) {
    let list = |list: &[A], out: &mut Vec<Edge>| out.extend(list.iter().enumerate().map(|(i, it)| (*it, i as u32, None, false)));
    match &t[ast].t {
        T::Array { item, .. } => out.push((*item, 0, None, false)),
        T::Interface { params, supers, patterns } => {
            out.extend(params.iter().enumerate().map(|(i, it)| (t.pr(*it).ast, i as u32, Some(*it), false)));
            list(supers, out);
            out.extend(patterns.iter().flatten().enumerate().map(|(i, it)| (it.ast, i as u32, None, true)));
        }
        T::Intersection { params, .. } | T::Union { params, .. } => list(params, out),
        T::Tuple { params, spread, .. } => {
            list(params, out);
            out.extend(spread.map(|it| (it, params.len() as u32, None, false)));
        }
        _ => {}
    }
}
fn replace_members(t: &mut Types, ast: A, replaced: &HMap<A, A>) {
    let new = |it: &mut A| *it = replaced.get(it).copied().unwrap_or(*it);
    let mut in_params = vec![];
    match &mut t[ast].t {
        T::Array { item, .. } => new(item),
        T::Interface { params, supers, patterns } => {
            in_params.clone_from(params);
            supers.iter_mut().for_each(new);
            patterns.iter_mut().flatten().for_each(|it| new(&mut it.ast));
        }
        T::Intersection { params, .. } | T::Union { params, .. } => params.iter_mut().for_each(new),
        T::Tuple { params, spread, .. } => params.iter_mut().chain(spread).for_each(new),
        _ => {}
    }
    in_params.iter().for_each(|it| new(&mut t.pm(*it).ast));
}

struct Graph {
    types: Vec<A>,
    is_used: Vec<bool>,
    has_listed: bool,
    numbers: Vec<u32>,
    plain: HMap<(u8, VKey), u32>,
    starts: Vec<u32>,
    /// (`to` is a number here)
    edges: Vec<Edge>,
}

fn is_use(t: &Types, param: Option<P>) -> bool {
    param.is_none_or(|it| !t.pr(it).is_unreachable)
}

impl Graph {
    fn new(t: &Types, roots: &[A]) -> Graph {
        let mut graph = Graph {
            types: vec![], is_used: vec![], has_listed: false, numbers: vec![u32::MAX; t.a.len()], plain: HMap::default(), starts: vec![0], edges: vec![],
        };
        for root in roots {
            graph.add(t, *root);
        }
        let mut found = vec![];
        let mut i = 0;
        while i < graph.types.len() {
            edges(t, graph.types[i], &mut found);
            for (to, index, param, is_pattern) in found.drain(..) {
                let to = graph.add(t, to);
                graph.edges.push((to, index, param, is_pattern));
            }
            graph.starts.push(graph.edges.len() as u32);
            i += 1;
        }
        graph.has_listed = graph.edges.iter().any(|it| !is_use(t, it.2));
        graph.is_used = vec![false; graph.types.len()];
        for used in graph.used_by(t, vec![graph.number(t, roots[0])]) {
            graph.is_used[used as usize] = true;
        }
        graph
    }
    /// The same for types that `Graph` doesn't tell apart
    fn key(t: &Types, ast: A) -> Option<(u8, VKey)> {
        let one = &t[ast];
        let key = match &one.t {
            T::Pending => return None,
            T::Any => (0, VKey::Tag(0)),
            T::Boolean => (1, VKey::Tag(0)),
            T::Never => (2, VKey::Tag(0)),
            T::Null => (3, VKey::Tag(0)),
            T::Number => (4, VKey::Tag(0)),
            T::Object => (5, VKey::Tag(0)),
            T::String => (6, VKey::Tag(0)),
            T::Unknown => (7, VKey::Tag(0)),
            T::Literal(V::Ref(_)) => return None,
            T::Literal(value) => (8, value.key()),
            _ => return None,
        };
        let is_named = one.naming.as_ref().is_some_and(|it| it.title.is_some() || it.definition_key.is_some() || it.origin.is_some());
        (one.name.is_none() && one.comment.is_none() && one.deprecated.is_undef() && !is_named).then_some(key)
    }
    fn add(&mut self, t: &Types, ast: A) -> u32 {
        let known = self.numbers[ast as usize];
        if known != u32::MAX {
            return known;
        }
        let new = self.types.len() as u32;
        let number = match Graph::key(t, ast) {
            Some(key) => *self.plain.entry(key).or_insert(new),
            None => new,
        };
        self.numbers[ast as usize] = number;
        if number == new {
            self.types.push(ast);
        }
        number
    }
    fn number(&self, t: &Types, ast: A) -> u32 {
        match self.numbers[ast as usize] {
            u32::MAX => self.plain[&Graph::key(t, ast).unwrap()],
            number => number,
        }
    }
    fn edges(&self, number: u32) -> &[Edge] {
        &self.edges[self.starts[number as usize] as usize..self.starts[number as usize + 1] as usize]
    }
    fn members<'a>(&'a self, t: &'a Types, number: u32) -> impl Iterator<Item = u32> + 'a {
        self.edges(number).iter().filter(|it| !it.3 && is_use(t, it.2)).map(|it| it.0)
    }
    fn used_by(&self, t: &Types, starts: Vec<u32>) -> Vec<u32> {
        let mut found = vec![];
        let mut is_found = vec![false; self.types.len()];
        let mut stack = starts;
        while let Some(one) = stack.pop() {
            if !std::mem::replace(&mut is_found[one as usize], true) {
                found.push(one);
                stack.extend(self.members(t, one));
            }
        }
        found
    }
}

pub fn assign_names(t: &mut Types, heap: &Heap, root: A, definitions: &[A], reserved: &Reserved) -> Vec<A> {
    let mut roots = vec![root];
    roots.extend(definitions);
    let mut graph = Graph::new(t, &roots);
    for ast in &graph.types {
        if let (Some(key), false) = (t[*ast].naming.as_ref().and_then(|it| it.definition_key.clone()), t.has_name(*ast)) {
            let name = to_safe(&format!("_{key}"));
            t[*ast].name = Some(if name.is_empty() { st(NO_NAME) } else { name });
        }
    }
    label_plain_types(t, root, &graph);
    if let Some(merged) = merge_same_types(t, heap, root, &roots, &graph) {
        roots = merged;
        graph = Graph::new(t, &roots);
    }
    let places = find_places(t, root, &graph);
    let named: Vec<u32> = (0..graph.types.len() as u32).filter(|it| t.has_name(graph.types[*it as usize])).collect();
    let mut taken = HSet::default();
    for are_used in [true, false] {
        let types = named.iter().filter(|it| graph.is_used[**it as usize] == are_used).map(|it| places.at[*it as usize].unwrap()).collect();
        settle_claims(t, heap, root, types, &places, &mut taken, reserved);
    }
    for (i, ast) in graph.types.iter().enumerate() {
        if matches!(&t[*ast].t, T::Interface { patterns: Some(_), .. }) {
            mention_patterns(t, *ast, &places, places.at[i].unwrap());
        }
    }
    roots.remove(0);
    roots
}

////////////////////////////////////////////     titles that are labels

fn label_plain_types(t: &mut Types, root: A, graph: &Graph) {
    let titled: Vec<A> = graph
        .types
        .iter()
        .copied()
        .filter(|ast| {
            let Some(naming) = &t[*ast].naming else { return false };
            *ast != root
                && naming.title.is_some()
                && (t[*ast].name.is_none()
                    || (naming.source == Some(Source::Title) && !is_definition(t, *ast) && !naming.is_definition_copy))
        })
        .collect();
    if titled.is_empty() {
        return;
    }
    let all: Vec<u32> = (0..graph.types.len() as u32).collect();
    let used: Vec<u32> = all.iter().copied().filter(|it| graph.is_used[*it as usize]).collect();
    let in_use = Labelable::find(t, graph, &used);
    let unused = Labelable::find(t, graph, &all);
    let is_labelable = |t: &Types, ast: A| {
        let one = graph.number(t, ast);
        if graph.is_used[one as usize] { in_use.has(t, graph, one) } else { unused.has(t, graph, one) }
    };
    let labels: Vec<A> = titled
        .into_iter()
        .filter(|it| t[*it].name.is_none() || (is_labelable(t, *it) && is_plain(t, *it, &|it| is_labelable(t, it), false, &mut vec![])))
        .collect();
    for ast in labels {
        t[ast].name = None;
        let title = t[ast].naming.as_ref().unwrap().title.clone().unwrap();
        let title = title.trim_matches(is_space);
        let comment = t[ast].comment.clone();
        let key = t[ast].key_name.clone().unwrap_or(st(""));
        if title.is_empty() || letters_of(title) == letters_of(&key) || comment.as_deref() == Some(title) {
            continue;
        }
        t[ast].comment = Some(match comment {
            Some(comment) if !comment.is_empty() => st(format!("{title}\n\n{comment}")),
            _ => st(title),
        });
    }
}

struct Labelable {
    elsewhere: Vec<bool>,
    in_properties: Vec<bool>,
    in_lists: HMap<u32, Vec<u32>>,
}
impl Labelable {
    fn find(t: &Types, graph: &Graph, types: &[u32]) -> Labelable {
        let count = graph.types.len();
        let mut at = Labelable { elsewhere: vec![false; count], in_properties: vec![false; count], in_lists: HMap::default() };
        let mut is_list = vec![false; count];
        for one in types {
            let ast = graph.types[*one as usize];
            let members = t.members(ast);
            let is_one = match t[ast].t {
                T::Array { .. } => true,
                T::Tuple { .. } => !members.is_empty() && members.iter().all(|it| *it == members[0]),
                _ => false,
            };
            if is_one {
                is_list[*one as usize] = true;
                at.in_lists.entry(graph.members(t, *one).next().unwrap()).or_default().push(*one);
                continue;
            }
            for (to, _, param, is_pattern) in graph.edges(*one) {
                match param {
                    Some(param) if t.pr(*param).is_printed() => at.in_properties[*to as usize] = true,
                    None if !is_pattern => at.elsewhere[*to as usize] = true,
                    _ => {}
                }
            }
        }
        for (items, holders) in &at.in_lists {
            if is_list[*items as usize] && holders.iter().any(|it| it != items) {
                at.elsewhere[*items as usize] = true;
            }
        }
        at
    }
    fn has(&self, t: &Types, graph: &Graph, one: u32) -> bool {
        !self.elsewhere[one as usize]
            && match self.in_lists.get(&one) {
                None => self.in_properties[one as usize],
                Some(holders) => {
                    let ast = &t[graph.types[one as usize]];
                    let title = ast.naming.as_ref().and_then(|it| it.title.as_ref());
                    let is_items_comment = !ast.deprecated.truthy() && ![title, ast.comment.as_ref()].iter().flatten().any(|it| has_tag(it));
                    is_items_comment
                        && holders.iter().all(|it| {
                            is_definition(t, graph.types[*it as usize]) || (self.in_properties[*it as usize] && !self.elsewhere[*it as usize])
                        })
                }
            }
    }
}

fn is_definition(t: &Types, ast: A) -> bool {
    t[ast].naming.as_ref().is_some_and(|it| it.definition_key.is_some() || it.origin.is_some())
}

pub fn group_by<I, K: Hash + Eq + Clone>(items: impl IntoIterator<Item = I>, key_of: impl Fn(&I) -> K) -> Vec<(K, Vec<I>)> {
    let mut groups: Vec<(K, Vec<I>)> = vec![];
    let mut at: HMap<K, usize> = HMap::default();
    for item in items {
        let key = key_of(&item);
        match at.get(&key) {
            Some(i) => groups[*i].1.push(item),
            None => {
                at.insert(key.clone(), groups.len());
                groups.push((key, vec![item]));
            }
        }
    }
    groups
}

pub fn is_plain(t: &Types, ast: A, is_labelable: &dyn Fn(A) -> bool, is_member: bool, seen: &mut Vec<A>) -> bool {
    if seen.contains(&ast) {
        return false;
    }
    let source = t[ast].naming.as_ref().and_then(|it| it.source);
    if is_member && t.has_name(ast) && (source != Some(Source::Title) || is_definition(t, ast) || !is_labelable(ast)) {
        return false;
    }
    seen.push(ast);
    let mut is_plain_member = |it: A| !is_constant(t, it) && is_plain(t, it, is_labelable, true, seen);
    let result = match &t[ast].t {
        T::Enum(_) | T::Interface { .. } | T::Intersection { .. } => false,
        T::Array { item, .. } => is_plain_member(*item),
        T::Tuple { params, spread, max, .. } => {
            max.is_none() && params.len() <= 2 && {
                let mut items = params.iter().copied().chain(*spread);
                let first = items.next();
                first.is_some_and(|first| items.all(|it| it == first) && is_plain_member(first))
            }
        }
        T::Union { params, .. } => is_constant(t, ast) || params.iter().all(|it| is_plain_member(*it)),
        T::Custom(text) => {
            let name = text.trim_end_matches("[]");
            !name.is_empty() && name.chars().all(|c| is_word(c) || c == '$' || c == '.')
        }
        _ => true,
    };
    seen.pop();
    result
}
fn is_constant(t: &Types, ast: A) -> bool {
    match &t[ast].t {
        T::Literal(_) => true,
        T::Union { params, .. } => params.len() == 1 && matches!(t[params[0]].t, T::Literal(_)),
        _ => false,
    }
}

////////////////////////////////////////////     types that are the same

fn merge_same_types(t: &mut Types, heap: &Heap, root: A, roots: &[A], graph: &Graph) -> Option<Vec<A>> {
    let named = graph.types.iter().copied().filter(|it| t.has_name(*it));
    let groups: Vec<Vec<A>> = group_by(named, |it| t[*it].name.clone()).into_iter().map(|it| it.1).filter(|it| it.len() > 1).collect();
    if groups.is_empty() {
        return None;
    }
    let compared = Compared::find(t, heap, graph, &groups);
    let places = find_places(t, root, graph);
    let place_of = |t: &Types, it: A| places.at[graph.number(t, it) as usize].unwrap();
    let is_used = |t: &Types, it: A| graph.is_used[graph.number(t, it) as usize];
    let mut uncommentable = find_uncommentable(t, graph);
    uncommentable.extend(roots.iter().filter(|it| t[**it].comment.is_some()));
    let mut replacements: HMap<A, A> = HMap::default();
    let mut same_types = SameTypes::default();
    let mut comments: HMap<A, (Option<S>, V)> = HMap::default();

    fn by_place(t: &Types, root: A, places: &Places, place_of: &dyn Fn(&Types, A) -> usize, all: Vec<A>) -> Vec<Vec<A>> {
        if all.iter().any(|it| *it == root || is_definition(t, *it)) {
            return vec![all];
        }
        let full_name = |it: &A| t[*it].naming.as_ref().and_then(|it| it.full_name.clone()).filter(|it| !it.is_empty());
        let (by_url, rest): (Vec<A>, Vec<A>) = all.iter().partition(|it| full_name(it).is_some());
        if !by_url.is_empty() {
            let mut sets: Vec<Vec<A>> = group_by(by_url, full_name).into_iter().map(|it| it.1).collect();
            sets.extend(by_place(t, root, places, place_of, rest));
            return sets;
        }
        let (others, written): (Vec<A>, Vec<A>) = all.iter().partition(|it| places.all[place_of(t, **it)].is_by_reference);
        let mut written: Vec<Vec<A>> = group_by(written, |it| places.path(t, place_of(t, *it))).into_iter().map(|it| it.1).collect();
        if written.is_empty() {
            return vec![others];
        }
        written.sort_by(|a, b| places.compare(t, place_of(t, a[0]), place_of(t, b[0])));
        written[0].extend(others);
        written
    }

    for group in groups {
        let best = group.iter().filter(|it| is_used(t, **it)).map(|it| rank_of(t, *it, root)).min();
        let winners: Vec<A> = group.iter().copied().filter(|it| is_used(t, *it) && Some(rank_of(t, *it, root)) == best).collect();
        let same_as = |it: &A| {
            let deprecated = if uncommentable.contains(it) { t[*it].deprecated.clone() } else { V::Undef };
            (if deprecated.truthy() { deprecated.key() } else { VKey::Tag(0) }, compared.of(t, graph, *it))
        };
        let mut sets: Vec<Vec<A>> = vec![];
        for (_, all) in group_by(group, same_as) {
            if winners.iter().all(|it| all.contains(it)) {
                sets.push(all);
            } else {
                let (used, unused) = all.into_iter().partition(|it| is_used(t, *it));
                sets.extend(by_place(t, root, &places, &place_of, used));
                sets.push(unused);
            }
        }
        for all in sets {
            if all.len() < 2 {
                continue;
            }
            let are_used = all.iter().any(|it| is_used(t, *it));
            let mut same: Vec<A> = all.iter().copied().filter(|it| is_used(t, *it) == are_used).collect();
            same.sort_by(|a, b| places.compare(t, place_of(t, *a), place_of(t, *b)));
            let kept = same[0];
            if graph.has_listed {
                keep_definitions(t, kept, &all);
            }
            for ast in all.iter().filter(|it| **it != kept) {
                replacements.insert(*ast, kept);
                same_types.add(t, kept, *ast);
            }
            if all.iter().any(|it| t[*it].comment != t[kept].comment || t[*it].deprecated != t[kept].deprecated) {
                let shared = if kept == root || is_definition(t, kept) { t[kept].comment.clone() } else { None };
                let first = t[all[0]].deprecated.clone();
                let has_others = all.iter().any(|it| t[*it].deprecated != first);
                let are_deprecated = if all.iter().all(|it| t[*it].deprecated.truthy()) {
                    if has_others { V::Bool(true) } else { first }
                } else {
                    V::Bool(false)
                };
                for ast in &all {
                    let one = &t[*ast];
                    let comment = one.comment.clone().filter(|it| Some(it) != shared.as_ref());
                    let deprecated = if one.deprecated.truthy() && one.deprecated != are_deprecated { one.deprecated.clone() } else { V::Undef };
                    comments.insert(*ast, (comment, deprecated));
                }
                let mut texts: Vec<S> = shared.into_iter().collect();
                for ast in same.iter().chain(all.iter().filter(|it| !same.contains(it))).filter(|it| uncommentable.contains(it)) {
                    if let Some(comment) = &t[*ast].comment {
                        if !texts.contains(comment) {
                            texts.push(comment.clone());
                        }
                    }
                }
                t[kept].comment = Some(st(texts.join("\n\n"))).filter(|it| !it.is_empty());
                t[kept].deprecated = if are_deprecated.truthy() { are_deprecated } else { V::Undef };
            }
        }
    }
    same_types.leave_out_others(t, false);
    if replacements.is_empty() {
        return None;
    }
    for one in &graph.types {
        if let T::Interface { params, .. } = &t[*one].t {
            for param in params.clone() {
                if let Some((comment, deprecated)) = comments.get(&t.pr(param).ast) {
                    (t.pm(param).comment, t.pm(param).deprecated) = (comment.clone(), deprecated.clone());
                }
            }
        }
    }
    // (a parameter can be listed twice, and is replaced once)
    graph.types.iter().for_each(|it| replace_members(t, *it, &replacements));
    let mut result: Vec<A> = vec![];
    for root in roots {
        let root = replacements.get(root).copied().unwrap_or(*root);
        if !result.contains(&root) {
            result.push(root);
        }
    }
    Some(result)
}

fn keep_definitions(t: &mut Types, kept: A, types: &[A]) {
    let interfaces_in = |t: &Types, one: A| {
        let mut seen: HSet<A> = HSet::default();
        let mut interfaces = vec![];
        let mut stack = vec![one];
        let mut found = vec![];
        while let Some(ast) = stack.pop() {
            if !seen.insert(ast) {
                continue;
            }
            if matches!(t[ast].t, T::Interface { .. }) {
                interfaces.push(ast);
            }
            edges(t, ast, &mut found);
            for (to, _, param, is_pattern) in found.drain(..) {
                if is_use(t, param) && !is_pattern && !t.has_name(to) {
                    stack.push(to);
                }
            }
        }
        interfaces
    };
    let params_of = |t: &Types, ast: A| if let T::Interface { params, .. } = &t[ast].t { params.clone() } else { vec![] };
    let listed: Vec<P> = types
        .iter()
        .filter(|it| **it != kept)
        .flat_map(|it| interfaces_in(t, *it))
        .flat_map(|it| params_of(t, it))
        .filter(|it| t.pr(*it).is_unreachable)
        .collect();
    if listed.is_empty() {
        return;
    }
    let holder = interfaces_in(t, kept)[0];
    if let T::Interface { params, .. } = &mut t[holder].t {
        for param in listed {
            if !params.contains(&param) {
                params.push(param);
            }
        }
    }
}

fn find_uncommentable(t: &Types, graph: &Graph) -> HSet<A> {
    let (mut found, mut in_properties, mut shown) = (HSet::default(), HSet::default(), HSet::default());
    for (to, _, param, is_pattern) in &graph.edges {
        let ast = graph.types[*to as usize];
        if t[ast].comment.is_some() || t[ast].deprecated.truthy() {
            match param {
                Some(param) if t.pr(*param).is_printed() => shown.insert(ast),
                None if !is_pattern => found.insert(ast),
                _ => in_properties.insert(ast),
            };
        }
    }
    found.extend(in_properties.difference(&shown));
    found
}

/// Which types in one of `groups` are the same: what `of` returns for them is equal
struct Compared {
    descriptions: Vec<u32>,
    members: Vec<Option<Vec<u32>>>,
    classes: Vec<i64>,
}
const NONE: i64 = i64::MIN;

fn intern<Q: Hash + Eq>(numbers: &mut HMap<Q, u32>, text: Q) -> u32 {
    let new = numbers.len() as u32;
    *numbers.entry(text).or_insert(new)
}

impl Compared {
    fn find(t: &Types, heap: &Heap, graph: &Graph, groups: &[Vec<A>]) -> Compared {
        let count = graph.types.len();
        let mut at = Compared { descriptions: vec![u32::MAX; count], members: vec![None; count], classes: vec![NONE; count] };
        let mut texts: HMap<String, u32> = HMap::default();
        let mut description_of = |descriptions: &mut Vec<u32>, one: u32| {
            if descriptions[one as usize] == u32::MAX {
                descriptions[one as usize] = intern(&mut texts, describe(t, heap, graph.types[one as usize]));
            }
            descriptions[one as usize]
        };
        let mut alike = vec![];
        for group in groups {
            let numbers: Vec<(u32, u32)> =
                group.iter().map(|it| graph.number(t, *it)).map(|it| (it, description_of(&mut at.descriptions, it))).collect();
            alike.extend(group_by(numbers, |it| it.1).into_iter().filter(|it| it.1.len() > 1).flat_map(|it| it.1).map(|it| it.0));
        }
        let types = graph.used_by(t, alike);
        let mut referrers: Vec<Vec<u32>> = vec![vec![]; count];
        for one in &types {
            let members: Vec<u32> = graph.members(t, *one).collect();
            members.iter().for_each(|it| referrers[*it as usize].push(*one));
            at.members[*one as usize] = Some(members);
        }
        let mut comments: HMap<VKey, u32> = HMap::default();
        let within: HMap<u32, (u32, u32, u32)> = types
            .iter()
            .map(|one| {
                let ast = &t[graph.types[*one as usize]];
                let comment = ast.comment.clone().map_or(V::Undef, V::Str);
                let own = description_of(&mut at.descriptions, *one);
                (*one, (own, intern(&mut comments, comment.key()), intern(&mut comments, ast.deprecated.key())))
            })
            .collect();
        let members_of = |at: &Compared, one: u32| -> Vec<i64> {
            at.members[one as usize].as_ref().unwrap().iter().map(|it| at.classes[*it as usize]).collect()
        };
        let mut known: HMap<((u32, u32, u32), Vec<i64>), u32> = HMap::default();
        let mut unknown: Vec<usize> = vec![0; count];
        types.iter().for_each(|it| unknown[*it as usize] = at.members[*it as usize].as_ref().unwrap().len());
        let mut ready: Vec<u32> = types.iter().copied().filter(|it| unknown[*it as usize] == 0).collect();
        let mut i = 0;
        while i < ready.len() {
            let one = ready[i];
            i += 1;
            at.classes[one as usize] = intern(&mut known, (within[&one], members_of(&at, one))) as i64;
            for referrer in &referrers[one as usize] {
                unknown[*referrer as usize] -= 1;
                if unknown[*referrer as usize] == 0 {
                    ready.push(*referrer);
                }
            }
        }
        let cyclic: Vec<u32> = types.iter().copied().filter(|it| at.classes[*it as usize] == NONE).collect();
        let mut found = HMap::default();
        let next: Vec<i64> = cyclic.iter().map(|it| -1 - intern(&mut found, within[it]) as i64).collect();
        cyclic.iter().zip(next).for_each(|(one, class)| at.classes[*one as usize] = class);
        let (mut before, mut size) = (0, found.len());
        while size > before {
            before = size;
            let mut found = HMap::default();
            let next: Vec<i64> =
                cyclic.iter().map(|it| -1 - intern(&mut found, (at.classes[*it as usize], members_of(&at, *it))) as i64).collect();
            cyclic.iter().zip(next).for_each(|(one, class)| at.classes[*one as usize] = class);
            size = found.len();
        }
        at
    }
    fn of(&self, t: &Types, graph: &Graph, ast: A) -> (u32, Vec<i64>) {
        let one = graph.number(t, ast) as usize;
        let members = self.members[one].iter().flatten().map(|it| self.classes[*it as usize]).collect();
        (self.descriptions[one], members)
    }
}

fn describe(t: &Types, heap: &Heap, ast: A) -> String {
    let name = t[ast].name.as_deref().unwrap_or("\0");
    match &t[ast].t {
        T::Array { readonly, .. } => format!("ARRAY {name} {readonly}"),
        T::Custom(text) => format!("CUSTOM {name}\0{text}"),
        T::Literal(value) => format!("LITERAL {name}\0{}", stringify(heap, value)),
        T::Enum(_) => format!("ENUM {name}\0{}", members_of_enum(t, heap, ast)),
        T::Interface { params, supers, patterns } => {
            let mut text = format!("INTERFACE {name}\0{} {:?}", supers.len(), patterns.as_ref().map(|it| it.iter().map(|it| &it.pattern).collect::<Vec<_>>()));
            for param in params.iter().map(|it| t.pr(*it)).filter(|it| !it.is_unreachable) {
                let flags = [param.is_required, param.readonly, param.is_index, param.is_pattern].iter().fold(0, |sum, it| sum * 2 + *it as u8);
                text.push_str(&format!("\0{flags} {}", param.key));
                if param.comment.is_some() || param.deprecated.given() || param.sibling_patterns.is_some() {
                    text.push_str(&format!("\0{:?} {:?} {:?}", param.comment, param.deprecated, param.sibling_patterns));
                }
            }
            text
        }
        T::Tuple { spread, min, max, readonly, .. } => format!("TUPLE {name}\0{readonly} {min} {max:?} {}", spread.is_some()),
        other => format!("{:?} {name}", std::mem::discriminant(other)),
    }
}
pub fn describe_enum(heap: &Heap, members: &[(S, V)]) -> S {
    members.iter().map(|(name, value)| format!("{name}\0{}\0", stringify(heap, value))).collect::<String>().into()
}
fn members_of_enum(t: &Types, heap: &Heap, ast: A) -> S {
    if let T::Enum(members) = &t[ast].t { describe_enum(heap, members) } else { st("") }
}

////////////////////////////////////////////     places

struct Place {
    ast: A,
    number: u32,
    parent: Option<usize>,
    depth: u32,
    key: Option<S>,
    list: u32,
    index: u32,
    is_by_reference: bool,
    path: RefCell<Option<S>>,
}
struct Places {
    all: Vec<Place>,
    /// By the number of the type
    at: Vec<Option<usize>>,
}

fn find_places(t: &Types, root: A, graph: &Graph) -> Places {
    let mut places = Places { all: vec![], at: vec![None; graph.types.len()] };
    let mut definitions: Vec<(S, u32)> = graph
        .types
        .iter()
        .filter(|it| **it != root && is_definition(t, **it))
        .map(|it| (definition_id(t, *it), graph.number(t, *it)))
        .collect();
    definitions.sort_by(|a, b| compare(&a.0, &b.0));
    let (first, last): (Vec<u32>, Vec<u32>) = definitions.iter().map(|it| it.1).partition(|it| graph.is_used[*it as usize]);
    let mut starts = vec![graph.number(t, root)];
    starts.extend(first);
    places.add(t, graph, Some(starts), &|to, param| is_use(t, param) && !is_reference(t, to, param));
    places.add(t, graph, None, &|it, param| is_use(t, param));
    places.add(t, graph, Some(last), &|_, _| true);
    for only_named in [true, false] {
        let left = (0..graph.types.len()).filter(|i| {
            let ast = graph.types[*i];
            places.at[*i].is_none() && if only_named { t.has_name(ast) } else { needs_place(t, ast) }
        });
        let left = left.map(|it| it as u32).collect();
        places.add(t, graph, Some(left), &|_, _| true);
    }
    places
}
fn needs_place(t: &Types, ast: A) -> bool {
    t.has_name(ast)
        || match &t[ast].t {
            T::Array { .. } => true,
            T::Interface { params, supers, .. } => !params.is_empty() || !supers.is_empty(),
            T::Intersection { params, dropped } | T::Union { params, dropped, .. } => !params.is_empty() || !dropped.is_empty(),
            T::Tuple { params, spread, .. } => !params.is_empty() || spread.is_some(),
            _ => false,
        }
}
fn is_reference(t: &Types, to: A, param: Option<P>) -> bool {
    match param.map(|it| t.pr(it)) {
        Some(param) if !param.is_index => param.is_reference,
        _ => t[to].naming.as_ref().is_some_and(|it| it.is_property),
    }
}

impl Places {
    fn add(&mut self, t: &Types, graph: &Graph, starts: Option<Vec<u32>>, is_way: &dyn Fn(A, Option<P>) -> bool) {
        let is_by_reference = starts.is_none();
        let mut level: Vec<usize> = match starts {
            Some(starts) => {
                let count = self.at.iter().flatten().count();
                let mut level = vec![];
                for (i, number) in starts.into_iter().enumerate() {
                    self.all.push(Place {
                        ast: graph.types[number as usize], number, parent: None, depth: 0, key: None, list: 0,
                        index: (count + i) as u32, is_by_reference: false, path: RefCell::new(None),
                    });
                    self.at[number as usize] = Some(self.all.len() - 1);
                    level.push(self.all.len() - 1);
                }
                level
            }
            None => self.at.iter().flatten().copied().collect(),
        };
        while !level.is_empty() {
            let mut next: Vec<usize> = vec![];
            let mut found: HMap<u32, usize> = HMap::default();
            for parent in level {
                for (number, index, param, is_pattern) in graph.edges(self.all[parent].number) {
                    let ast = graph.types[*number as usize];
                    if self.at[*number as usize].is_some() || !needs_place(t, ast) || !is_way(ast, *param) {
                        continue;
                    }
                    let key = param.map(|it| t.pr(it)).filter(|it| !it.is_index && !it.is_pattern).map(|it| it.key.clone());
                    let list = if param.is_some() { 2 } else if *is_pattern { 1 } else { 0 };
                    let depth = self.all[parent].depth + 1;
                    self.all.push(Place { ast, number: *number, parent: Some(parent), depth, key, list, index: *index, is_by_reference, path: RefCell::new(None) });
                    let place = self.all.len() - 1;
                    match found.get(number) {
                        None => {
                            found.insert(*number, next.len());
                            next.push(place);
                        }
                        Some(other) if self.compare(t, place, next[*other]) == Ordering::Less => next[*other] = place,
                        _ => {
                            self.all.pop();
                        }
                    }
                }
            }
            next.iter().for_each(|it| self.at[self.all[*it].number as usize] = Some(*it));
            level = next;
        }
    }
    fn compare(&self, t: &Types, a: usize, b: usize) -> Ordering {
        let (x, y) = (&self.all[a], &self.all[b]);
        (x.is_by_reference.cmp(&y.is_by_reference))
            .then(x.depth.cmp(&y.depth))
            .then_with(|| compare(&self.path(t, a), &self.path(t, b)))
            .then_with(|| self.compare_indexes(a, b))
    }
    fn compare_indexes(&self, a: usize, b: usize) -> Ordering {
        let (x, y) = (&self.all[a], &self.all[b]);
        let by_parent = match (x.parent, y.parent) {
            (Some(p), Some(q)) if p != q => self.compare_indexes(p, q),
            _ => Ordering::Equal,
        };
        by_parent.then(x.list.cmp(&y.list)).then(x.index.cmp(&y.index))
    }
    fn path(&self, t: &Types, place: usize) -> S {
        let at = &self.all[place];
        if let Some(path) = &*at.path.borrow() {
            return path.clone();
        }
        let path = match at.parent {
            Some(parent) => st(format!("{}\0{}", self.path(t, parent), at.key.as_deref().unwrap_or(""))),
            None if at.index > 0 => definition_id(t, at.ast),
            None => st(""),
        };
        *at.path.borrow_mut() = Some(path.clone());
        path
    }
}

fn is_own_definition(naming: Option<&Naming>) -> bool {
    naming.is_some_and(|it| it.definition_key.is_some() && it.origin.as_ref().is_none_or(|it| it.file.is_none()))
}
fn definition_id(t: &Types, ast: A) -> S {
    let naming = t[ast].naming.as_deref();
    if is_own_definition(naming) {
        return st(format!("0{}", naming.unwrap().definition_key.as_ref().unwrap()));
    }
    let origin = naming.and_then(|it| it.origin.as_deref()).cloned().unwrap_or_default();
    let mut parts = vec![origin.key.unwrap_or(st(""))];
    parts.extend(origin.within);
    parts.push(origin.file.unwrap_or(st("")));
    parts.extend(origin.groups);
    st(format!("1{}", parts.join("\0")))
}

fn names_by_place(t: &Types, places: &Places, place: usize) -> Vec<S> {
    let ast = places.all[place].ast;
    let mut name = t[ast].name.clone().unwrap();
    let mut names = vec![name.clone()];
    names.extend(own_names(t, ast));
    names.push(t[ast].naming.as_ref().and_then(|it| it.full_name.clone()).unwrap_or(name.clone()));
    let mut others = vec![];
    let mut at = &places.all[place];
    while let Some(up) = at.parent {
        let parent = places.all[up].ast;
        let key = part_of_name(at.key.as_deref().unwrap_or(""));
        let within = join_names(&key, &name);
        if !key.is_empty() && others.is_empty() {
            let both = format!("{key}{name}");
            others.push(if *within == *both { key.clone() } else { both.into() });
        }
        name = if t.has_name(parent) { join_names(t[parent].name.as_ref().unwrap(), &within) } else { within.clone() };
        names.extend([within.clone(), name.clone()]);
        names.extend(own_names(t, parent).iter().map(|it| join_names(it, &within)));
        at = &places.all[up];
    }
    names.extend(others);
    let mut distinct: Vec<S> = vec![];
    for name in names {
        let name = start_like_name(&name);
        if !distinct.contains(&name) {
            distinct.push(name);
        }
    }
    distinct
}
pub fn part_of_name(text: &str) -> S {
    let starts_with_digit = text.trim_start_matches(is_space).starts_with(|c: char| c.is_ascii_digit());
    let name = to_safe(&format!("x{}{text}", if starts_with_digit { "" } else { " " }));
    let mut chars = name.chars();
    chars.next();
    st(chars.as_str())
}
fn start_like_name(part: &S) -> S {
    if part.starts_with(|c: char| c.is_ascii_digit()) { st(format!("_{part}")) } else { part.clone() }
}
fn own_names(t: &Types, ast: A) -> Vec<S> {
    let Some(naming) = t[ast].naming.as_deref() else { return vec![] };
    let standalone = t[ast].name.clone().unwrap_or(st(""));
    let with_custom = |name: S| {
        if !name.is_empty() && naming.source == Some(Source::CustomName) { join_names(&name, &standalone) } else { name }
    };
    let origin = naming.origin.as_deref();
    let origin_key = origin.and_then(|it| it.key.as_ref());
    let key = if is_own_definition(Some(naming)) { naming.definition_key.as_ref() } else { origin_key };
    let key = with_custom(key.map_or(st(""), |it| to_safe(it)));
    let part = with_custom(part_of_name(origin_key.map_or("", |it| it)));
    let mut names = vec![key.clone(), if key.is_empty() { st("") } else { start_like_name(&part) }];
    let own = [key, standalone.clone(), part].into_iter().find(|it| !it.is_empty());
    if let (Some(origin), Some(own)) = (origin, own) {
        for list in [&origin.within, &origin.groups] {
            let mut prefix = String::new();
            for holder in list.iter().rev() {
                prefix = format!("{holder} {prefix}");
                names.push(join_names(&to_safe(&prefix), &own));
            }
        }
    }
    names.retain(|it| !it.is_empty());
    names
}
fn join_names(prefix: &str, name: &str) -> S {
    if name.strip_prefix(prefix).is_some_and(|it| !starts_lower(it)) {
        return st(name);
    }
    if prefix.ends_with(name) { st(prefix) } else { st(format!("{prefix}{name}")) }
}

////////////////////////////////////////////     claims

struct Claim {
    ast: A,
    place: usize,
    names: Vec<S>,
    at: usize,
    rank: u32,
}
const BY_KEY: u32 = 6;
const BY_PLACE: u32 = 7;

fn rank_of(t: &Types, ast: A, root: A) -> u32 {
    if ast == root {
        return 0;
    }
    if let Some(rank) = rank_by_own_key(t, ast, t[ast].name.as_ref().unwrap()) {
        return rank;
    }
    let Some(naming) = t[ast].naming.as_deref() else { return 5 };
    if is_own_definition(Some(naming)) {
        return 2;
    }
    if let Some(origin) = &naming.origin {
        return if origin.file.is_some() { 4 } else { 3 };
    }
    if naming.source == Some(Source::Key) || (naming.source == Some(Source::Ref) && !naming.is_definition_copy) { BY_KEY } else { 5 }
}
fn rank_by_own_key(t: &Types, ast: A, name: &str) -> Option<u32> {
    let naming = t[ast].naming.as_deref()?;
    if is_own_definition(Some(naming)) {
        return (*to_safe(naming.definition_key.as_ref()?) == *name).then_some(1);
    }
    let origin = naming.origin.as_ref()?;
    let key = origin.key.as_ref().map_or(st(""), |it| to_safe(it));
    (*key == *name).then_some(if origin.file.is_some() { 4 } else { 2 })
}

fn settle_claims(t: &mut Types, heap: &Heap, root: A, types: Vec<usize>, places: &Places, taken: &mut HSet<S>, reserved: &Reserved) {
    let mut claims: Vec<Claim> = types
        .into_iter()
        .map(|place| {
            let ast = places.all[place].ast;
            Claim { ast, place, names: vec![t[ast].name.clone().unwrap()], at: 0, rank: rank_of(t, ast, root) }
        })
        .collect();
    let mut given: Vec<(S, usize)> = vec![];
    let mut contested: HSet<S> = HSet::default();
    let mut numbered: Vec<usize> = vec![];
    let mut open: Vec<usize> = (0..claims.len()).collect();
    while !open.is_empty() {
        let all: Vec<usize> = given.drain(..).map(|it| it.1).chain(open.drain(..)).collect();
        let claimed = group_by(all, |it| claims[*it].names[claims[*it].at].clone());
        for (name, claimants) in claimed {
            let is_taken = taken.contains(&name);
            let is_allowed = |claim: &Claim| {
                (claim.at == 0 && claim.rank != BY_KEY)
                    || !reserved.contains_key(&name)
                    || t[claim.ast].naming.as_ref().and_then(|it| it.definition_key.as_ref()).map_or(st(""), |it| to_safe(it)) == name
                    || (claim.at == 0
                        && matches!(t[claim.ast].t, T::Enum(_))
                        && reserved[&name].contains(&Some(members_of_enum(t, heap, claim.ast))))
            };
            if claimants.len() > 1 || contested.contains(&name) || is_taken || !claimants.iter().all(|it| is_allowed(&claims[*it])) {
                for one in &claimants {
                    if claims[*one].at == 0 {
                        claims[*one].names = names_by_place(t, places, claims[*one].place);
                    }
                }
            }
            let rank = |it: &Claim| if it.at == 0 { it.rank } else { rank_by_own_key(t, it.ast, &name).unwrap_or(BY_PLACE) };
            let allowed: Vec<usize> = claimants.iter().copied().filter(|it| is_allowed(&claims[*it])).collect();
            let best = allowed.iter().map(|it| rank(&claims[*it])).min();
            let holders: Vec<usize> = allowed.into_iter().filter(|it| Some(rank(&claims[*it])) == best).collect();
            let left = |it: usize| &claims[it].names[claims[it].at..];
            let are_alike = holders.iter().all(|it| left(*it) == left(holders[0]));
            let holder = if is_taken || (best == Some(BY_PLACE) && contested.contains(&name)) {
                None
            } else {
                let by_key = holders.iter().copied().find(|it| {
                    let naming = t[claims[*it].ast].naming.as_deref();
                    is_own_definition(naming) && naming.unwrap().definition_key.as_ref() == Some(&name)
                });
                by_key.or_else(|| {
                    let first = holders.iter().copied().reduce(|a, b| {
                        if places.compare(t, claims[a].place, claims[b].place) != Ordering::Greater { a } else { b }
                    });
                    first.filter(|it| are_alike)
                })
            };
            match holder {
                Some(holder) => given.push((name.clone(), holder)),
                None if !holders.is_empty() => {
                    contested.insert(name.clone());
                }
                None => {}
            }
            for claim in claimants {
                if Some(claim) == holder {
                    continue;
                }
                if (are_alike && !is_taken && holders.contains(&claim)) || claims[claim].at == claims[claim].names.len() - 1 {
                    numbered.push(claim);
                } else {
                    claims[claim].at += 1;
                    open.push(claim);
                }
            }
        }
    }
    for (name, claim) in given {
        if RESERVED_TYPE_NAMES.contains(&&*name) {
            numbered.push(claim);
        } else {
            t[claims[claim].ast].name = Some(name.clone());
            taken.insert(name);
        }
    }
    numbered.sort_by(|a, b| places.compare(t, claims[*a].place, claims[*b].place));
    let mut last_numbers: HMap<S, u32> = HMap::default();
    for claim in numbered {
        let Claim { ast, names, at, .. } = &claims[claim];
        let number = last_numbers.entry(names[*at].clone()).or_insert(0);
        let name = loop {
            *number += 1;
            let name = st(format!("{}{number}", names[*at]));
            if !taken.contains(&name) && !contested.contains(&name) && !reserved.contains_key(&name) {
                break name;
            }
        };
        t[*ast].name = Some(name.clone());
        taken.insert(name);
    }
}

////////////////////////////////////////////     comments with names in them

fn mention_patterns(t: &mut Types, ast: A, places: &Places, place: usize) {
    let T::Interface { patterns: Some(patterns), params, .. } = t[ast].t.clone() else { return };
    let mut holder = &places.all[place];
    while let (false, Some(parent)) = (t.has_name(holder.ast), holder.parent) {
        holder = &places.all[parent];
    }
    for Pattern { ast: member, pattern, in_key_type } in patterns {
        if in_key_type {
            continue;
        }
        let by = if t.has_name(holder.ast) {
            format!(" by `{}`'s JSON-Schema definition\n", t[holder.ast].name.as_ref().unwrap())
        } else {
            " ".into()
        };
        let comment = format!("This interface was referenced{by}via the `patternProperty` \"{}\".", pattern.replace("*/", "*\\/"));
        let one = &mut t[member];
        if one.own_comment.is_none() {
            one.own_comment = Some(one.comment.clone());
        }
        one.comment = Some(match &one.comment {
            Some(before) if !before.is_empty() => st(format!("{before}\n\n{comment}")),
            _ => st(comment),
        });
    }
    for param in params.iter().map(|it| t.pr(*it)).filter(|it| it.is_index).map(|it| it.ast).collect::<Vec<_>>() {
        if let T::Union { params, of_patterns: true, .. } = &t[param].t {
            let comments: Vec<S> =
                params.iter().filter(|it| !t.has_name(**it)).filter_map(|it| t[*it].comment.clone()).filter(|it| !it.is_empty()).collect();
            t[param].comment = Some(st(comments.join("\n\n"))).filter(|it| !it.is_empty());
        }
    }
}

////////////////////////////////////////////     defaults of types that are the same

#[derive(Default)]
pub struct SameTypes {
    compared: HSet<(A, A)>,
    pairs: Vec<(P, P)>,
}

pub fn without_wrapper(t: &Types, mut ast: A) -> A {
    let mut seen = vec![];
    while let T::Union { params, .. } | T::Intersection { params, .. } = &t[ast].t {
        if params.len() != 1 || seen.contains(&ast) {
            break;
        }
        seen.push(ast);
        ast = params[0];
    }
    ast
}
fn params_by_key(t: &Types, params: &[P]) -> Vec<(String, P)> {
    let key = |it: &Param| if it.is_index { format!("[{:?}]", it.key_types) } else { format!(".{}", it.key) };
    let mut found: Vec<(String, P)> = vec![];
    let mut at: HMap<String, usize> = HMap::default();
    for param in params.iter().filter(|it| t.pr(**it).is_printed()) {
        let key = key(t.pr(*param));
        match at.get(&key) {
            Some(i) => found[*i].1 = *param,
            None => {
                at.insert(key.clone(), found.len());
                found.push((key, *param));
            }
        }
    }
    found
}
fn leave_out_defaults(t: &mut Types, ast: A) {
    let mut seen: HSet<A> = HSet::default();
    let mut pending = vec![ast];
    while let Some(next) = pending.pop() {
        if !seen.insert(next) {
            continue;
        }
        if let T::Interface { params, .. } = &t[next].t {
            for (_, param) in params_by_key(t, params) {
                t.pm(param).default_text = None;
            }
        }
        pending.extend(t.members(next).into_iter().filter(|it| !t.has_name(*it)));
    }
}

impl SameTypes {
    pub fn add(&mut self, t: &mut Types, one: A, other: A) {
        type Pending = Vec<(Option<A>, Option<A>)>;
        let mut pending: Pending = vec![(Some(one), Some(other))];
        let add_all = |pending: &mut Pending, ones: &[A], others: &[A]| {
            if ones.len() == others.len() {
                pending.extend(ones.iter().zip(others).map(|it| (Some(*it.0), Some(*it.1))));
            } else {
                pending.extend(ones.iter().chain(others).map(|it| (Some(*it), None)));
            }
        };
        while let Some((first, second)) = pending.pop() {
            let a = first.map(|it| without_wrapper(t, it));
            let b = second.map(|it| without_wrapper(t, it));
            if a == b {
                continue;
            }
            let (a, b) = match (a, b) {
                (Some(a), Some(b)) if std::mem::discriminant(&t[a].t) == std::mem::discriminant(&t[b].t) => (a, b),
                _ => {
                    for one in [a, b].into_iter().flatten() {
                        if !t.has_name(one) {
                            leave_out_defaults(t, one);
                        }
                    }
                    continue;
                }
            };
            if !self.compared.insert((a, b)) {
                continue;
            }
            match (&t[a].t, &t[b].t) {
                (T::Interface { params, supers, .. }, T::Interface { params: other_params, supers: other_supers, .. }) => {
                    let (supers, other_supers) = (supers.clone(), other_supers.clone());
                    let ones = params_by_key(t, params);
                    let others = params_by_key(t, other_params);
                    let by_key: HMap<&str, P> = others.iter().map(|it| (&*it.0, it.1)).collect();
                    let own: HSet<&str> = ones.iter().map(|it| &*it.0).collect();
                    let mut pairs: Vec<(Option<P>, Option<P>)> =
                        ones.iter().map(|it| (Some(it.1), by_key.get(&*it.0).copied())).collect();
                    pairs.extend(others.iter().filter(|it| !own.contains(&*it.0)).map(|it| (None, Some(it.1))));
                    for (param, same) in pairs {
                        match (param, same) {
                            (Some(param), Some(same)) => {
                                if t.pr(param).default_text.is_some() || t.pr(same).default_text.is_some() {
                                    self.pairs.push((param, same));
                                }
                            }
                            (one, other) => t.pm(one.or(other).unwrap()).default_text = None,
                        }
                        pending.push((param.map(|it| t.pr(it).ast), same.map(|it| t.pr(it).ast)));
                    }
                    add_all(&mut pending, &supers, &other_supers);
                }
                (T::Tuple { params, spread, .. }, T::Tuple { params: others, spread: other, .. }) => {
                    for i in 0..params.len().max(others.len()) {
                        pending.push((params.get(i).copied().or(*spread), others.get(i).copied().or(*other)));
                    }
                    if let (Some(a), Some(b)) = (spread, other) {
                        pending.push((Some(*a), Some(*b)));
                    }
                }
                (
                    T::Union { params, .. } | T::Intersection { params, .. },
                    T::Union { params: others, .. } | T::Intersection { params: others, .. },
                ) => add_all(&mut pending, params, others),
                _ => add_all(&mut pending, &t.members(a), &t.members(b)),
            }
        }
    }
    pub fn leave_out_others(&self, t: &mut Types, are_all_of: bool) {
        loop {
            let mut has_changed = false;
            for (one, other) in &self.pairs {
                let (a, b) = (t.pr(*one).default_text.clone(), t.pr(*other).default_text.clone());
                if a != b && !(are_all_of && a.clone().or(b.clone()) == b.or(a)) {
                    t.pm(*one).default_text = None;
                    t.pm(*other).default_text = None;
                    has_changed = true;
                }
            }
            if !has_changed {
                break;
            }
        }
    }
}
pub fn keep_shared_defaults(t: &mut Types, one: A, other: A, are_all_of: bool) {
    let mut types = SameTypes::default();
    types.add(t, one, other);
    types.leave_out_others(t, are_all_of);
}
#[allow(dead_code)]
type Unused = Rc<()>;
