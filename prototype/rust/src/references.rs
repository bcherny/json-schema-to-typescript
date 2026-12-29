//! references.ts for one document. A reference to another one is an error: the prototype reads no other files
use crate::core::*;
use crate::text::*;
use rustc_hash::{FxHashMap as HMap, FxHashSet as HSet};
use std::rc::Rc;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kd {
    Schema,
    Map,
    Unknown,
    Data,
}

#[derive(Clone)]
struct Resource {
    node: V,
    uri: Rc<str>,
    anchors: HMap<S, Id>,
    dynamic_anchors: HMap<S, Id>,
    targets: HMap<S, Target>,
    draft: Draft,
}
#[derive(Clone, Copy)]
struct Draft {
    ref_overrides_siblings: bool,
    has_legacy_id: bool,
}
#[derive(Clone)]
pub struct Target {
    pub node: V,
    pub path: S,
}
pub struct Reference {
    pub text: S,
    resource: usize,
    kind: Kd,
    pub target: Option<Target>,
    pub error: Option<S>,
    is_lazy: bool,
}
#[derive(Clone, Copy, Default)]
struct Place {
    holder: Option<Id>,
    key: K,
    kind: Option<Kd>,
    resource: Option<usize>,
}

pub struct Linker<'a> {
    heap: &'a mut Heap,
    root: V,
    location: &'a str,
    places: Vec<Option<Place>>,
    all: Vec<Resource>,
    resources: Vec<usize>,
    by_uri: HMap<Rc<str>, usize>,
    by_node: HMap<Id, usize>,
    anchors: HMap<S, Id>,
    unknown_ids: HMap<Rc<str>, Id>,
    candidates: HMap<Id, (usize, usize)>,
    refs: Vec<(Id, usize)>,
    references: Vec<Reference>,
    reference_at: HMap<Id, usize>,
    dynamic_refs: Vec<(Id, usize)>,
}

pub struct Linked {
    pub links: Vec<Reference>,
    places: Vec<Option<Place>>,
    root: V,
}

const NO_BASE: &str = "json-schema-document:///1/2/3/4/";

type Passed = HMap<Id, HMap<Vec<S>, Option<V>>>;

fn draft_of(schema: &str) -> Draft {
    let version = schema
        .strip_prefix("https://")
        .or(schema.strip_prefix("http://"))
        .and_then(|it| it.strip_prefix("json-schema.org/draft-0"))
        .and_then(|it| it.split_once('/'))
        .map(|it| it.0)
        .filter(|it| matches!(*it, "3" | "4" | "5" | "6" | "7"));
    Draft { ref_overrides_siblings: version.is_some(), has_legacy_id: matches!(version, Some("3" | "4")) }
}
fn holds_kind(key: K) -> Kd {
    match holds(key) {
        Some(Holds::Map) => Kd::Map,
        Some(Holds::Data | Holds::Json) => Kd::Unknown,
        Some(_) => Kd::Schema,
        None if key == kw::CONTAINS || key == kw::CONTENT_SCHEMA => Kd::Schema,
        None if key == kw::DEPENDENT_SCHEMAS => Kd::Map,
        None => Kd::Unknown,
    }
}
fn is_name(text: &str) -> bool {
    !text.is_empty() && !text.starts_with('/')
}
fn resolve_id(uri: &str, base: &str) -> Option<Rc<str>> {
    resolve_uri(uri, base).or_else(|| resolve_uri(uri, NO_BASE)).map(|it| it.into())
}
pub fn child(heap: &Heap, node: Id, key: &str) -> Option<V> {
    match &heap.n[node as usize].kind {
        Kind::Obj(map) => map.get(k(key)).cloned(),
        Kind::Arr(list) => key.parse::<usize>().ok().filter(|it| it.to_string() == key).and_then(|it| list.get(it).cloned()),
    }
}

