import {cloneDeep, escapeRegExp, isEqual, isEqualWith, once} from 'lodash'
import {basename} from 'path'
import {ANNOTATION_KEYWORDS, JSON_DATA_KEYWORDS, SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {fileKey, inDocumentPointerValue, keyOf, locationOf, splitRef} from './pointer'
import {JSONSchema} from './types/JSONSchema'
import {deepMerge, isPlainObject} from './utils'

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
 * This module resolves those itself, in steps around the ref-parser's own:
 *
 * 1. `findReferences`, for each document as it is read, finds what they lead to, and gives each an id in
 *    place of what it said, so that the prenormalizer treats it as any other `$ref`;
 * 2. `hideReferences`, once the prenormalizer is done, puts the id under a key the ref-parser ignores;
 * 3. `settleReferences`, once every document is read, does step 1 for what depends on other documents;
 * 4. `connectReferences`, once the ref-parser is done, puts the schemas in place of the ids.
 *
 * It leaves alone every reference that the ref-parser can follow, and any it finds no schema for: a
 * relative `$ref` that names no `$id` in its document is a file, looked up from the file it is written
 * in (not from the `$id` around it, which would send a schema on disk to the network for its
 * neighbours), and a `#/...` that leads nowhere in its own resource is tried from the root of the
 * document, as schemas that use `$id` as a plain name expect.
 */

/** Where a schema is: `holder[key]`, or the root of the document if it has no holder */
interface Place {
  document: Document
  node: unknown
  holder?: Record<string, unknown>
  key: string
  /** The keys that lead there from the root, for the name of what is there */
  path: string
}

/** A document, or a schema in it that has an `$id`: what a `#` in a reference is relative to */
interface Resource {
  document: Document
  place: Place
  uri: string
  /** `$anchor`s and `$dynamicAnchor`s by name */
  anchors: Map<string, Place>
  dynamicAnchors: Map<string, Place>
  /** Its `$recursiveAnchor` */
  isRecursiveAnchor?: boolean
  draft: Draft
}

/** What depends on the draft that a schema is written for */
interface Draft {
  /** Whether nothing beside a `$ref` counts, an `$id` included */
  refOverridesSiblings: boolean
  /** Whether `id` is a keyword */
  hasLegacyId: boolean
}

interface Reference {
  node: JSONSchema
  resource: Resource
  /** Where it is, as in `Place` */
  path: string
}

interface Document {
  /** The path or URL the ref-parser knows it by, once it has read them all */
  path?: string
  /** The document itself first, then the schemas in it that have an `$id` */
  resources: Resource[]
  /** The same by URI; the first, where several have the same one */
  byUri: Map<string, Resource>
  /** Every anchor in the document, whichever resource it belongs to, first one first */
  anchors: Map<string, Place>
  /** The resource that each schema is in */
  resourceOf: Map<unknown, Resource>
  /** The `$ref` of its root, for error messages */
  rootRef?: string
  refs: Reference[]
  dynamicRefs: Reference[]
  /** What the ids given to its references stand for: a place, or a dynamic reference yet to be settled */
  targets: Map<string, Place | Reference>
}

const documents = new WeakMap<object, Document>()

/** Takes the place of `$ref`, with an id: this module's to resolve */
export const REFERENCE = 'x-json2ts-reference'

/** On a schema that the prenormalizer took from beside a reference: the id of that one */
export const BESIDE = 'x-json2ts-beside'

/** At the root of a document: what this module's references lead to, by id, for the ref-parser to go through */
const TARGETS = 'x-json2ts-targets'

let lastId = 0

function newId(): string {
  return `${REFERENCE}:${++lastId}`
}

export function isReferenceId($ref: string): boolean {
  return $ref.startsWith(`${REFERENCE}:`)
}

/**
 * The base of a document that has no absolute `$id`, so that the relative ones in it resolve to something
 * (with enough directories in it for `../` to lead somewhere else)
 */
const NO_BASE = 'json-schema-document:///1/2/3/4/5/6/7/8/'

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

/** Step 1, for a document (a schema, or a list of them) just parsed */
export function findReferences(root: JSONSchema | unknown[]): void {
  if (!needsResolving(root)) {
    return
  }
  const document = readDocument(root)
  documents.set(root, document)
  document.rootRef = (root as JSONSchema).$ref
  const found: Array<[JSONSchema, Place]> = []
  const references = new Map<unknown, Reference>(document.refs.map(_ => [_.node, _]))
  for (const reference of document.refs) {
    const place = findTarget(reference, references)
    if (place) {
      found.push([reference.node, place])
    }
  }
  for (const [node, place] of found) {
    node.$ref = newId()
    document.targets.set(node.$ref, place)
  }
  for (const reference of document.dynamicRefs) {
    const {node} = reference
    const {$dynamicRef, $recursiveRef} = node
    delete node.$dynamicRef
    delete node.$recursiveRef
    let $ref = newId()
    if (typeof $dynamicRef === 'string' && !isAnchorName(splitRef($dynamicRef)[1])) {
      // Not dynamic without a name: https://json-schema.org/draft/2020-12/json-schema-core#dynamic-ref
      const place = findTarget({...reference, node: {$ref: $dynamicRef}}, references)
      if (place) {
        document.targets.set($ref, place)
      } else if (node.$ref === undefined) {
        $ref = $dynamicRef
      } else {
        // As the prenormalizer writes what is beside a `$ref`
        const {allOf = []} = node
        if (Array.isArray(allOf)) {
          node.allOf = [...allOf, {$ref: $dynamicRef}]
        }
        continue
      }
    } else {
      document.targets.set($ref, {...reference, node: $dynamicRef === undefined ? {$recursiveRef} : {$dynamicRef}})
    }
    node[node.$ref === undefined ? '$ref' : REFERENCE] = $ref
  }
}

/** Step 2 */
export function hideReferences(root: unknown): void {
  const targets = documents.get(root as object)?.targets
  if (targets?.size) {
    eachObject(root, node => {
      const {$ref} = node
      if (typeof $ref === 'string' && targets.has($ref)) {
        delete node.$ref
        node[REFERENCE] = $ref
      }
    })
  }
}

/** Step 3's result */
export interface Settled {
  /** The document being compiled, if it has any of the keywords this is about */
  compiled: Document | undefined
  /** What every id stands for; undefined where that can't be known, or is more than one thing */
  places: Map<string, Place | undefined>
  /** The keywords of the dynamic references among those */
  unsettled: Map<string, JSONSchema>
  /** The schemas in the document being compiled that have a `$ref` for the ref-parser */
  refs: Set<unknown>
  /** Whether it is the only document */
  isAlone: boolean
}

/**
 * Step 3
 * @param loaded every document; first the one being compiled
 * @param set the files that are compiled together with it, if any
 */
export function settleReferences(
  loaded: Array<{path?: string; root: unknown}>,
  set?: {file: string; files: ReadonlyMap<string, string>},
): Settled | undefined {
  const read: Document[] = []
  for (const {root, path} of loaded) {
    const document = documents.get(root as object)
    if (document) {
      document.path = path
      read.push(document)
    }
  }
  if (!read.length) {
    return undefined
  }
  const compiled = documents.get(loaded[0].root as object)
  const places: Settled['places'] = new Map()
  const unsettled: Settled['unsettled'] = new Map()

  // An anchor in another document, or a pointer. (One that has none of these keywords has none of the anchors either)
  if (loaded.length > 1) {
    const byLocation = new Map(read.map(_ => [locationOf(_.path!), _]))
    for (const {root, path} of loaded) {
      eachSchema(root, node => {
        const [file, name] = typeof node.$ref === 'string' ? splitRef(node.$ref) : ['', '']
        if (file && name.startsWith('/')) {
          // Through a reference that the ref-parser doesn't get to see?
          const target = byLocation.get(locationOf(file, path))
          const [resource] = target?.resources ?? []
          if (resource && inDocumentPointerValue(resource.place.node, `#${name}`) === undefined) {
            const followed = new Set<unknown>()
            const place = walk(resource, name, followed)
            if (place && [...followed].some(_ => hasOwn(_, REFERENCE))) {
              delete node.$ref
              node[REFERENCE] = newId()
              places.set(node[REFERENCE], place)
            }
          }
          return
        }
        if (!isAnchorName(name)) {
          return
        }
        // `#name` is not in its own document, or it would have an id: in one that is a part of it, perhaps
        const target = file ? byLocation.get(locationOf(file, path)) : read.find(_ => _.anchors.has(name))
        const place = target && (target.resources[0].anchors.get(name) ?? target.anchors.get(name))
        if (place) {
          delete node.$ref
          node[REFERENCE] = newId()
          places.set(node[REFERENCE], place)
        }
      })
    }
  }

  const settleDynamic = dynamicScope(
    compiled,
    read,
    once(() => (set ? overriders(set, loaded) : [])),
  )
  for (const {targets} of read) {
    for (const [id, target] of targets) {
      if ('document' in target) {
        places.set(id, target)
      } else {
        places.set(id, settleDynamic(target))
        unsettled.set(id, target.node)
      }
    }
  }

  // The ref-parser has to go through all of these, wherever it goes itself. Those in other documents it
  // has to find there, for what is in them to be relative to the right one
  const root = loaded[0].root as JSONSchema
  const targets: Record<string, unknown> = {}
  for (const [id, place] of places) {
    if (!place || !place.holder) {
      if (place && place.document !== compiled) {
        targets[id] = {$ref: place.document.path}
      }
    } else if (place.document === compiled) {
      targets[id] = valueAt(place)
    } else {
      const other = place.document.resources[0].place.node as JSONSchema
      if (Array.isArray(other) || typeof other.$ref === 'string') {
        // It can't find anything put beside a `$ref`, and there is no beside in a list: so where it is
        const pointer = pointerTo(valueAt(place), other)
        if (pointer !== undefined) {
          targets[id] = {$ref: `${place.document.path}#${pointer}`}
        }
        continue
      }
      other[TARGETS] = {...(other[TARGETS] as object), [id]: valueAt(place)}
      targets[id] = {$ref: `${place.document.path}#/${TARGETS}/${id}`}
    }
  }
  if (Object.keys(targets).length) {
    root[TARGETS] = targets
  }
  const refs = new Set<unknown>()
  eachObject(loaded[0].root, node => typeof node.$ref === 'string' && refs.add(node))
  return {compiled, places, unsettled, refs, isAlone: loaded.length === 1}
}

/** Whether a reference is one that step 3 made for the ref-parser, and no one's business */
export function isTargetsRef($ref: string): boolean {
  return $ref.includes(TARGETS)
}

/**
 * Step 4
 * @param onDereference is told what took the place of a reference, and where
 * @param onCopy is told of the copies made of schemas with keywords beside their reference
 * @param rejectRoot is told what the root's own reference leads to, if it is no schema
 */
export function connectReferences(
  root: JSONSchema,
  {compiled, places, unsettled, refs, isAlone}: Settled,
  onDereference: ($ref: string, target: JSONSchema, holder: object, key: string) => void,
  onCopy: (schema: object, copy: object) => void,
  rejectRoot: ($ref: string, target: unknown) => void,
): void {
  const targets = (root[TARGETS] ?? {}) as Record<string, unknown>
  const results = new Map<object, unknown>()
  const passed = new Set<unknown>()

  function targetOf(id: string): unknown {
    const place = places.get(id)
    if (!place) {
      return undefined
    }
    if (!place.holder && !(id in targets)) {
      return root
    }
    // (where it is still what it was, the ref-parser didn't come by: it went through a copy)
    const value = place.holder && valueAt(place)
    return value === undefined || (isPlainObject(value) && typeof (value as JSONSchema).$ref === 'string')
      ? (targets[id] ?? value)
      : value
  }

  /** A schema with what it refers to, as the ref-parser combines them: what both have an object for is merged */
  function combine(schema: JSONSchema, target: JSONSchema): JSONSchema {
    const combined = overlay({...schema}, target)
    const copies = new Map<unknown, Map<object, object>>([[target, new Map([[schema, combined]])]])
    for (const key of Object.keys(schema)) {
      if (target[key] && schema[key] && typeof schema[key] === 'object') {
        combined[key] = deepMerge(target[key], schema[key], copies)
      }
    }
    for (const [merged, others] of copies) {
      for (const [other, copy] of others) {
        for (const original of [merged as object, other]) {
          onCopy(original, copy)
          if (refs.has(original)) {
            refs.add(copy)
          }
        }
      }
    }
    return combined
  }

  /** What a schema that is or has one of the references becomes */
  function settle(node: JSONSchema): unknown {
    if (results.has(node)) {
      return results.get(node)
    }
    const id = node[REFERENCE] as string
    results.set(node, node) // (while this is going on)
    const target = isCircular(node) ? undefined : targetOf(id)
    // (a reference that has been settled is not one any more, but what became of it is what this leads to)
    const isReference = isPlainObject(target) && (REFERENCE in (target as object) || results.has(target as object))
    const value = isReference ? settle(target as JSONSchema) : target
    delete node[REFERENCE]
    const siblings = Object.keys(node).filter(_ => !(_ === '$id' && String(node.$id).startsWith('#')))
    let result: unknown = value
    if (value === undefined) {
      result = Object.assign(node, unsettled.get(id)) // anything; or what it says besides
    } else if (isPlainObject(value) && !siblings.every(_ => isEqual(node[_], (value as JSONSchema)[_]))) {
      result = combine(node, value as JSONSchema)
    }
    results.set(node, result)
    return result
  }

  /** What a type for a schema would be an alias of, or a union or an intersection of */
  function madeOf(node: unknown): unknown[] {
    if (!isPlainObject(node)) {
      return []
    }
    const {allOf, anyOf, oneOf, [REFERENCE]: id} = node as JSONSchema
    const members: unknown[] = [allOf, anyOf, oneOf].flatMap(_ => (Array.isArray(_) ? _ : []))
    return typeof id === 'string' ? [targetOf(id), ...members] : members
  }

  const onCycle = findCycles(madeOf)

  /** Whether a type for it would be an alias of itself */
  function isCircular(start: JSONSchema): boolean {
    if (!onCycle(start)) {
      return false
    }
    // It was at first, but settling another reference may have broken the cycle
    const passed = new Set<unknown>()
    const leadsToStart = (node: unknown): boolean =>
      madeOf(node).some(_ => {
        if (_ === start) {
          return true
        }
        if (passed.has(_) || !onCycle(_)) {
          return false
        }
        passed.add(_)
        return leadsToStart(_)
      })
    return leadsToStart(start)
  }

  while (typeof root[REFERENCE] === 'string') {
    // As the prenormalizer does for a pointer
    const target = targetOf(root[REFERENCE])
    delete root[REFERENCE]
    if (isPlainObject(target) && target !== root && !passed.has(target)) {
      passed.add(target)
      if (Object.keys(root).every(_ => SAY_NOTHING.has(_))) {
        results.set(target as object, root) // one type, then, not two
      }
      overlay(root, target as JSONSchema)
    } else if (typeof target === 'boolean') {
      root.allOf = [...(Array.isArray(root.allOf) ? root.allOf : []), target as unknown as JSONSchema]
    } else if (target !== undefined && !isPlainObject(target)) {
      rejectRoot(String(compiled?.rootRef), target)
    }
  }
  const seen = new Set<unknown>()
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return
    }
    seen.add(node)
    const holder = node as Record<string, unknown>
    delete holder[TARGETS]
    if (typeof holder[BESIDE] === 'string') {
      const id = holder[BESIDE]
      delete holder[BESIDE]
      if (!places.get(id)) {
        Object.assign(holder, unsettled.get(id)) // which the normalizer has to know of
      }
    }
    for (const key of Object.keys(holder)) {
      const value = holder[key]
      if (isPlainObject(value)) {
        const id = (value as JSONSchema)[REFERENCE] as string | undefined
        if (id !== undefined || results.has(value as object)) {
          holder[key] = settle(value as JSONSchema)
        }
        const place = id === undefined ? undefined : places.get(id)
        // (what is a reference itself is named after what that leads to)
        if (place && !results.has(place.node as object) && !hasOwn(place.node, '$ref')) {
          const {document, path} = place
          const file = document === compiled || document.path === undefined ? '' : document.path
          onDereference(path || !file ? `${file}#${path}` : file, holder[key] as JSONSchema, holder, key)
        }
        const {$ref} = value as JSONSchema
        if (typeof $ref === 'string' && $ref.startsWith('#') && (isAlone || refs.has(value))) {
          // The ref-parser leaves it when it is in a copy it made, of a schema that it had begun with
          const target = $ref === '#' ? root : inDocumentPointerValue(root, $ref)
          if (target !== undefined && target !== value) {
            delete (value as JSONSchema).$ref
            const hasSiblings = isPlainObject(target) && Object.keys(value as object).length > 0
            holder[key] = !hasSiblings ? target : combine(value as JSONSchema, target as JSONSchema)
            onDereference($ref, holder[key] as JSONSchema, holder, key)
          }
        }
      }
      visit(holder[key])
    }
  }
  visit(root)
}

