import {isEmpty, isPlainObject} from 'lodash'
import {EXTENDING_KEYWORDS, JSON_DATA_KEYWORDS, SCHEMA_HOLDING_KEYWORDS, TYPE_RELEVANT_KEYWORDS} from './keywords'
import {inDocumentPointerValue, locationOf, markMoved, splitRef} from './pointer'
import {JSONSchema} from './types/JSONSchema'

/*
 * The ref-parser resolves a `$ref` that is a JSON Pointer or names a file or URL. JSON Schema has more
 * ways to say where a schema is, all of them relative to the `$id`s around the reference:
 *
 * - `$id` in a subschema makes it a resource of its own (`{$ref: "item.json"}` finds the subschema
 *   with `$id: "item.json"`, and `#/...` below it starts there rather than at the document);
 * - `$anchor` (`$id: "#name"` up to draft 7) names a place in a resource, for `{$ref: "#name"}`;
 * - `$dynamicRef` and `$recursiveRef` lead to wherever the schemas being evaluated say.
 *
 * What each is to do, in the specification:
 *
 * - `$id`: https://json-schema.org/draft/2020-12/json-schema-core#id-keyword
 *   (draft 4 `id`: https://json-schema.org/draft-04/json-schema-core#rfc.section.7.2)
 * - `$anchor`: https://json-schema.org/draft/2020-12/json-schema-core#anchor
 *   (draft 7 `$id: "#name"`: https://json-schema.org/draft-07/json-schema-core#rfc.section.8.2.3)
 * - `$ref`: https://json-schema.org/draft/2020-12/json-schema-core#ref
 * - `$dynamicRef`: https://json-schema.org/draft/2020-12/json-schema-core#dynamic-ref
 * - `$recursiveRef`: https://json-schema.org/draft/2019-09/json-schema-core#recursive-ref
 * - a pointer that starts in one resource and ends in another:
 *   https://json-schema.org/draft/2020-12/json-schema-core#embedded
 *
 * This module rewrites each of those to the JSON Pointer the ref-parser understands. It leaves alone
 * every reference that is one already, and any it finds no schema for: a relative `$ref` that names no
 * `$id` in its document is a file, looked up from the file it is written in (not from the `$id` around
 * it, which would send a schema on disk to the network for its neighbours), and a `#/...` that leads
 * nowhere in its own resource is tried from the root of the document, as schemas that use `$id` as a
 * plain name expect.
 */

/** A document, or a schema in it that has an `$id`: what a `#` in a reference is relative to */
interface Resource {
  document: Document
  node: JSONSchema | unknown[]
  /** Where `node` is in its document (`''` for the root) */
  pointer: string
  uri: string
  /** `$anchor`s and `$dynamicAnchor`s by name: where they are in the document */
  anchors: Map<string, string>
  dynamicAnchors: Map<string, string>
}

interface Reference {
  node: JSONSchema
  resource: Resource
}

interface Document {
  /** A schema; or a list of them, in a file of its own */
  root: JSONSchema | unknown[]
  /** The path or URL the ref-parser knows it by; undefined while there is only the one document */
  path: string | undefined
  resources: Map<string, Resource>
  /** Every anchor in the document, whichever resource it belongs to, first one first */
  anchors: Map<string, string>
  refs: Reference[]
  dynamicRefs: Reference[]
}

/** The base of a document that has no absolute `$id`, so that the relative ones in it resolve to something */
const NO_BASE = 'json-schema-document:///'

/** What the keywords that hold schemas hold: those of keywords.ts, and those only newer drafts have */
const HOLDS = new Map<string, string>([
  ...SCHEMA_HOLDING_KEYWORDS,
  ['contains', 'schema'],
  ['contentSchema', 'schema'],
  ['dependentSchemas', 'schemaMap'],
  ['propertyNames', 'schema'],
  ['unevaluatedItems', 'schema'],
])

/**
 * Up to draft 7 nothing beside a `$ref` counts, an `$id` included. A document that doesn't say which
 * draft it is written for is taken for one of those if it uses `definitions` and no `$defs`
 * (https://json-schema.org/draft-07/json-schema-core#rfc.section.8.3)
 */