pub fn link_references(heap: &mut Heap, root: V, location: &str) -> Linked {
    let mut at = Linker {
        heap,
        root: root.clone(),
        location,
        places: vec![],
        all: vec![],
        resources: vec![],
        by_uri: HMap::default(),
        by_node: HMap::default(),
        anchors: HMap::default(),
        unknown_ids: HMap::default(),
        candidates: HMap::default(),
        refs: vec![],
        references: vec![],
        reference_at: HMap::default(),
        dynamic_refs: vec![],
    };
    if let Some(id) = at.heap.as_obj(&root) {
        let has_definitions = at.heap.has(id, kw::DEFINITIONS);
        let has_defs = at.heap.has(id, kw::DEFS);
        let draft = match at.heap.r(id, kw::SCHEMA) {
            V::Str(schema) => draft_of(schema),
            _ => Draft { ref_overrides_siblings: has_definitions && !has_defs, has_legacy_id: !has_defs },
        };
        let resource = at.add_resource(id, NO_BASE.into(), draft);
        at.visit(id, resource, Kd::Schema);
    }
    at.follow_all();
    // every reference gets its number, now that what the nodes say isn't needed
    let mut links: Vec<usize> = vec![];
    for (node, reference) in at.refs.clone() {
        at.link(node, reference, &mut links);
    }
    for (node, resource) in at.dynamic_refs.clone() {
        let Some(target) = at.follow_dynamic(node, resource) else { continue };
        at.references.push(Reference {
            text: target.path.clone(), resource, kind: Kd::Schema, target: Some(target), error: None, is_lazy: false,
        });
        let reference = at.references.len() - 1;
        at.heap.del(node, kw::DYNAMIC_REF);
        at.heap.del(node, kw::RECURSIVE_REF);
        if !at.heap.has(node, kw::REF) {
            at.link(node, reference, &mut links);
        } else {
            let member = at.heap.obj(Map::default());
            at.link(member, reference, &mut links);
            let mut list = at.heap.list_at(node, kw::ALL_OF).unwrap_or_default();
            list.push(V::Ref(member));
            let list = at.heap.arr(list);
            at.heap.set(node, kw::ALL_OF, list);
        }
    }
    let mut references: Vec<Option<Reference>> = at.references.into_iter().map(Some).collect();
    Linked { links: links.into_iter().map(|it| references[it].take().unwrap()).collect(), places: at.places, root }
}

fn place(places: &[Option<Place>], id: Id) -> Option<Place> {
    places.get(id as usize).copied().flatten()
}
fn pointer_of(places: &[Option<Place>], root: &V, node: Id) -> Option<Vec<S>> {
    let mut at = place(places, node);
    if at.and_then(|it| it.holder).is_none() && *root != V::Ref(node) {
        return None;
    }
    let mut keys = vec![];
    let mut passed = IdSet::default();
    while let Some(Place { holder: Some(holder), key, .. }) = at {
        if !passed.insert(holder) {
            break;
        }
        keys.push(s(key));
        at = place(places, holder);
    }
    keys.reverse();
    Some(keys)
}

impl Linked {
    pub fn pointer_of(&self, node: Id) -> Option<Vec<S>> {
        pointer_of(&self.places, &self.root, node)
    }
}