/** Keywords that don't make a schema any different from the one that a `$ref` beside them leads to */
const SAY_NOTHING = new Set([
  ...ANNOTATION_KEYWORDS,
  '$anchor',
  '$comment',
  '$defs',
  '$dynamicAnchor',
  '$id',
  '$recursiveAnchor',
  '$schema',
  '$vocabulary',
  'definitions',
  'id',
  TARGETS,
])
SAY_NOTHING.delete('title')

/** Adds to a schema what `target` says that it doesn't */
function overlay(schema: JSONSchema, target: JSONSchema): JSONSchema {
  for (const key of Object.keys(target)) {
    if (!hasOwn(schema, key)) {
      Object.defineProperty(schema, key, {value: target[key], writable: true, enumerable: true, configurable: true})
    }
  }
  return schema
}

function valueAt({holder, key, node}: Place): unknown {
  // (the prenormalizer may have moved it, but not made another one of it; except for a list, which it may
  // have put a longer one in place of)
  return holder && hasOwn(holder, key) && !Array.isArray(node) ? holder[key] : node
}

function eachObject(root: unknown, callback: (node: JSONSchema) => void): void {
  const seen = new Set<unknown>()
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return
    }
    seen.add(node)
    if (!Array.isArray(node)) {
      callback(node as JSONSchema)
    }
    Object.values(node).forEach(visit)
  }
  visit(root)
}

