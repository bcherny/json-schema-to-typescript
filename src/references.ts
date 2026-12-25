import {escapeRegExp, isEmpty, isPlainObject} from 'lodash'
import {
  EXTENDING_KEYWORDS,
  isRequiredFlag,
  JSON_DATA_KEYWORDS,
  SCHEMA_HOLDING_KEYWORDS,
  TYPE_RELEVANT_KEYWORDS,
} from './keywords'
import {currentPointer, followMoves, inDocumentPointerValue, locationOf, markMoved, splitRef} from './pointer'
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
  /** The document itself first, then those in it that have an `$id` */
  resources: Resource[]
  /** The same by URI; the first, where several have the same one */
  byUri: Map<string, Resource>
  /** Every anchor in the document, whichever resource it belongs to, first one first */
  anchors: Map<string, string>
  refs: Reference[]
  dynamicRefs: Reference[]
}

/** The keywords that lead to another schema */
const REFERENCES = ['$ref', '$dynamicRef', '$recursiveRef']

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

/** A reference that is to lead to `pointer` in `target` */
interface Rewrite {
  node: JSONSchema
  target: Document
  pointer: string
}

/**
 * Rewrites the references of a document, just parsed, that lead to a place in that same document
 * @param outermost whether evaluation always starts at this one, which settles its dynamic references if
 * it is the only one: not so for a document that another one loads, or may
 */
export function resolveReferences(root: JSONSchema | unknown[], outermost: boolean): void {
  if (!needsResolving(root)) {
    return
  }
  const document = readDocument(root)
  document.dynamicRefs = document.dynamicRefs.filter(({node, resource}) => {
    const {$dynamicRef} = node
    if (typeof $dynamicRef !== 'string' || isAnchorName(splitRef($dynamicRef)[1])) {
      return true
    }
    // Not dynamic without a name: https://json-schema.org/draft/2020-12/json-schema-core#dynamic-ref
    delete node.$dynamicRef
    document.refs.push({node: refer(node, $dynamicRef), resource})
    return false
  })
  const rewrites: Rewrite[] = []
  for (const reference of document.refs) {
    const pointer = targetInDocument(reference)
    if (pointer !== undefined) {
      rewrites.push({node: reference.node, target: document, pointer})
    }
  }
  rewrites.forEach(_ => (_.node.$ref = `#${_.pointer}`))
  if (outermost && document.refs.every(_ => _.node.$ref!.startsWith('#'))) {
    rewrites.push(...resolveDynamicReferences([document], () => false))
  }
  rewrites.forEach(_ => clearPath(root, _.pointer))
}

/**
 * The same for references between documents, and the dynamic ones, once every document has been read
 * @param set the files that are compiled together with the first document, if any
 */
export function resolveReferencesAcross(
  loaded: Array<{path: string; root: unknown}>,
  set?: {file: string; files: ReadonlyMap<string, string>},
): void {
  const schemas = loaded.filter(
    (_): _ is {path: string; root: JSONSchema | unknown[]} => isPlainObject(_.root) || Array.isArray(_.root),
  )
  if (!schemas.some(_ => needsResolving(_.root))) {
    return
  }
  const documents = schemas.map(_ => readDocument(_.root, _.path))
  const byLocation = new Map(documents.map(_ => [locationOf(_.path!), _]))
  const rewrites: Rewrite[] = []
  for (const {node, resource} of documents.flatMap(_ => _.refs)) {
    const [file, fragment] = splitRef(node.$ref!)
    if (!isAnchorName(fragment)) {
      continue
    }
    // `#name` is not in its own document, or it would have been rewritten: in one that is a part of it, perhaps
    const target = file
      ? byLocation.get(locationOf(file, resource.document.path))
      : documents.find(_ => _.anchors.has(fragment))
    const pointer = target && (target.resources[0].anchors.get(fragment) ?? target.anchors.get(fragment))
    if (pointer !== undefined) {
      node.$ref = refTo(target!, pointer, resource.document)
      rewrites.push({node, target: target!, pointer})
    }
  }
  // The types that the files of a set share are declared once, for all the files that could override an anchor
  const others = [...(set?.files ?? [])].filter(([file]) => file !== set!.file).map(([, contents]) => contents)
  rewrites.push(...resolveDynamicReferences(documents, anchor => others.some(_ => anchor.test(_))))
  if (rewrites.map(_ => clearPath(_.target.root, _.pointer)).includes(true)) {
    followMoves(loaded, true)
  }
}

/** The `$ref` to a place in `document`, from one in `from` */
function refTo(document: Document, pointer: string, from: Document): string {
  // (without an empty fragment, which would be taken for the name of what it leads to)
  return document === from ? `#${pointer}` : `${document.path}${pointer && `#${pointer}`}`
}

