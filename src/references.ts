import {isPlainObject} from 'lodash'
import {JSON_DATA_KEYWORDS, SCHEMA_HOLDING_KEYWORDS} from './keywords'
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
  node: JSONSchema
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
  root: JSONSchema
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
 */
const REF_OVERRIDES_SIBLINGS = /^https?:\/\/json-schema\.org\/draft-0[3-7]\//

/** Rewrites the references of a document, just parsed, that lead to a place in that same document */
export function resolveReferences(root: JSONSchema): void {
  if (!needsResolving(root)) {
    return
  }
  const document = readDocument(root)
  const rewrites: Array<{reference: Reference; pointer: string}> = []
  for (const reference of document.refs) {
    const pointer = targetInDocument(reference)
    if (pointer !== undefined) {
      rewrites.push({reference, pointer})
    }
  }
  for (const {reference, pointer} of rewrites) {
    reference.node.$ref = `#${pointer}`
  }
  // With no other document in play, all the schemas a dynamic reference can lead to are known
  if (document.dynamicRefs.length && document.refs.every(_ => _.node.$ref!.startsWith('#'))) {
    rewrites.push(...resolveDynamicReferences([document]))
  }
  rewrites.forEach(_ => clearPath(root, _.pointer))
}

/** The same for references between documents, and the dynamic ones, once every document has been read */
export function resolveReferencesAcross(documents: Array<{path: string; root: unknown}>): void {
  const schemas = documents.filter((_): _ is {path: string; root: JSONSchema} => isPlainObject(_.root))
  if (!schemas.some(_ => needsResolving(_.root))) {
    return
  }
  const read = schemas.map(_ => readDocument(_.root, _.path))
  const byLocation = new Map(read.map(_ => [locationOf(_.path!), _]))
  for (const {node, resource} of read.flatMap(_ => _.refs)) {
    const [file, fragment] = splitRef(node.$ref!)
    if (!file || !fragment || fragment.startsWith('/')) {
      continue
    }
    const target = byLocation.get(locationOf(file, resource.document.path))
    const pointer = target?.resources.values().next().value?.anchors.get(fragment) ?? target?.anchors.get(fragment)
    if (pointer !== undefined) {
      node.$ref = `${file}#${pointer}`
      clearPath(target!.root, pointer)
    }
  }
  resolveDynamicReferences(read).forEach(_ => clearPath(_.root, _.pointer))
}

/** Whether a document has any of the keywords this module is about: most have none, and are done here */
function needsResolving(root: JSONSchema): boolean {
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
function readDocument(root: JSONSchema, path?: string): Document {
  const document: Document = {
    root,
    path,
    resources: new Map(),
    anchors: new Map(),
    refs: [],
    dynamicRefs: [],
  }
  const seen = new Set<unknown>()
  const legacy =
    typeof root.$schema === 'string'
      ? REF_OVERRIDES_SIBLINGS.test(root.$schema)
      : root.definitions !== undefined && root.$defs === undefined

  function addResource(node: JSONSchema, pointer: string, uri: string): Resource {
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
    const id = idOf(schema)
    if (id !== undefined && !(legacy && typeof schema.$ref === 'string')) {
      const [file, fragment] = splitRef(id)
      if (known && file) {
        const uri = resolveUri(file, outer?.uri ?? NO_BASE)
        resource = uri === undefined ? outer : addResource(schema, pointer, uri)
      }
      if (fragment && !fragment.startsWith('/')) {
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

  visitSchema(root, '', undefined, true)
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
  const found = placeIn(target, fragment)
  // An anchor of some other resource is better than none
  return found ?? (file || !isAnchorFragment(node.$ref!) ? undefined : document.anchors.get(fragment))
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
 */
function resolveDynamicReferences(
  documents: Document[],
): Array<{root: JSONSchema; pointer: string; reference: Reference}> {
  const resources = documents.flatMap(_ => [..._.resources.values()])
  const [outermost] = resources
  const resolved: Array<{root: JSONSchema; pointer: string; reference: Reference}> = []

  function choose(has: (resource: Resource) => string | undefined): [Resource, string] | undefined {
    const candidates = has(outermost) === undefined ? resources.filter(_ => has(_) !== undefined) : [outermost]
    return candidates.length === 1 ? [candidates[0], has(candidates[0])!] : undefined
  }

  function find({node, resource}: Reference): [Resource, string] | undefined {
    if (typeof node.$dynamicRef !== 'string') {
      const recursive = (_: Resource) => (_.node.$recursiveAnchor === true ? _.pointer : undefined)
      return recursive(resource) === undefined ? [resource, resource.pointer] : choose(recursive)
    }
    const [file, fragment] = splitRef(node.$dynamicRef)
    const target = file
      ? (resourceNamed(file, resource) ?? documentAt(file, resource.document.path)?.resources.values().next().value)
      : resource
    if (!target) {
      return undefined
    }
    if (target.dynamicAnchors.has(fragment)) {
      return choose(_ => _.dynamicAnchors.get(fragment))
    }
    const pointer = placeIn(target, fragment)
    return pointer === undefined ? undefined : [target, pointer]
  }

  function documentAt(file: string, from: string | undefined): Document | undefined {
    const location = locationOf(file, from)
    return documents.find(_ => _.path !== undefined && locationOf(_.path) === location)
  }

  for (const reference of documents.flatMap(_ => _.dynamicRefs)) {
    const found = find(reference)
    if (!found) {
      continue
    }
    const [{document}, pointer] = found
    const {node, resource} = reference
    const $ref = `${document === resource.document ? '' : document.path}#${pointer}`
    delete node.$dynamicRef
    delete node.$recursiveRef
    // (the prenormalizer, still to come when there is one document, knows what to do with a `$ref`'s siblings)
    if (node.$ref !== undefined || (documents.length > 1 && Object.keys(node).length)) {
      node.allOf = [...(Array.isArray(node.allOf) ? node.allOf : []), {$ref}]
    } else {
      node.$ref = $ref
    }
    resolved.push({root: document.root, pointer, reference})
  }
  return resolved
}

/**
 * The ref-parser follows a `$ref` it passes on the way along a pointer, and so misses what sits beside
 * it (`{$ref: "list", $defs: {item: …}}`). Moves any such `$ref` into an `allOf`, which means the same.
 */
function clearPath(root: JSONSchema, pointer: string): void {
  const keys = pointer.split('/').slice(1)
  for (let depth = 0; depth < keys.length; depth++) {
    const node = depth ? inDocumentPointerValue(root, `#/${keys.slice(0, depth).join('/')}`) : root
    if (!isPlainObject(node) || typeof (node as JSONSchema).$ref !== 'string') {
      continue
    }
    const schema = node as JSONSchema
    if (depth === 0 && schema.$ref!.startsWith('#')) {
      continue // the prenormalizer merges what this leads to into the root
    }
    const members = Array.isArray(schema.allOf) ? schema.allOf : []
    markMoved(schema, {keys: [], to: members.length, ref: members.length, ownMembers: members.length || undefined})
    schema.allOf = [...members, {$ref: schema.$ref}]
    delete schema.$ref
  }
}

function idOf(schema: JSONSchema): string | undefined {
  return typeof schema.$id === 'string' ? schema.$id : typeof schema.id === 'string' ? schema.id : undefined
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