/** The same for what may be a schema: not for the data in `const`, `default` and such, nor for a map of schemas */
function eachSchema(root: unknown, callback: (node: JSONSchema) => void): void {
  const seen = new Set<unknown>()
  const visit = (node: unknown, isMap: boolean) => {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return
    }
    seen.add(node)
    if (Array.isArray(node)) {
      node.forEach(_ => visit(_, false))
      return
    }
    callback(node as JSONSchema) // (one that stands in for a map, too)
    for (const key of Object.keys(node)) {
      if (isMap || !JSON_DATA_KEYWORDS.has(key)) {
        // (`schemas` is OpenAPI's)
        visit((node as JSONSchema)[key], !isMap && (HOLDS.get(key) === 'schemaMap' || key === 'schemas'))
      }
    }
  }
  visit(root, false)
}

/** The JSON Pointer that leads to a value from the root of the document it is in */
function pointerTo(value: unknown, root: unknown): string | undefined {
  const seen = new Set<unknown>()
  const search = (node: unknown): string | undefined => {
    if (node === value) {
      return ''
    }
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return undefined
    }
    seen.add(node)
    for (const [key, child] of Object.entries(node)) {
      const rest = search(child)
      if (rest !== undefined) {
        return `/${encodeURIComponent(key.replace(/~/g, '~0').replace(/\//g, '~1'))}${rest}`
      }
    }
    return undefined
  }
  return search(root)
}