impl Linker<'_> {
    fn place(&self, id: Id) -> Option<Place> {
        place(&self.places, id)
    }
    fn set_place(&mut self, id: Id, place: Place) {
        if self.places.len() <= id as usize {
            self.places.resize(self.heap.n.len().max(id as usize + 1), None);
        }
        self.places[id as usize] = Some(place);
    }
    fn resource_of(&self, node: &V) -> Option<usize> {
        if let V::Ref(id) = node { self.place(*id).and_then(|it| it.resource) } else { None }
    }
    fn str(&self, node: Id, key: K) -> Option<S> {
        self.heap.r(node, key).str().cloned()
    }

    fn add_resource(&mut self, node: Id, uri: Rc<str>, draft: Draft) -> usize {
        let resource = match self.candidates.get(&node) {
            Some((resource, _)) => *resource,
            None => self.new_resource(node, uri.clone(), draft),
        };
        self.resources.push(resource);
        self.by_node.entry(node).or_insert(resource);
        self.by_uri.entry(uri).or_insert(resource);
        resource
    }
    fn new_resource(&mut self, node: Id, uri: Rc<str>, draft: Draft) -> usize {
        self.all.push(Resource {
            node: V::Ref(node), uri, anchors: HMap::default(), dynamic_anchors: HMap::default(), targets: HMap::default(), draft,
        });
        self.all.len() - 1
    }

    fn visit(&mut self, node: Id, mut resource: usize, kind: Kd) {
        let is_obj = self.heap.is_obj(node);
        let mut place = self.place(node).unwrap_or_default();
        let is_map = kind == Kd::Map && place.kind == Some(Kd::Schema);
        if place.kind.is_some() && (kind == Kd::Unknown || place.kind != Some(Kd::Unknown)) && !is_map {
            if kind == Kd::Schema && is_obj {
                self.read_names(node, resource);
            }
            return;
        }
        place.kind = Some(kind);
        self.set_place(node, place);
        if kind == Kd::Schema && is_obj {
            resource = self.read_names(node, resource);
        } else if kind == Kd::Unknown && is_obj {
            let id = match self.heap.r(node, kw::ID) {
                V::Undef if self.all[resource].draft.has_legacy_id => self.str(node, kw::LEGACY_ID),
                id => id.str().cloned(),
            };
            let id = id.filter(|it| self.looks_like_schema(node)).unwrap_or(st(""));
            let (file, name) = split_ref(&id);
            if let Some(uri) = (!file.is_empty()).then(|| resolve_id(file, &self.all[resource].uri)).flatten() {
                self.unknown_ids.entry(uri.clone()).or_insert(node);
                let outer = resource;
                resource = self.new_resource(node, uri, self.all[outer].draft);
                self.candidates.insert(node, (resource, outer));
            }
            for anchor in [Some(st(name)), self.str(node, kw::ANCHOR), self.str(node, kw::DYNAMIC_ANCHOR)].into_iter().flatten() {
                if is_name(&anchor) {
                    self.anchors.entry(anchor.clone()).or_insert(node);
                    if matches!(self.all[resource].node, V::Ref(id) if self.candidates.contains_key(&id)) {
                        self.all[resource].anchors.entry(anchor).or_insert(node);
                    }
                }
            }
        }
        place.resource = Some(resource);
        self.set_place(node, place);
        if is_obj {
            if let Some(dynamic) = self.str(node, kw::DYNAMIC_REF) {
                if !is_name(split_ref(&dynamic).1) && !self.heap.has(node, kw::REF) {
                    self.heap.del(node, kw::DYNAMIC_REF);
                    self.heap.set(node, kw::REF, V::Str(dynamic));
                }
            }
            if let Some(known) = self.reference_at.get(&node).copied() {
                self.references[known].kind = kind;
                if let Some(V::Ref(target)) = self.references[known].target.as_ref().map(|it| it.node.clone()) {
                    let at = self.resource_of(&V::Ref(target)).unwrap_or(resource);
                    self.visit(target, at, kind);
                }
            } else if self.heap.r(node, kw::REF).str().is_some() {
                self.add_reference(node, resource, kind);
            }
            if kind == Kd::Schema && (self.str(node, kw::DYNAMIC_REF).is_some() || self.str(node, kw::RECURSIVE_REF).is_some()) {
                self.dynamic_refs.push((node, resource));
            }
        }
        for (key, value) in self.heap.entries(node) {
            let V::Ref(value) = value else { continue };
            if self.place(value).is_none() {
                self.set_place(value, Place { holder: Some(node), key, kind: None, resource: None });
            }
            if !is_obj {
                self.visit(value, resource, kind);
            } else if kind == Kd::Map {
                self.visit(value, resource, Kd::Schema);
            } else if !is_json_data(key) {
                self.visit(value, resource, if kind == Kd::Unknown { kind } else { holds_kind(key) });
            } else if key == kw::ENUM && self.str(value, kw::REF).is_some() && !self.reference_at.contains_key(&value) {
                self.add_reference(value, resource, Kd::Data);
            }
        }
    }

    fn looks_like_schema(&self, node: Id) -> bool {
        self.heap.o(node).e.iter().any(|(key, it)| {
            (is_keyword(*key) && *key != kw::ID && *key != kw::LEGACY_ID) || *key == kw::REF
        })
    }

    fn add_reference(&mut self, node: Id, resource: usize, kind: Kd) -> usize {
        let text = self.str(node, kw::REF).unwrap();
        self.references.push(Reference { text, resource, kind, target: None, error: None, is_lazy: false });
        let reference = self.references.len() - 1;
        self.reference_at.insert(node, reference);
        self.refs.push((node, reference));
        reference
    }

    fn read_names(&mut self, schema: Id, outer: usize) -> usize {
        let outer = self.candidates.get(&schema).map_or(outer, |it| it.1);
        let mut resource = outer;
        let draft = self.str(schema, kw::SCHEMA).map_or(self.all[outer].draft, |it| draft_of(&it));
        let id = match self.heap.r(schema, kw::ID) {
            V::Undef | V::Null if draft.has_legacy_id => self.str(schema, kw::LEGACY_ID),
            id => id.str().cloned(),
        };
        let mut id_name = None;
        if let Some(id) = &id {
            let (file, name) = split_ref(id);
            id_name = is_name(name).then(|| st(name));
            let is_ignored = file.is_empty() || (draft.ref_overrides_siblings && self.heap.r(schema, kw::REF).str().is_some());
            let uri = if is_ignored { None } else { resolve_id(file, &self.all[outer].uri) };
            if let Some(uri) = uri {
                if self.root == V::Ref(schema) {
                    self.all[outer].uri = uri.clone();
                    self.by_uri.insert(uri, outer);
                } else if !name.is_empty() && self.by_uri.contains_key(&uri) {
                    resource = self.by_uri[&uri];
                } else if let Some(same) = self.by_node.get(&schema).copied() {
                    self.by_uri.entry(uri).or_insert(same);
                    resource = same;
                } else {
                    resource = self.add_resource(schema, uri, draft);
                }
            }
        }
        let dynamic = self.str(schema, kw::DYNAMIC_ANCHOR);
        for anchor in [id_name, self.str(schema, kw::ANCHOR), dynamic.clone()].into_iter().flatten() {
            self.all[resource].anchors.entry(anchor.clone()).or_insert(schema);
            self.anchors.entry(anchor).or_insert(schema);
        }
        if let Some(dynamic) = dynamic {
            self.all[resource].dynamic_anchors.entry(dynamic).or_insert(schema);
        }
        resource
    }

    fn resource_in(&mut self, id: &str) -> Option<usize> {
        if let Some(node) = self.unknown_ids.get(id).copied() {
            if !self.by_uri.contains_key(id) {
                let at = self.resource_of(&V::Ref(node)).unwrap();
                self.visit(node, at, Kd::Schema);
            }
        }
        self.by_uri.get(id).copied()
    }
    fn embedded_in(&mut self, resource: usize, text: &str, from: Option<Id>) -> Option<usize> {
        let (file, fragment) = split_ref(text);
        let uri = resolve_id(file, &self.all[resource].uri)?;
        let embedded = self.resource_in(&uri)?;
        let is_deep = fragment.chars().any(|it| it != '/');
        (is_deep || !self.is_within(from, &self.all[embedded].node)).then_some(embedded)
    }
    fn is_within(&self, node: Option<Id>, outer: &V) -> bool {
        let mut at = node;
        let mut passed = IdSet::default();
        while let Some(id) = at {
            if V::Ref(id) == *outer {
                return true;
            }
            if !passed.insert(id) {
                return false;
            }
            let place = self.place(id).unwrap_or_default();
            let is_member = place.holder.is_some_and(|it| !self.heap.is_obj(it) || holds(place.key) == Some(Holds::Array));
            at = if is_member { place.holder } else { None };
        }
        false
    }

    fn follow(&mut self, text: &str, resource: usize, from: Option<Id>, passed: &mut Passed) -> Option<Target> {
        let (file, fragment) = split_ref(text);
        let target = if file.is_empty() {
            resource
        } else if let Some(embedded) = self.embedded_in(resource, text, from) {
            embedded
        } else if resolve_uri(file, self.location).as_deref() == Some(self.location) {
            self.resources[0]
        } else {
            fail(format!("NOT IN THE PROTOTYPE: $ref \"{text}\" to another file"));
        };
        let target_node = self.all[target].node.clone();
        let V::Ref(target_id) = target_node else { unreachable!() };
        if fragment.is_empty() || (fragment == "/" && child(self.heap, target_id, "").is_none()) {
            let node = if file.is_empty() && self.is_within(from, &target_node) { self.root.clone() } else { target_node };
            return Some(Target { path: self.path_of(&node), node });
        }
        if let Some(known) = self.all[target].targets.get(fragment) {
            return Some(known.clone());
        }
        let decoded = decode_percent(fragment);
        for text in [Some(fragment), (decoded != fragment).then_some(&decoded[..])].into_iter().flatten() {
            if is_name(text) {
                let node = self.all[target].anchors.get(text).or(self.anchors.get(text)).copied();
                if let Some(node) = node.map(V::Ref) {
                    return Some(Target { path: self.path_of(&node), node });
                }
                continue;
            }
            let first = self.resources[0];
            for start in [Some(target), (first != target).then_some(first)].into_iter().flatten() {
                let keys: Vec<S> = text[1..].split('/').map(|it| st(decode_segment(it))).collect();
                if let Some(node) = self.walk(self.all[start].node.clone(), target, &keys, passed) {
                    let result = Target { path: self.path_of(&node), node };
                    if passed.is_empty() {
                        self.all[target].targets.insert(st(fragment), result.clone());
                    }
                    return Some(result);
                }
            }
        }
        None
    }

    fn walk(&mut self, mut node: V, mut resource: usize, keys: &[S], passed: &mut Passed) -> Option<V> {
        let mut i = 0;
        while i < keys.len() {
            let V::Ref(id) = node else { return None };
            resource = self.resource_of(&node).unwrap_or(resource);
            let mut found = child(self.heap, id, &keys[i]).map(|it| (keys[i].clone(), it, i));
            if found.is_none() {
                for end in (i + 2..=keys.len()).rev() {
                    let key = st(keys[i..end].join("/"));
                    if let Some(value) = child(self.heap, id, &key) {
                        found = Some((key, value, end - 1));
                        break;
                    }
                }
            }
            if let Some((key, value, last)) = found {
                i = last + 1;
                if let V::Ref(child) = value {
                    if self.resource_of(&value).is_none() {
                        let mut place = self.place(child).unwrap_or_default();
                        if place.holder.is_none() {
                            (place.holder, place.key) = (Some(id), k(&key));
                        }
                        place.resource = Some(resource);
                        self.set_place(child, place);
                    }
                }
                node = value;
            } else if self.heap.r(id, kw::REF).str().is_some() {
                let rest = keys[i..].to_vec();
                if let Some(known) = passed.entry(id).or_default().get(&rest) {
                    return known.clone();
                }
                passed.get_mut(&id).unwrap().insert(rest.clone(), None);
                let reference = match self.reference_at.get(&id) {
                    Some(reference) => *reference,
                    None => self.add_reference(id, resource, Kd::Unknown),
                };
                let (text, at) = (self.references[reference].text.clone(), self.references[reference].resource);
                let next = self.follow(&text, at, Some(id), passed);
                let result = next.and_then(|it| self.walk(it.node, resource, &rest, passed));
                passed.get_mut(&id).unwrap().insert(rest, result.clone());
                return result;
            } else {
                return None;
            }
        }
        Some(node)
    }

    fn path_of(&self, node: &V) -> S {
        let keys = if let V::Ref(id) = node { pointer_of(&self.places, &self.root, *id) } else { None };
        let mut path = String::from("#");
        for key in keys.unwrap_or_default() {
            path.push('/');
            path.push_str(&encode_segment(&key));
        }
        path.into()
    }

    fn follow_all(&mut self) {
        let mut i = 0;
        while i < self.refs.len() {
            let (node, reference) = self.refs[i];
            i += 1;
            let Reference { text, resource, kind, .. } = &self.references[reference];
            let (text, resource, kind) = (text.clone(), *resource, *kind);
            let target = self.follow(&text, resource, Some(node), &mut HMap::default());
            match &target {
                Some(Target { node: V::Ref(id), .. }) if kind != Kd::Data => {
                    let at = self.resource_of(&V::Ref(*id)).unwrap_or(resource);
                    let kind = if kind == Kd::Unknown { self.place(*id).and_then(|it| it.kind).unwrap_or(Kd::Schema) } else { kind };
                    self.references[reference].target = target.clone();
                    self.visit(*id, at, kind);
                }
                Some(_) => {}
                None => {
                    self.references[reference].is_lazy = is_name(split_ref(&text).1);
                    self.references[reference].error = Some(st(format!("Failed to resolve $ref \"{text}\"")));
                }
            }
            self.references[reference].target = target;
        }
    }

    fn link(&mut self, node: Id, reference: usize, links: &mut Vec<usize>) {
        self.heap.del(node, kw::ANCHOR);
        self.heap.del(node, kw::DYNAMIC_ANCHOR);
        self.reference_at.insert(node, reference);
        self.heap.set(node, kw::REF, V::Link(links.len() as u32));
        links.push(reference);
    }

    fn follow_dynamic(&mut self, node: Id, resource: usize) -> Option<Target> {
        let dynamic = self.str(node, kw::DYNAMIC_REF);
        let text = dynamic.clone().or_else(|| self.str(node, kw::RECURSIVE_REF))?;
        let target = self.follow(&text, resource, None, &mut HMap::default())?;
        let name = split_ref(&text).1;
        let anchor_in = |at: &Self, resource: usize| -> Option<Id> {
            if dynamic.is_some() {
                return at.all[resource].dynamic_anchors.get(name).copied();
            }
            at.heap.as_obj(&at.all[resource].node).filter(|it| *at.heap.r(*it, kw::RECURSIVE_ANCHOR) == V::Bool(true))
        };
        let V::Ref(id) = target.node else { return Some(target) };
        if self.resource_of(&target.node).and_then(|it| anchor_in(self, it)) != Some(id) {
            return Some(target);
        }
        let mut candidates: Vec<Id> = self.resources.iter().filter_map(|it| anchor_in(self, *it)).collect();
        if let Some(first) = anchor_in(self, self.resources[0]) {
            candidates = vec![first];
        }
        match candidates[..] {
            [] => Some(target),
            [node] => Some(Target { path: self.path_of(&V::Ref(node)), node: V::Ref(node) }),
            _ => None,
        }
    }
}