/** Makes a schema refer to one more, with what it says already, and returns the schema that holds the `$ref` */
function refer(node: JSONSchema, $ref: string): JSONSchema {
  if (Object.keys(node).some(_ => _ === '$ref' || _ === 'allOf')) {
    const member: JSONSchema = {$ref}
    addMember(node, member)
    return member
  }
  node.$ref = $ref
  return node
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
          (key === '$ref' && isAnchorName(splitRef(value)[1]))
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
    resources: [],
    byUri: new Map(),
    anchors: new Map(),
    refs: [],
    dynamicRefs: [],
  }
  const seen = new Map<object, {uri: string | undefined; known: boolean}>()
  const {$schema, definitions, $defs}: JSONSchema = Array.isArray(root) ? {} : root
  const legacy =
    typeof $schema === 'string'
      ? REF_OVERRIDES_SIBLINGS.test($schema)
      : definitions !== undefined && $defs === undefined
  const hasLegacyId = typeof $schema !== 'string' || LEGACY_ID.test($schema)

  function addResource(node: JSONSchema | unknown[], pointer: string, uri: string): Resource {
    const resource: Resource = {document, node, pointer, uri, anchors: new Map(), dynamicAnchors: new Map()}
    document.resources.push(resource)
    if (!document.byUri.has(uri)) {
      document.byUri.set(uri, resource)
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
   * The document need not be a tree: a YAML alias, or an object a caller passed twice, is in several
   * places. It is read once, but counts as a schema if it is one anywhere; and where the same reference
   * is relative to different resources, each gets its own.
   * @returns what to read, if anything
   */
  function enter<T extends object>(
    node: T,
    uri: string | undefined,
    known: boolean,
    replace?: (copy: T) => void,
  ): T | undefined {
    const before = seen.get(node)
    if (!before) {
      seen.set(node, {uri, known})
      return node
    }
    if (replace && before.uri !== uri && REFERENCES.some(_ => typeof (node as JSONSchema)[_] === 'string')) {
      const copy = {...node}
      replace(copy)
      seen.set(copy, {uri, known})
      return copy
    }
    if (known && !before.known) {
      before.known = true
      return node
    }
    return undefined
  }

  /**
   * `known`: whether `node` is where a schema is expected, rather than under a key that means nothing
   * to JSON Schema. An `$id` or `$anchor` only counts in the former; a `$ref` is followed in both.
   */
  function visitSchema(
    node: unknown,
    pointer: string,
    outer: Resource | undefined,
    known: boolean,
    replace?: (copy: object) => void,
  ): void {
    if (Array.isArray(node)) {
      if (enter(node, outer?.uri, known, replace)) {
        node.forEach((_, i) => visitSchema(_, `${pointer}/${i}`, outer, known, copy => (node[i] = copy)))
      }
      return
    }
    const schema = isPlainObject(node) && enter(node as JSONSchema, outer?.uri, known, replace)
    if (!schema) {
      return
    }
    let resource = outer
    const id = schema.$id ?? (hasLegacyId ? schema.id : undefined)
    if (typeof id === 'string') {
      const [file, fragment] = splitRef(id)
      if (known && file && !(legacy && typeof schema.$ref === 'string')) {
        const uri = resolveUri(file, outer?.uri ?? NO_BASE)
        // (`other.json#name` in a resource that is `other.json` already only names a place in it)
        const existing = uri !== undefined && isAnchorName(fragment) && document.byUri.get(uri)
        resource = uri === undefined ? outer : existing || addResource(schema, pointer, uri)
      }
      if (isAnchorName(fragment)) {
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
      const replace = (copy: object) => (schema[key] = copy)
      const holds = known ? HOLDS.get(key) : undefined
      if (holds === 'schemaMap') {
        visitMap(value, below, resource, replace)
      } else if (known && !pointer && key === 'components' && isPlainObject((value as JSONSchema).schemas)) {
        // OpenAPI keeps its definitions here
        visitMap((value as JSONSchema).schemas, `${below}/schemas`, resource)
        visitSchema(value, below, resource, false, replace)
      } else {
        visitSchema(value, below, resource, holds !== undefined, replace)
      }
    }
  }

  /** The names in a map of schemas are the user's own, even where one is spelled like a keyword */
  function visitMap(value: object, pointer: string, resource: Resource, replace?: (copy: object) => void): void {
    const map = !Array.isArray(value) && enter(value as Record<string, unknown>, resource.uri, true, replace)
    if (!map) {
      return
    }
    if (typeof (map as JSONSchema).$ref === 'string') {
      document.refs.push({node: map as JSONSchema, resource}) // in place of the whole map
    }
    for (const key of Object.keys(map)) {
      visitSchema(map[key], `${pointer}/${encodeKey(key)}`, resource, true, copy => (map[key] = copy))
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
  return found ?? (file ? undefined : document.anchors.get(fragment))
}

/** The resource a reference's URI names, if it is one of its own document's */
function resourceNamed(file: string, {document, uri}: Resource): Resource | undefined {
  const resolved = resolveUri(file, uri)
  return resolved === undefined ? undefined : document.byUri.get(resolved)
}

/** The pointer, from the root of the document, to what a fragment names in a resource */
function placeIn(resource: Resource, fragment: string): string | undefined {
  if (isAnchorName(fragment)) {
    return resource.anchors.get(fragment)
  }
  return leadsSomewhere(resource, fragment) ? resource.pointer + fragment : undefined
}

/** Whether there is something at a pointer into a resource, through any `$ref` on the way there */
function leadsSomewhere(resource: Resource, pointer: string, followed = new Set<unknown>()): boolean {
  let node: unknown = resource.node
  const segments = pointer.split('/').slice(1)
  for (const [i, segment] of segments.entries()) {
    const next = inDocumentPointerValue(node, `#/${segment}`)
    if (next === undefined) {
      const {$ref} = (node ?? {}) as JSONSchema
      if (typeof $ref !== 'string' || followed.has(node)) {
        return false
      }
      followed.add(node)
      const [file, fragment] = splitRef($ref)
      const target = file ? resourceNamed(file, resource) : resource
      if (!target) {
        return true // in another file: there may be
      }
      const {document} = target
      const start = isAnchorName(fragment) ? placeIn(target, fragment) : target.pointer + fragment
      const rest = segments.slice(i).map(_ => `/${_}`)
      return start !== undefined && leadsSomewhere(document.resources[0], start + rest.join(''), followed)
    }
    node = next
  }
  return true
}

/**
 * Turns dynamic references into `$ref`s. One leads to the outermost of the schemas being evaluated
 * that has the anchor it names, so it can mean something else each time it is reached; a type cannot.
 * The document being compiled is always the outermost schema, so where that one has the anchor, or only
 * one schema does, there is a single answer. Where there may be several the reference is left as it is,
 * and typed `unknown`, which is right for all of them.
 * @param overridden whether a schema that is not in `documents` may have the anchor, as a pattern for its text
 */
function resolveDynamicReferences(documents: Document[], overridden: (anchor: RegExp) => boolean): Rewrite[] {
  const resources = documents.flatMap(_ => _.resources)
  const [outermost] = resources

  function choose(
    has: (resource: Resource) => string | undefined,
    keyword: string,
    value: string,
  ): [Resource, string] | undefined {
    if (overridden(new RegExp(`${escapeRegExp(keyword)}["']?\\s*:\\s*["']?${escapeRegExp(value)}\\b`))) {
      return undefined
    }
    const candidates = has(outermost) === undefined ? resources.filter(_ => has(_) !== undefined) : [outermost]
    return candidates.length === 1 ? [candidates[0], has(candidates[0])!] : undefined
  }

  function find({node, resource}: Reference): [Resource, string] | undefined {
    if (typeof node.$dynamicRef !== 'string') {
      const recursive = (_: Resource) => ((_.node as JSONSchema).$recursiveAnchor === true ? _.pointer : undefined)
      return recursive(resource) === undefined
        ? [resource, resource.pointer]
        : choose(recursive, '$recursiveAnchor', 'true')
    }
    const [file, fragment] = splitRef(node.$dynamicRef)
    const target = file ? (resourceNamed(file, resource) ?? documentAt(file, resource.document.path)) : resource
    if (!target) {
      return undefined
    }
    if (target.dynamicAnchors.has(fragment)) {
      return choose(_ => _.dynamicAnchors.get(fragment), '$dynamicAnchor', fragment)
    }
    const pointer = placeIn(target, fragment)
    return pointer === undefined ? undefined : [target, pointer]
  }

  function documentAt(file: string, from: string | undefined): Resource | undefined {
    const location = locationOf(file, from)
    const document = documents.find(_ => _.path !== undefined && locationOf(_.path) === location)
    return document?.resources[0]
  }

  const found = new Map<JSONSchema, Rewrite & {from: Document}>()
  for (const reference of documents.flatMap(_ => _.dynamicRefs)) {
    const [resource, pointer] = find(reference) ?? []
    if (resource && pointer !== undefined) {
      const {node} = reference
      found.set(node, {node, target: resource.document, pointer, from: reference.resource.document})
    }
  }

  /** Whether all it says is what another one says, and so on until that is itself: nothing, in the end */
  function isCircular(start: JSONSchema): boolean {
    const passed = new Set<unknown>()
    let next: unknown = start
    while (!passed.has(next)) {
      passed.add(next)
      const rewrite = found.get(next as JSONSchema)
      const $ref = (next as JSONSchema | undefined)?.$ref
      if (rewrite) {
        next = valueAt(rewrite.target.root, rewrite.pointer)
      } else if (typeof $ref === 'string' && $ref.startsWith('#')) {
        next = valueAt(documents.find(_ => _.refs.some(({node}) => node === next))?.root, $ref.slice(1))
      } else {
        return false
      }
    }
    return true
  }

  const rewrites = [...found.values()].filter(_ => !isCircular(_.node))
  for (const {node, target, pointer, from} of rewrites) {
    delete node.$dynamicRef
    delete node.$recursiveRef
    const $ref = refTo(target, pointer, from)
    // (the prenormalizer, still to come when there is one document, knows what to do with a `$ref`'s siblings)
    if (documents.length > 1 && Object.keys(node).length) {
      addMember(node, {$ref})
    } else {
      refer(node, $ref)
    }
  }
  return rewrites
}

function valueAt(root: unknown, pointer: string): unknown {
  return pointer ? inDocumentPointerValue(root, `#${pointer}`) : root
}

/**
 * On its way along a pointer the ref-parser merges a `$ref` it passes with what sits beside it, so in
 * `{$ref: "list", type: "array", $defs: {item: …}}` it finds an `item` that is this one and the list's
 * own in one; and at the root it doesn't look beside a `$ref` to another file at all. Moves such a
 * `$ref`, along with the siblings that adjust its target, into an `allOf`, which means the same. The
 * prenormalizer does that for a `$ref` with any other siblings.
 * @returns whether anything moved
 */
function clearPath(root: JSONSchema | unknown[], pointer: string): boolean {
  const keys = currentPointer(root, pointer).split('/').slice(1)
  let node: unknown = root
  let moved = false
  for (const [depth, key] of keys.entries()) {
    if (isPlainObject(node) && hidesKey(root, node as JSONSchema, keys.slice(depth, depth + 2), depth === 0)) {
      const schema = node as JSONSchema
      const member: JSONSchema = {}
      for (const sibling of Object.keys(schema)) {
        if (sibling === '$ref' || (ADJUSTING_KEYWORDS.has(sibling) && !isRequiredFlag(schema, sibling))) {
          member[sibling] = schema[sibling]
          delete schema[sibling]
        }
      }
      addMember(schema, member)
      moved = true
      node = key in member ? member : schema
    }
    node = inDocumentPointerValue(node, `#/${key}`)
  }
  return moved
}

/** Those with a say in the type a `$ref` leads to, rather than in what it is called */
const ADJUSTING_KEYWORDS = new Set([...TYPE_RELEVANT_KEYWORDS].filter(_ => _ !== '$id' && _ !== 'id'))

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

/** Adds to what a schema says, without a change to what pointers through its `allOf`, or a `$ref` it had, lead to */
function addMember(schema: JSONSchema, member: JSONSchema): void {
  const {allOf} = schema
  const moved = new Map(Object.keys(member).map(_ => [_, 0]))
  if (Array.isArray(allOf)) {
    const ownMembers = allOf.length
    markMoved(schema, {moved: new Map(), ref: ownMembers, ownMembers})
    schema.allOf = [...allOf, member]
  } else if (allOf !== undefined) {
    // A `$ref` to a list of schemas
    markMoved(schema, {moved: new Map([['allOf', 0]]), ref: 1})
    schema.allOf = [{allOf}, member]
  } else {
    markMoved(schema, {moved, ref: 0})
    schema.allOf = [member]
  }
}

/** `name` in `#name`, as opposed to nothing or `/a/pointer` */
function isAnchorName(fragment: string): boolean {
  return fragment !== '' && !fragment.startsWith('/')
}

function resolveUri(uri: string, base: string): string | undefined {
  try {
    return new URL(uri, base).href
  } catch {
    return undefined
  }
}

/** Half of a surrogate pair, as in a `pattern`, has no encoding: left as it is */
function encode(text: string): string {
  try {
    return encodeURIComponent(text)
  } catch {
    return text
  }
}

/** A key as a segment of a JSON Pointer in a URI fragment */
function encodeKey(key: string): string {
  return key
    .replace(/~/g, '~0')
    .replace(/\//g, '~1')
    .replace(/[^\x21-\x7e]+|[%"#<>\\`?]/g, encode)
}