/**
 * Finds what can be reached from itself in a graph (Tarjan's algorithm for its strongly connected
 * components), however many nodes it is asked about, in one pass
 */
function findCycles(next: (node: unknown) => unknown[]): (node: unknown) => boolean {
  const order = new Map<unknown, number>()
  const onCycle = new Set<unknown>()
  const path: unknown[] = []
  const onPath = new Set<unknown>()
  /** Returns the earliest node on the path that `node` leads back to */
  function visit(node: unknown): number {
    const index = order.size
    let earliest = index
    order.set(node, index)
    onPath.add(node)
    path.push(node)
    for (const _ of next(node)) {
      if (_ === node) {
        onCycle.add(node)
      } else if (!order.has(_)) {
        earliest = Math.min(earliest, visit(_))
      } else if (onPath.has(_)) {
        earliest = Math.min(earliest, order.get(_)!)
      }
    }
    if (earliest === index) {
      const component = path.splice(path.indexOf(node))
      component.forEach(_ => onPath.delete(_))
      if (component.length > 1) {
        component.forEach(_ => onCycle.add(_))
      }
    }
    return earliest
  }
  return node => {
    if (!order.has(node)) {
      visit(node)
    }
    return onCycle.has(node)
  }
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
      } else if ((key === '$recursiveAnchor' && value === true) || look(value)) {
        return true
      }
    }
    return false
  }
  return look(root)
}