////////////////////////////////////////////     inlining

pub struct Inlined {
    pub text: S,
    pub path: S,
    pub alias: Option<S>,
    pub value: V,
    pub holder: Id,
    pub key: K,
}

pub struct Inliner<'a> {
    pub heap: &'a mut Heap,
    links: &'a [Reference],
    results: HMap<Id, V>,
    merged: HMap<Id, (Id, Id)>,
    paths: HMap<VKey, S>,
    aliases: HMap<VKey, S>,
    stand_ins: HMap<Id, V>,
    visited: IdSet,
    inlined: HMap<Id, HSet<K>>,
}

fn link_of(heap: &Heap, node: &V) -> Option<usize> {
    match heap.as_obj(node).map(|it| heap.r(it, kw::REF)) {
        Some(V::Link(link)) => Some(*link as usize),
        _ => None,
    }
}

pub fn inline_references(heap: &mut Heap, root: V, linked: &Linked, on_inline: &mut dyn FnMut(&mut Heap, Inlined)) -> V {
    let mut at = Inliner {
        heap, links: &linked.links, results: HMap::default(), merged: HMap::default(), paths: HMap::default(),
        aliases: HMap::default(), stand_ins: HMap::default(), visited: IdSet::default(), inlined: HMap::default(),
    };
    for target in linked.links.iter().filter_map(|it| it.target.as_ref()) {
        at.paths.insert(target.node.key(), target.path.clone());
    }
    let reference = link_of(at.heap, &root);
    if let (Some(link), V::Ref(id)) = (reference, &root) {
        if let Some(target) = &linked.links[link].target {
            if at.is_same_type(*id, &target.node) {
                let result = at.resolve(*id, link);
                if let (V::Ref(made), V::Ref(target)) = (&result, &target.node) {
                    if at.merged.contains_key(made) {
                        at.stand_ins.insert(*target, result);
                    }
                }
            }
        }
    }
    let mut result = root.clone();
    if let (Some(link), V::Ref(id)) = (reference, &root) {
        result = at.resolve(*id, link);
        if result == root {
            fail(linked.links[link].error.clone().unwrap_or("Failed to resolve $ref: it leads to nothing but itself".into()).to_string());
        }
        if let V::Bool(_) = result {
            let mut list = at.heap.list_at(*id, kw::ALL_OF).unwrap_or_default();
            at.heap.del(*id, kw::REF);
            list.push(result);
            let list = at.heap.arr(list);
            at.heap.set(*id, kw::ALL_OF, list);
            result = root;
        }
    }
    for reference in &linked.links {
        let Some(target) = &reference.target else { continue };
        let Some(next) = link_of(at.heap, &target.node) else { continue };
        if !leads_to_definition(&target.path) || at.is_broken(next, 0) {
            continue;
        }
        let V::Ref(id) = target.node else { continue };
        let value = at.resolve(id, next);
        let is_merged = matches!(value, V::Ref(id) if at.merged.contains_key(&id));
        let path = if is_merged { st("#") } else { at.paths.get(&value.key()).cloned().unwrap_or(st("#")) };
        if !leads_to_definition(&path) && !at.aliases.contains_key(&value.key()) {
            at.aliases.insert(value.key(), target.path.clone());
        }
    }
    if let V::Ref(id) = result {
        at.visit(id, 0, on_inline);
    }
    result
}