const REF_OVERRIDES_SIBLINGS = /^https?:\/\/json-schema\.org\/draft-0[3-7]\//

/** The drafts that spell `$id` without the `$`. In later ones an `id` is no keyword */
const LEGACY_ID = /^https?:\/\/json-schema\.org\/draft-0[34]\//

/**
 * Rewrites the references of a document, just parsed, that lead to a place in that same document
 * @param compiled whether it is the document being compiled, rather than one loaded for it
 */
export function resolveReferences(root: JSONSchema | unknown[], compiled: boolean): void {
  if (!needsResolving(root)) {
    return
  }
  const document = readDocument(root)
  const rewrites: Array<[JSONSchema, string]> = []
  for (const reference of document.refs) {
    const pointer = targetInDocument(reference)
    if (pointer !== undefined) {
      rewrites.push([reference.node, pointer])
    }
  }
  for (const [node, pointer] of rewrites) {
    node.$ref = `#${pointer}`
  }
  const alone = compiled && document.refs.every(_ => _.node.$ref!.startsWith('#'))
  const pointers = new Set([
    ...rewrites.map(([, pointer]) => pointer),
    // With no other document in play, all the schemas a dynamic reference can lead to are known;
    // else any anchor may turn out to be what one leads to, or a `$ref` in another document
    ...(alone ? resolveDynamicReferences([document]) : document.anchors.values()),
  ])
  pointers.forEach(_ => clearPath(root, _))
}

/** The same for references between documents, and the dynamic ones, once every document has been read */
export function resolveReferencesAcross(loaded: Array<{path: string; root: unknown}>): void {
  const schemas = loaded.filter(
    (_): _ is {path: string; root: JSONSchema | unknown[]} => isPlainObject(_.root) || Array.isArray(_.root),
  )
  if (!schemas.some(_ => needsResolving(_.root))) {
    return
  }
  const documents = schemas.map(_ => readDocument(_.root, _.path))
  const byLocation = new Map(documents.map(_ => [locationOf(_.path!), _]))
  for (const {node, resource} of documents.flatMap(_ => _.refs)) {
    const [file, fragment] = splitRef(node.$ref!)
    if (!fragment || fragment.startsWith('/')) {
      continue
    }
    if (file) {
      const target = byLocation.get(locationOf(file, resource.document.path))
      const pointer = target && (rootOf(target).anchors.get(fragment) ?? target.anchors.get(fragment))
      if (pointer !== undefined) {
        node.$ref = `${file}#${pointer}`
      }
    } else {
      // Not in its own document, or it would have been rewritten: in one that is a part of it, perhaps
      const targets = documents.filter(_ => _.anchors.has(fragment))
      if (targets.length === 1) {
        node.$ref = `${targets[0].path}#${targets[0].anchors.get(fragment)}`
      }
    }
  }
  resolveDynamicReferences(documents)
}

/** Whether a document has any of the keywords this module is about: most have none, and are done here */
function needsResolving(root: unknown): boolean {
  const seen = new Set<unknown>()
  function look(node: unknown): boolean {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return false
    }
    seen.add(node)
    if (Array.isArray(node)) {
      return node.some(look)
    }
    for (const key of Object.keys(node)) {
      const value = (node as Record<string, unknown>)[key]
      if (typeof value === 'string') {
        if (
          key === '$anchor' ||
          key === '$dynamicAnchor' ||
          key === '$dynamicRef' ||
          key === '$recursiveRef' ||
          key === '$id' ||
          key === 'id' ||
          (key === '$ref' && isAnchorFragment(value))
        ) {
          return true
        }
      } else if (look(value)) {
        return true
      }
    }
    return false
  }
  return look(root)
}