/** Finds the resources, anchors and references of a document */
function readDocument(root: JSONSchema | unknown[]): Document {
  const document: Document = {
    resources: [],
    byUri: new Map(),
    anchors: new Map(),
    resourceOf: new Map(),
    refs: [],
    dynamicRefs: [],
    targets: new Map(),
  }
  const {definitions, $defs}: JSONSchema = Array.isArray(root) ? {} : root
  const refs: Place[] = []
  /** What was read, and whether as a schema */
  const seen = new Map<unknown, boolean>()
  /** What was read in one resource, and is in another as well */
  const shared: Array<{place: Place; outer: Resource; resource: Resource; known: boolean}> = []
  /** While what is shared is read again, for the names it has in the other resource: what was */
  let again: Set<unknown> | undefined

  function addResource(resource: Resource): void {
    document.resources.push(resource)
    if (!document.byUri.has(resource.uri)) {
      document.byUri.set(resource.uri, resource)
    }
  }

  function addAnchor(resource: Resource | undefined, name: string, place: Place): void {
    for (const anchors of [resource?.anchors, document.anchors]) {
      if (anchors && !anchors.has(name)) {
        anchors.set(name, place)
      }
    }
  }

  /**
   * Whether to read what is at a place. The document need not be a tree: a YAML alias, or an object a
   * caller passed twice, is in several places. It is read once, but as a schema if it is one anywhere
   */
  function enter(place: Place, outer: Resource, resource: Resource, known: boolean): boolean {
    const {node} = place
    if (again) {
      return !again.has(node) && !!again.add(node)
    }
    const before = seen.get(node)
    if (before === undefined || (known && !before)) {
      document.resourceOf.set(node, resource)
    } else if (document.resourceOf.get(node)!.uri !== resource.uri) {
      shared.push({place, outer, resource, known})
      return false
    } else if (before || !known) {
      return false
    }
    seen.set(node, known)
    return true
  }

  /**
   * @param known whether a schema is expected here, rather than under a key that means nothing to JSON
   * Schema. An `$id` or `$anchor` only counts in the former; a `$ref` is followed in both.
   */
  function visitSchema(place: Place, outer: Resource, known: boolean): void {
    if (Array.isArray(place.node)) {
      if (enter(place, outer, outer, known)) {
        place.node.forEach((_, i) => visitSchema(below(place, String(i)), outer, known))
      }
      return
    }
    if (!isPlainObject(place.node)) {
      return
    }
    const schema = place.node as JSONSchema
    let resource = outer
    // (a resource can be written for another draft than the document it is in)
    const draft = known && typeof schema.$schema === 'string' ? draftOf(schema.$schema) : outer.draft
    const id = schema.$id ?? (draft.hasLegacyId ? schema.id : undefined)
    const [file, name] = typeof id === 'string' ? splitRef(id) : ['', '']
    // (beside a `$ref` a name doesn't count either, by the letter, but can't mean anything else)
    if (known && file && !(draft.refOverridesSiblings && typeof schema.$ref === 'string')) {
      const uri = resolveUri(file, outer.uri)
      const existing = uri === undefined ? outer : document.byUri.get(uri)
      if (uri === undefined) {
        resource = outer
      } else if (!place.holder) {
        outer.uri = uri
        outer.draft = draft
        document.byUri.set(uri, outer)
      } else if (existing && (name || existing.place.node === schema)) {
        resource = existing // (`other.json#name`, or a pointer, in what is `other.json` already only names a place in it)
      } else {
        resource = {document, place, uri, anchors: new Map(), dynamicAnchors: new Map(), draft}
      }
    }
    const revisited = seen.has(schema)
    if (!enter(place, outer, resource, known)) {
      return
    }
    if (resource.place.node === schema && !document.resources.includes(resource)) {
      addResource(resource)
    }
    if (known && resource.place.node === schema) {
      resource.isRecursiveAnchor = schema.$recursiveAnchor === true
    }
    const {$anchor, $dynamicAnchor} = schema
    if (isAnchorName(name)) {
      addAnchor(known ? resource : undefined, name, place)
    }
    if (typeof $anchor === 'string') {
      addAnchor(known ? resource : undefined, $anchor, place)
    }
    if (typeof $dynamicAnchor === 'string') {
      addAnchor(known ? resource : undefined, $dynamicAnchor, place)
      if (known && !resource.dynamicAnchors.has($dynamicAnchor)) {
        resource.dynamicAnchors.set($dynamicAnchor, place)
      }
    }
    if (typeof schema.$ref === 'string' && !revisited) {
      refs.push(place)
    }
    if (known && !again && (typeof schema.$dynamicRef === 'string' || typeof schema.$recursiveRef === 'string')) {
      document.dynamicRefs.push({node: schema, resource, path: place.path})
    }

    for (const key of Object.keys(schema)) {
      const value: unknown = schema[key]
      if (!value || typeof value !== 'object' || JSON_DATA_KEYWORDS.has(key)) {
        continue
      }
      const inner = below(place, key)
      const holds = known ? HOLDS.get(key) : undefined
      if (holds === 'schemaMap') {
        visitMap(inner, resource)
      } else if (known && !place.holder && key === 'components' && isPlainObject((value as JSONSchema).schemas)) {
        // OpenAPI keeps its definitions here
        visitMap(below(inner, 'schemas'), resource)
        visitSchema(inner, resource, false)
      } else {
        visitSchema(inner, resource, holds !== undefined)
      }
    }
  }

  /** The names in a map of schemas are the user's own, even where one is spelled like a keyword */
  function visitMap(place: Place, resource: Resource): void {
    const map = place.node as Record<string, unknown>
    if (!isPlainObject(map) || !enter(place, resource, resource, true)) {
      return
    }
    if (typeof map.$ref === 'string' && !again) {
      refs.push(place) // in place of the whole map
    }
    Object.keys(map).forEach(key => visitSchema(below(place, key), resource, true))
  }

  const top: Place = {document, node: root, key: '', path: ''}
  // (without a `$schema`, by the spelling)
  const draft: Draft = {refOverridesSiblings: definitions !== undefined && $defs === undefined, hasLegacyId: true}
  const whole: Resource = {
    document,
    place: top,
    uri: NO_BASE,
    anchors: new Map(),
    dynamicAnchors: new Map(),
    draft: !Array.isArray(root) && typeof root.$schema === 'string' ? draftOf(root.$schema) : draft,
  }
  addResource(whole)
  visitSchema(top, whole, true)

  // Something shared by two resources is two things if a reference in it is relative to them
  for (const {place, outer, resource, known} of shared) {
    const own = document.resourceOf.get(place.node)!
    let differs = false
    let isInItself = false
    eachObject(place.node, node => {
      isInItself ||= Object.values(node).includes(place.node)
      if (document.resourceOf.get(node) === own) {
        const {$ref, $dynamicRef, $recursiveRef} = node
        differs ||=
          typeof $recursiveRef === 'string' ||
          [$ref, $dynamicRef].some(_ => typeof _ === 'string' && resolve(_, own)?.node !== resolve(_, resource)?.node)
      }
    })
    if (differs && !isInItself) {
      place.holder![place.key] = place.node = cloneDeep(place.node)
      visitSchema(place, outer, known)
    } else {
      again = new Set()
      visitSchema(place, outer, known)
      again = undefined
    }
  }
  document.refs = refs.map(({node, path}) => ({
    node: node as JSONSchema,
    resource: document.resourceOf.get(node)!,
    path,
  }))
  return document
}