impl Inliner<'_> {
    fn is_broken(&self, link: usize, hops: usize) -> bool {
        let reference = &self.links[link];
        reference.error.is_some()
            || hops > 100
            || link_of(self.heap, &reference.target.as_ref().unwrap().node).is_some_and(|it| self.is_broken(it, hops + 1))
    }
    fn repeats(&self, value: &V, other: &V) -> bool {
        value == other
            || self.heap.as_arr(value).is_some_and(|list| !list.iter().any(|it| matches!(it, V::Ref(_))) && self.heap.equal(value, other))
    }
    fn is_same_type(&self, root: Id, target: &V) -> bool {
        let Some(target) = self.heap.as_obj(target) else { return false };
        let first = |of: &[(Id, K)]| of.iter().map(|it| self.heap.r(it.0, it.1)).find(|it| !matches!(it, V::Undef | V::Null)).cloned();
        let Some(V::Str(name)) = first(&[(target, kw::TITLE), (target, kw::ID), (target, kw::LEGACY_ID)]) else { return false };
        let own = first(&[(root, kw::TITLE), (target, kw::TITLE), (root, kw::ID), (root, kw::LEGACY_ID)]).unwrap_or(V::Str(name.clone()));
        to_safe(&name) == to_safe(&js_string(self.heap, &own))
            && self.heap.o(root).e.iter().all(|(key, value)| {
                !is_type_relevant(*key) || *key == kw::ID || *key == kw::LEGACY_ID || self.repeats(value, self.heap.r(target, *key))
            })
    }

    fn resolve(&mut self, node: Id, link: usize) -> V {
        if let Some(result) = self.results.get(&node) {
            return result.clone();
        }
        let links = self.links;
        let reference = &links[link];
        if let (Some(error), false) = (&reference.error, reference.is_lazy) {
            fail(error.to_string());
        }
        self.results.insert(node, V::Ref(node));
        if let Some(error) = &reference.error {
            self.heap.set(node, kw::REF, V::Str(reference.text.clone()));
            self.heap.mm(node).unresolved = Some(error.clone());
            return V::Ref(node);
        }
        let target = &reference.target.as_ref().unwrap().node;
        let value = match (link_of(self.heap, target), target) {
            (Some(next), V::Ref(id)) => self.resolve(*id, next),
            _ => target.clone(),
        };
        if value == V::Ref(node) || link_of(self.heap, &value).is_some() {
            self.heap.set(node, kw::REF, V::Str(reference.text.clone()));
            return V::Ref(node);
        }
        let siblings: Vec<(K, V)> = self.heap.o(node).e.iter().filter(|it| it.0 != kw::REF).cloned().collect();
        let base = match self.heap.as_obj(&value) {
            Some(base) if !siblings.iter().all(|(key, own)| s(*key).starts_with('\0') || self.repeats(own, self.heap.r(base, *key))) => base,
            _ => {
                self.results.insert(node, value.clone());
                return value;
            }
        };
        let has_id = !matches!(self.heap.r(node, kw::ID), V::Undef | V::Null) || !matches!(self.heap.r(node, kw::LEGACY_ID), V::Undef | V::Null);
        let result: Map = siblings.into_iter().collect();
        let result = self.heap.obj(result);
        for (key, value) in self.heap.entries(base) {
            let own = self.heap.get(result, key);
            let value = if own.is_undef() { value } else { self.combine(own, base, key, false) };
            self.heap.set(result, key, value);
            if self.is_inlined(base, key) {
                self.inlined.entry(result).or_default().insert(key);
            }
        }
        self.heap.copy_name_for_id(if has_id { node } else { base }, result);
        self.results.insert(node, V::Ref(result));
        self.merged.insert(result, (node, base));
        V::Ref(result)
    }
    fn is_inlined(&self, node: Id, key: K) -> bool {
        self.inlined.get(&node).is_some_and(|it| it.contains(&key))
    }

    fn combine(&mut self, own: V, holder: Id, key: K, is_map: bool) -> V {
        if key == kw::DEFAULT && !is_map {
            return own;
        }
        let base = self.heap.get(holder, key);
        let (Some(a), Some(b)) = (self.heap.as_obj(&own), self.heap.as_obj(&base)) else { return own };
        if link_of(self.heap, &own).is_some() || link_of(self.heap, &base).is_some() || self.is_inlined(holder, key) {
            return own;
        }
        let is_map_of_own = !is_map
            && matches!(key, kw::PROPERTIES | kw::PATTERN_PROPERTIES | kw::DEFINITIONS | kw::DEFS | kw::DEPENDENT_SCHEMAS);
        let is_shallow = key == kw::DEFINITIONS || key == kw::DEFS;
        let result = self.heap.obj(Map::default());
        let mut keys = self.heap.keys(b);
        keys.extend(self.heap.keys(a).into_iter().filter(|it| !self.heap.has(b, *it)));
        for key in keys {
            let (mine, theirs) = (self.heap.get(a, key), self.heap.get(b, key));
            let value = match (mine.given(), theirs.given()) {
                (true, true) if !is_shallow => self.combine(mine, b, key, is_map_of_own),
                (true, _) => mine,
                _ => {
                    if self.is_inlined(b, key) {
                        self.inlined.entry(result).or_default().insert(key);
                    }
                    theirs
                }
            };
            self.heap.set(result, key, value);
        }
        crate::resolver::carry_defaults(self.heap, result, &[a, b]);
        V::Ref(result)
    }

    fn path_to(&self, result: &V) -> S {
        let mut at = result.clone();
        loop {
            let merged = if let V::Ref(id) = at { self.merged.get(&id) } else { None };
            let node = merged.map_or(at.clone(), |it| V::Ref(it.0));
            if let Some(path) = self.paths.get(&node.key()) {
                return path.clone();
            }
            at = V::Ref(merged.expect("a path").1);
        }
    }

    fn visit(&mut self, node: Id, depth: usize, on_inline: &mut dyn FnMut(&mut Heap, Inlined)) {
        if !self.visited.insert(node) {
            return;
        }
        if depth > 2000 {
            fail("The schema is nested too deeply");
        }
        for (key, value) in self.heap.entries(node) {
            let V::Ref(id) = value else { continue };
            let link = link_of(self.heap, &value);
            let mut result = link.map_or(value.clone(), |it| self.resolve(id, it));
            if let V::Ref(id) = &result {
                result = self.stand_ins.get(id).cloned().unwrap_or(result);
            }
            if let V::Ref(id) = result {
                self.visit(id, depth + 1, on_inline);
            }
            if result != value {
                match &mut self.heap.n[node as usize].kind {
                    Kind::Obj(map) => map.set(key, result.clone()),
                    Kind::Arr(list) => list[(key & 0x7fff_ffff) as usize] = result.clone(),
                }
                self.inlined.entry(node).or_default().insert(key);
                if let Some(link) = link {
                    let event = Inlined {
                        text: self.links[link].text.clone(),
                        path: self.path_to(&result),
                        alias: self.aliases.get(&result.key()).cloned(),
                        value: result, holder: node, key,
                    };
                    on_inline(self.heap, event);
                }
            }
        }
    }
}

/// `String(value)`
pub fn js_string(heap: &Heap, value: &V) -> String {
    match value {
        V::Str(text) => text.to_string(),
        V::Undef => "undefined".into(),
        V::Ref(id) if heap.is_obj(*id) => "[object Object]".into(),
        V::Ref(id) => heap.list(*id).iter().map(|it| if matches!(it, V::Null) { String::new() } else { js_string(heap, it) }).collect::<Vec<_>>().join(","),
        value => crate::json::stringify(heap, value),
    }
}