/** Finds the resources, anchors and references of a document */
function readDocument(root: JSONSchema | unknown[], path?: string): Document {
  const document: Document = {
    root,
    path,
    resources: new Map(),
    anchors: new Map(),
    refs: [],
    dynamicRefs: [],
  }
  const seen = new Set<unknown>()
  const {$schema, definitions, $defs}: JSONSchema = Array.isArray(root) ? {} : root
  const legacy =
    typeof $schema === 'string'
      ? REF_OVERRIDES_SIBLINGS.test($schema)
      : definitions !== undefined && $defs === undefined
  const hasLegacyId = typeof $schema !== 'string' || LEGACY_ID.test($schema)

  function addResource(node: JSONSchema | unknown[], pointer: string, uri: string): Resource {
    const resource: Resource = {document, node, pointer, uri, anchors: new Map(), dynamicAnchors: new Map()}
    if (!document.resources.has(uri)) {
      document.resources.set(uri, resource)
    }
    return resource
  }

  function addAnchor(resource: Resource | undefined, name: string, pointer: string): void {
    for (const anchors of [resource?.anchors, document.anchors]) {
      if (anchors && !anchors.has(name)) {
        anchors.set(name, pointer)
      }
    }
  }

  /**
   * `known`: whether `node` is where a schema is expected, rather than under a key that means nothing
   * to JSON Schema. An `$id` or `$anchor` only counts in the former; a `$ref` is followed in both.
   */
  function visitSchema(node: unknown, pointer: string, outer: Resource | undefined, known: boolean): void {
    if (Array.isArray(node)) {
      node.forEach((_, i) => visitSchema(_, `${pointer}/${i}`, outer, known))
      return
    }
    if (!isPlainObject(node) || seen.has(node)) {
      return
    }
    seen.add(node)
    const schema = node as JSONSchema
    let resource = outer
    const id = schema.$id ?? (hasLegacyId ? schema.id : undefined)
    if (typeof id === 'string') {
      const [file, fragment] = splitRef(id)
      if (known && file && !(legacy && typeof schema.$ref === 'string')) {
        const uri = resolveUri(file, outer?.uri ?? NO_BASE)
        resource = uri === undefined ? outer : addResource(schema, pointer, uri)
      }
      if (fragment && !fragment.startsWith('/')) {
        // (one beside a `$ref` doesn't count either, by the letter, but can't mean anything else)
        addAnchor(known ? resource : undefined, fragment, pointer)
      }
    }
    // The root is a resource whatever it says of itself
    resource ??= addResource(schema, pointer, NO_BASE)
    if (typeof schema.$anchor === 'string') {
      addAnchor(known ? resource : undefined, schema.$anchor, pointer)
    }
    if (typeof schema.$dynamicAnchor === 'string') {
      addAnchor(known ? resource : undefined, schema.$dynamicAnchor, pointer)
      if (known && !resource.dynamicAnchors.has(schema.$dynamicAnchor)) {
        resource.dynamicAnchors.set(schema.$dynamicAnchor, pointer)
      }
    }
    if (typeof schema.$ref === 'string') {
      document.refs.push({node: schema, resource})
    }
    if (known && (typeof schema.$dynamicRef === 'string' || typeof schema.$recursiveRef === 'string')) {
      document.dynamicRefs.push({node: schema, resource})
    }

    for (const key of Object.keys(schema)) {
      const value: unknown = schema[key]
      if (!value || typeof value !== 'object' || JSON_DATA_KEYWORDS.has(key)) {
        continue
      }
      const below = `${pointer}/${encodeKey(key)}`
      const holds = known ? HOLDS.get(key) : undefined
      if (holds === 'schemaMap') {
        visitMap(value, below, resource)
      } else if (known && !pointer && key === 'components' && isPlainObject((value as JSONSchema).schemas)) {
        // OpenAPI keeps its definitions here
        visitMap((value as JSONSchema).schemas, `${below}/schemas`, resource)
        visitSchema(value, below, resource, false)
      } else {
        visitSchema(value, below, resource, holds !== undefined)
      }
    }
  }

  /** The names in a map of schemas are the user's own, even where one is spelled like a keyword */
  function visitMap(map: object, pointer: string, resource: Resource): void {
    if (Array.isArray(map) || seen.has(map)) {
      return
    }
    seen.add(map)
    if (typeof (map as JSONSchema).$ref === 'string') {
      document.refs.push({node: map as JSONSchema, resource}) // in place of the whole map
    }
    for (const key of Object.keys(map)) {
      visitSchema((map as Record<string, unknown>)[key], `${pointer}/${encodeKey(key)}`, resource, true)
    }
  }

  visitSchema(root, '', Array.isArray(root) ? addResource(root, '', NO_BASE) : undefined, true)
  return document
}