function draftOf($schema: string): Draft {
  return {refOverridesSiblings: REF_OVERRIDES_SIBLINGS.test($schema), hasLegacyId: LEGACY_ID.test($schema)}
}

/** The place under a key of what is at a place */
function below({document, node, path}: Place, key: string): Place {
  const holder = node as Record<string, unknown>
  return {document, node: holder[key], holder, key, path: `${path}/${key}`}
}

/**
 * Where a `$ref` leads within its document, unless the ref-parser would find just that
 * @param references all in the document, by the schema they are in
 */
function findTarget(
  {node, resource, path}: Reference,
  references: Map<unknown, Reference>,
  asked = new Set<unknown>(),
): Place | undefined {
  const [file, fragment] = splitRef(node.$ref!)
  const followed = new Set<unknown>()
  const place = resolve(node.$ref!, resource, followed)
  if (!place || (place.node === node && !isAnchorName(fragment))) {
    return undefined // (`{$id: 'address.json', $ref: 'address.json'}`: the file of that name, not itself)
  }
  if (!fragment && path.startsWith(place.path) && MEMBER.test(path.slice(place.path.length))) {
    // `{$id: 'Parent', anyOf: [{$ref: '#'}]}`: not a union that has itself for a member, but the document;
    // or, with 'Parent' for the `$ref`, the file of that name
    return undefined
  }
  if (file || isAnchorName(fragment)) {
    return place
  }
  const [root] = resource.document.resources
  if (place.node === walk(root, fragment)?.node) {
    return undefined
  }
  if (resource !== root) {
    return place
  }
  // The ref-parser can go through a `$ref` as well, but not through one that it doesn't get to see
  asked.add(node)
  const isHidden = (_: unknown) => {
    const reference = asked.has(_) ? undefined : references.get(_)
    return reference !== undefined && findTarget(reference, references, asked) !== undefined
  }
  return [...followed].some(isHidden) ? place : undefined
}

/** The path from a schema to what is a part of it wherever it is used, not of a property or item of it */
const MEMBER = /^(?:\/(?:allOf|anyOf|oneOf)\/\d+)+$/

/** Where a `$ref` in a resource leads within its document */
function resolve($ref: string, resource: Resource, followed?: Set<unknown>): Place | undefined {
  const [file, fragment] = splitRef($ref)
  const {document} = resource
  const target = file ? resourceNamed(file, resource) : resource
  if (!target) {
    return undefined
  }
  if (isAnchorName(fragment)) {
    // An anchor of some other resource is better than none
    return target.anchors.get(fragment) ?? (file ? undefined : document.anchors.get(fragment))
  }
  return walk(target, fragment, followed ?? new Set()) ?? (file ? undefined : walk(document.resources[0], fragment))
}

/** The resource a reference's URI names, if it is one of its own document's */
function resourceNamed(file: string, {document, uri}: Resource): Resource | undefined {
  const resolved = resolveUri(file, uri)
  return resolved === undefined ? undefined : document.byUri.get(resolved)
}

/** The place a pointer leads to from a resource: through any `$ref` on the way, if given a set to note those in */
function walk({place, document}: Resource, pointer: string, followed?: Set<unknown>): Place | undefined {
  let current = place
  for (const segment of pointer.split('/').slice(1)) {
    const key = keyOf(segment)
    while (!hasOwn(current.node, key)) {
      const {node} = current
      const {$ref, [REFERENCE]: id} = (isPlainObject(node) ? node : {}) as JSONSchema
      const hidden = document.targets.get(id as string)
      if (followed && !followed.has(node) && hidden && 'document' in hidden) {
        followed.add(node)
        current = hidden
        continue
      }
      const resource = document.resourceOf.get(node)
      if (!followed || followed.has(node) || typeof $ref !== 'string' || !resource) {
        return undefined
      }
      followed.add(node)
      const next = resolve($ref, resource, followed)
      if (!next) {
        return undefined
      }
      current = next
    }
    current = below(current, key)
  }
  return current
}