/** Where a `$ref` leads within its document, if it has to be rewritten to be followed */
function targetInDocument({node, resource}: Reference): string | undefined {
  const {document} = resource
  const [file, fragment] = splitRef(node.$ref!)
  const target = file ? resourceNamed(file, resource) : resource
  if (!target || (!file && !target.pointer && (!fragment || fragment.startsWith('/')))) {
    return undefined // another file's; or a plain pointer from the root, which needs no rewriting
  }
  if (file && !fragment && target.node === node) {
    return undefined // `{$id: 'address.json', $ref: 'address.json'}`: the file of that name, not itself
  }
  const found = placeIn(target, fragment)
  // An anchor of some other resource is better than none
  return found ?? (file || !isAnchorFragment(node.$ref!) ? undefined : document.anchors.get(fragment))
}

/** The document as a resource, which is always its first */
function rootOf(document: Document): Resource {
  return document.resources.values().next().value!
}

/** The resource a reference's URI names, if it is one of its own document's */
function resourceNamed(file: string, {document, uri}: Resource): Resource | undefined {
  const resolved = resolveUri(file, uri)
  return resolved === undefined ? undefined : document.resources.get(resolved)
}

/** The pointer, from the root of the document, to what a fragment names in a resource */
function placeIn({node, pointer, anchors}: Resource, fragment: string): string | undefined {
  if (!fragment) {
    return pointer
  }
  if (!fragment.startsWith('/')) {
    return anchors.get(fragment)
  }
  return inDocumentPointerValue(node, `#${fragment}`) === undefined ? undefined : pointer + fragment
}

/**
 * Turns dynamic references into `$ref`s. One leads to the outermost of the schemas being evaluated
 * that has the anchor it names, so it can mean something else each time it is reached; a type cannot.
 * The document being compiled is always the outermost schema, so where that one has the anchor, or only
 * one schema does, there is a single answer. Where there may be several the reference is left as it is,
 * and typed `unknown`, which is right for all of them.
 * @returns the pointers they lead to
 */
function resolveDynamicReferences(documents: Document[]): string[] {
  const resources = documents.flatMap(_ => [..._.resources.values()])
  const [outermost] = resources
  const resolved: string[] = []

  function choose(has: (resource: Resource) => string | undefined): [Resource, string] | undefined {
    const candidates = has(outermost) === undefined ? resources.filter(_ => has(_) !== undefined) : [outermost]
    return candidates.length === 1 ? [candidates[0], has(candidates[0])!] : undefined
  }

  function find({node, resource}: Reference): [Resource, string] | undefined {
    if (typeof node.$dynamicRef !== 'string') {
      const recursive = (_: Resource) => ((_.node as JSONSchema).$recursiveAnchor === true ? _.pointer : undefined)
      return recursive(resource) === undefined ? [resource, resource.pointer] : choose(recursive)
    }
    const [file, fragment] = splitRef(node.$dynamicRef)
    const target = file ? (resourceNamed(file, resource) ?? documentAt(file, resource.document.path)) : resource
    if (!target) {
      return undefined
    }
    if (target.dynamicAnchors.has(fragment)) {
      return choose(_ => _.dynamicAnchors.get(fragment))
    }
    const pointer = placeIn(target, fragment)
    return pointer === undefined ? undefined : [target, pointer]
  }

  function documentAt(file: string, from: string | undefined): Resource | undefined {
    const location = locationOf(file, from)
    const document = documents.find(_ => _.path !== undefined && locationOf(_.path) === location)
    return document && rootOf(document)
  }

  for (const reference of documents.flatMap(_ => _.dynamicRefs)) {
    const found = find(reference)
    if (!found) {
      continue
    }
    const [{document}, pointer] = found
    const {node, resource} = reference
    if (inDocumentPointerValue({root: document.root}, `#/root${pointer}`) === node) {
      continue // to itself, which says nothing
    }
    const $ref = `${document === resource.document ? '' : document.path}#${pointer}`
    delete node.$dynamicRef
    delete node.$recursiveRef
    // (the prenormalizer, still to come when there is one document, knows what to do with a `$ref`'s siblings)
    if (node.$ref !== undefined || (documents.length > 1 && Object.keys(node).length)) {
      addMember(node, {$ref})
    } else {
      node.$ref = $ref
    }
    resolved.push(pointer)
  }
  return resolved
}