/** The files compiled together with others that may lead to those, by their text: all but the ones loaded already */
function overriders({files}: {files: ReadonlyMap<string, string>}, loaded: Array<{path?: string}>): string[] {
  const inPlay = new Set(loaded.map(_ => keyOf(fileKey(_.path!)))) // (`#` and `?` stay encoded in a key)
  const names = [...inPlay].map(_ => basename(_))
  const texts: string[] = []
  const rest = new Map(
    [...files].filter(([file]) => !inPlay.has(file.replace(/\\/g, '/')) && !inPlay.has(keyOf(fileKey(file)))),
  )
  for (const name of names) {
    // (grows as it goes: what leads to one of those may be led to in turn)
    for (const [file, text] of rest) {
      if (text.includes(name) || text.includes(encodeURI(name)) || text.includes(encodeURIComponent(name))) {
        rest.delete(file)
        texts.push(text)
        names.push(basename(file))
      }
    }
  }
  return texts
}

/**
 * Settles dynamic references. One leads to the outermost of the schemas being evaluated that has the
 * anchor it names, so it can mean something else each time it is reached; a type cannot. The document
 * being compiled is always the outermost schema, so where that one has the anchor, or only one schema
 * does, there is a single answer. Where there may be several there is none, and it is typed `unknown`,
 * which is right for all of them.
 * @param others gives the text of files that may turn out to be the outermost: the type is declared once for all
 */
function dynamicScope(
  compiled: Document | undefined,
  read: Document[],
  others: () => string[],
): (reference: Reference) => Place | undefined {
  const outermost = compiled?.resources[0]
  const resources = read.flatMap(_ => _.resources)

  function choose(has: (_: Resource) => Place | undefined, keyword: string, value: string): Place | undefined {
    const declaration = new RegExp(`\\${keyword}["']?\\s*:\\s*["']?${escapeRegExp(value)}(?![-\\w.])`)
    if (others().some(_ => declaration.test(_))) {
      return undefined
    }
    const own = outermost && has(outermost)
    const [first, ...rest] = own ? [own] : resources.flatMap(_ => has(_) ?? [])
    return rest.every(_ => _.node === first.node || isSameFile(_, first)) ? first : undefined
  }

  // (as it was written: the prenormalizer may have merged a root with what it refers to)
  const recursive = ({place, isRecursiveAnchor}: Resource) => (isRecursiveAnchor ? place : undefined)

  return ({node, resource}) => {
    if (typeof node.$dynamicRef !== 'string') {
      return recursive(resource) ? choose(recursive, '$recursiveAnchor', 'true') : resource.place
    }
    const [file, name] = splitRef(node.$dynamicRef)
    const location = locationOf(file, resource.document.path)
    const target = file
      ? (resourceNamed(file, resource) ??
        read.find(_ => _.path !== undefined && locationOf(_.path) === location)?.resources[0])
      : resource
    return target?.dynamicAnchors.has(name)
      ? choose(_ => _.dynamicAnchors.get(name), '$dynamicAnchor', name)
      : target?.anchors.get(name)
  }
}

/** Whether two places are one, in a document read twice: the one being compiled, if another file refers to it */
function isSameFile(a: Place, b: Place): boolean {
  const isId = (_: unknown) => typeof _ === 'string' && isReferenceId(_)
  return (
    a.path === b.path &&
    isEqualWith(a.document.resources[0].place.node, b.document.resources[0].place.node, (x, y) =>
      isId(x) && isId(y) ? true : undefined,
    )
  )
}

/** `name` in `#name`, as opposed to nothing or `/a/pointer` */
function isAnchorName(fragment: string): boolean {
  return fragment !== '' && !fragment.startsWith('/')
}

function resolveUri(uri: string, base: string): string | undefined {
  // (nothing is relative to a URN, but in a document named by one a relative `$id` and `$ref` still match)
  for (const _ of [base, NO_BASE]) {
    try {
      return new URL(uri, _).href
    } catch {
      // the next one, then
    }
  }
  return undefined
}

function hasOwn(object: unknown, key: string): boolean {
  return !!object && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key)
}