/**
 * On its way along a pointer the ref-parser merges a `$ref` it passes with what sits beside it, so in
 * `{$ref: "list", type: "array", $defs: {item: …}}` it finds an `item` that is this one and the list's
 * own in one; and at the root it doesn't look beside a `$ref` to another file at all. Moves such a
 * `$ref`, along with the siblings that adjust its target, into an `allOf`, which means the same. The
 * prenormalizer does that for a `$ref` with any other siblings.
 */
function clearPath(root: JSONSchema | unknown[], pointer: string): void {
  const keys = pointer.split('/').slice(1)
  let node: unknown = root
  for (const [depth, key] of keys.entries()) {
    if (isPlainObject(node) && hidesKey(root, node as JSONSchema, keys.slice(depth, depth + 2), depth === 0)) {
      const schema = node as JSONSchema
      const member: JSONSchema = {}
      for (const sibling of Object.keys(schema)) {
        if (sibling === '$ref' || (TYPE_RELEVANT_KEYWORDS.has(sibling) && !/^\$?id$/.test(sibling))) {
          member[sibling] = schema[sibling]
          delete schema[sibling]
        }
      }
      addMember(schema, member)
    }
    node = inDocumentPointerValue(node, `#/${key}`)
    if (node === undefined) {
      return // (it was moved, and so there is nothing left on the way that hides it)
    }
  }
}

/** Whether what `schema` has under `keys` is out of the ref-parser's reach because of the `$ref` beside it */
function hidesKey(root: JSONSchema | unknown[], schema: JSONSchema, keys: string[], isRoot: boolean): boolean {
  const {$ref} = schema
  if (
    typeof $ref !== 'string' ||
    Object.keys(schema).some(_ => _ === 'tsType' || (EXTENDING_KEYWORDS.has(_) && !isEmpty(schema[_])))
  ) {
    return false
  }
  if (isRoot) {
    return !$ref.startsWith('#') // (the prenormalizer merges what one within the document leads to into the root)
  }
  if (!Object.keys(schema).some(_ => TYPE_RELEVANT_KEYWORDS.has(_))) {
    return false
  }
  const target = $ref.startsWith('#/') ? inDocumentPointerValue(root, $ref) : undefined
  return !isPlainObject(target) || inDocumentPointerValue(target, `#/${keys.join('/')}`) !== undefined
}

/** Adds to what a schema says, which has no `$ref`, without a change to what pointers through its `allOf` lead to */
function addMember(schema: JSONSchema, member: JSONSchema): void {
  const {allOf} = schema
  if (Array.isArray(allOf)) {
    const ownMembers = allOf.length
    markMoved(schema, {keys: [], to: ownMembers, ref: ownMembers, ownMembers})
    schema.allOf = [...allOf, member]
  } else if (allOf !== undefined) {
    // A `$ref` to a list of schemas
    markMoved(schema, {keys: ['allOf'], to: 0, ref: 1})
    schema.allOf = [{allOf}, member]
  } else {
    markMoved(schema, {keys: [], to: 0})
    schema.allOf = [member]
  }
}

/** `#name`, as opposed to `#` or `#/a/pointer` */
function isAnchorFragment($ref: string): boolean {
  return $ref.startsWith('#') && $ref !== '#' && !$ref.startsWith('#/')
}

function resolveUri(uri: string, base: string): string | undefined {
  try {
    return new URL(uri, base).href
  } catch {
    return undefined
  }
}

/** A key as a segment of a JSON Pointer in a URI fragment */
function encodeKey(key: string): string {
  return key
    .replace(/~/g, '~0')
    .replace(/\//g, '~1')
    .replace(/[^\x21-\x7e]+|[%"#<>\\`?]/g, encodeURIComponent)
}
