import type {ParserOptions} from '@apidevtools/json-schema-ref-parser'
import {basename} from 'path'
import {isDeepStrictEqual} from 'util'
import {
  JSON_DATA_KEYWORDS,
  REFERENCE,
  SCHEMA_HOLDING_KEYWORDS,
  TAG,
  TYPE_RELEVANT_KEYWORDS,
  REF,
  VALIDATION_KEYWORDS,
} from './keywords'
import {
  DEFAULT_MAX_DEPTH,
  decodeSegment,
  fileKey,
  inDocumentPointerValue,
  locationOf,
  splitRef,
  tooDeep,
  writtenRef,
} from './pointer'
import {JSONSchema, LinkedJSONSchema, Source} from './types/JSONSchema'
import {deepMerge, cloneDeepPlain, isPlainObject, Merged, toSafeString} from './utils'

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
 * This module resolves those itself, and then all others in the same documents too, for one way to go about
 * each. It does so in steps around the ref-parser's own:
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
  /** The one it is in, which its `$id` is relative to, and that `$id` */
  outer?: Resource
  id?: string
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
  /** Whether it is in a schema, rather than in what may be data */
  isInSchema: boolean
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
  /** The text of the `$ref`s that were given an id */
  texts: Map<string, string>
  /** What the root's `$ref` leads to if it is a pointer, which the prenormalizer merges into the root */
  rootTarget?: Place
  refs: Reference[]
  dynamicRefs: Reference[]
  /** What the ids given to its references stand for: a place, or a dynamic reference yet to be settled */
  targets: Map<string, Place | Reference>
}

const documents = new WeakMap<object, Document>()

/** On a schema that the prenormalizer took from beside a reference: the id of that one */
export const BESIDE = 'x-json2ts-beside'

/** At the root of a document: what this module's references lead to, by id, for the ref-parser to go through */
const TARGETS = 'x-json2ts-targets'

/** Holds the document in what `withTargets` returns */
export const ROOT = 'x-json2ts-root'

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

/** Keywords that no one would use together with that `id` */
const NEWER_THAN_DRAFT_4 = new Set([
  '$anchor',
  '$defs',
  '$dynamicAnchor',
  '$dynamicRef',
  '$id',
  '$recursiveAnchor',
  '$recursiveRef',
])

/** What a schema may have that says nothing about its type, but that something with only names in it hasn't */
const NOT_IN_GROUPS = new Set(['$ref', '$dynamicRef', '$recursiveRef', '$anchor', '$dynamicAnchor', '$recursiveAnchor'])

/** The names that step 1 took from schemas, for another document that has the same object in it */
const forgotten = new WeakMap<object, JSONSchema>()

/** Step 1, for a document (a schema, or a list of them) just parsed */
export function findReferences(root: JSONSchema | unknown[]): void {
  if (!needsResolving(root)) {
    return
  }
  const document = readDocument(root)
  documents.set(root, document)
  const {$ref: rootRef} = root as JSONSchema
  document.rootRef = typeof rootRef === 'string' ? rootRef : undefined // (in a file that is a map, it may be a name)
  if (document.rootRef?.startsWith('#/')) {
    document.rootTarget = walk(document.resources[0], document.rootRef.slice(1))
  }
  const found: Array<[JSONSchema, Place & {isByName?: boolean}]> = []
  const references = new Map<unknown, Reference>(document.refs.map(_ => [_.node, _]))
  for (const reference of document.refs) {
    const place = findTarget(reference, references)
    if (place) {
      found.push([reference.node, {...place, isByName: isAnchorName(splitRef(reference.node.$ref!)[1])}])
    }
  }
  if (found.length || document.dynamicRefs.length) {
    // The others too, or it would be up to the order of things what comes of a schema with both kinds
    const taken = new Set(found.map(([node]) => node))
    for (const reference of document.refs) {
      const place = reference.node === root || taken.has(reference.node) ? undefined : placeOf(reference)
      if (place) {
        found.push([reference.node, place])
      }
    }
  }
  for (const [node, place] of found) {
    const id = newId()
    document.targets.set(id, place)
    document.texts.set(id, node.$ref!)
    node.$ref = id
  }
  const byName = new Set(found.filter(([, _]) => _.isByName).map(([, _]) => _.node))
  for (const {node, isInSchema} of [...document.refs, ...document.dynamicRefs]) {
    if (node === root || !isInSchema) {
      continue
    }
    // What it is called to refer to it is known now, and has no say in its type
    const names: JSONSchema = {}
    const forget = (key: string) => {
      if (hasOwn(node, key)) {
        names[key] = node[key]
        delete node[key]
      }
    }
    forget('$anchor')
    forget('$dynamicAnchor')
    // (but `$id` is the name of its type, if it has one of its own)
    const hasOwnType = Object.keys(node).some(_ => TYPE_RELEVANT_KEYWORDS.has(_) && !['$ref', '$id', 'id'].includes(_))
    for (const key of hasOwnType || !byName.has(node) ? [] : ['$id', 'id']) {
      if (typeof node[key] === 'string' && node[key].startsWith('#')) {
        forget(key)
      }
    }
    if (Object.keys(names).length) {
      forgotten.set(node, names)
    }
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

/** For who comes by one of these references while it is an id */
export interface References {
  /** Where it leads; for a dynamic one, everywhere that it may */
  leadingTo(id: string): Array<{node: unknown; path?: string}>
  /** The keyword that it took the place of */
  written(id: string): JSONSchema
}

/** The references that step 1 found in a document */
export function referencesIn(root: unknown): References {
  const document = documents.get(root as object)
  return {
    leadingTo(id) {
      const target = document?.targets.get(id)
      if (!target || 'document' in target) {
        return target ? [target].map(({node}) => ({node})) : []
      }
      const {$dynamicRef} = target.node
      const name = typeof $dynamicRef === 'string' ? splitRef($dynamicRef)[1] : undefined
      return target.resource.document.resources
        .flatMap(_ => (name === undefined ? _.place : (_.anchors.get(name) ?? [])))
        .map(({node}) => ({node}))
    },
    written(id) {
      const target = document?.targets.get(id)
      return target && !('document' in target) ? target.node : {$ref: document?.texts.get(id)}
    },
  }
}

/** The references in all documents, after step 3 */
export function settledReferences(settled: Settled | undefined): References {
  return {
    leadingTo(id) {
      const place = settled?.places.get(id)
      return place ? [{node: place.node, path: place.document.path}] : []
    },
    written: id => settled?.unsettled.get(id) ?? {$ref: settled?.texts.get(id)},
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

type DereferenceOptions = NonNullable<ParserOptions['dereference']>

/** What a relative path to a file in a reference is relative to, for the ref-parser: the document it is in, or not */
function baseOf(path: string | undefined, {externalReferenceResolution}: DereferenceOptions): string | undefined {
  return externalReferenceResolution === 'root' ? `${process.cwd()}/` : path
}

/** Step 3's result */
export interface Settled {
  /** The document being compiled, if it has any of the keywords this is about */
  compiled: Document | undefined
  /** What every id stands for; undefined where that can't be known, or is more than one thing */
  places: Map<string, Place | undefined>
  /**
   * The roots that the prenormalizer merged with a schema that has an `$id`, and that schema. A `#` in there
   * leads to the schema, not the root
   */
  twins: Array<readonly [root: JSONSchema, target: JSONSchema]>
  /** The dynamic references that a document compiled by itself would settle differently, perhaps */
  rebinds: Set<string>
  /** The keywords of the dynamic references among those */
  unsettled: Map<string, JSONSchema>
  /** The schemas in the document being compiled that have a `$ref` for the ref-parser */
  refs: Set<unknown>
  /** `$ref`s by id, as they were written */
  texts: Map<string, string>
  /** The roots of the documents */
  roots: Set<unknown>
  /** By id, whether the caller's `excludedPathMatcher` keeps it from being replaced */
  isExcluded: (id: string) => boolean
  /** What the caller's callbacks are to see for a schema that is one of the references */
  asWritten: (value: unknown) => unknown
  /** Where the document being compiled is */
  path?: string
  /** By id, a path that leads to the reference's target from the root, for the caller's callbacks */
  pathOf: (id: string) => string
  /** By id, what the references lead to: the ref-parser has to go through these */
  targets: Record<string, unknown>
  /** Whether they are still to be given to it, since the root of the document being compiled is a `$ref`: they would be merged with what that leads to */
  isRootRef: boolean
  /** Whether it is the only document */
  isAlone: boolean
}

/**
 * Step 3
 * @param loaded every document; first the one being compiled
 * @param set the files that are compiled together with it, if any
 * @param options the caller's for the ref-parser, as far as they concern this module too
 */
export function settleReferences(
  loaded: Array<{path?: string; root: unknown}>,
  set?: {file: string; files: ReadonlyMap<string, unknown>},
  options: DereferenceOptions = {},
): Settled | undefined {
  const read: Document[] = []
  /** Whether this is the document being compiled, read again since another one refers to it: they are one */
  const isCompiledAgain = (root: unknown, path?: string) =>
    root !== loaded[0].root &&
    documents.has(loaded[0].root as object) &&
    locationOf('.', path) === locationOf('.', loaded[0].path) &&
    isSameDocument(root, loaded[0].root)
  for (const {root, path} of loaded) {
    const document = documents.get(root as object)
    if (document && !read.includes(document) && !isCompiledAgain(root, path)) {
      document.path = path
      read.push(document)
    }
  }
  if (!read.length) {
    return undefined
  }
  let compiled = documents.get(loaded[0].root as object)
  const places: Settled['places'] = new Map()
  const unsettled: Settled['unsettled'] = new Map()
  const rebinds = new Set<string>()
  const texts: Settled['texts'] = new Map(read.flatMap(_ => [..._.texts]))
  /** Gives a `$ref` an id after all */
  function take(node: JSONSchema, place: Place): void {
    const id = newId()
    places.set(id, place)
    texts.set(id, writtenRef(node as {$ref: string}))
    delete node.$ref
    node[REFERENCE] = id
  }

  // (one document can be at several locations, if a resolver of the caller's says so)
  const byLocation = new Map<string, Document>()
  if (loaded.length > 1 || set) {
    for (const {root, path} of loaded) {
      const document = documents.get(root as object)
      if (document) {
        byLocation.set(locationOf(path!), isCompiledAgain(root, path) ? compiled! : document)
      }
    }
  }
  // An anchor in another document, or a pointer. (One that has none of these keywords has none of the anchors either)
  const isNamed = ({$ref}: JSONSchema) => typeof $ref === 'string' && isAnchorName(splitRef($ref)[1])
  const isConcerned = () =>
    read.some(_ => _.targets.size) || loaded.some(({root}) => findSchema(root, isNamed) !== undefined)
  if ((loaded.length > 1 || set) && isConcerned()) {
    // Then every reference is this module's, by path or by name, as within a document
    const {documentAt, follow} = follower(loaded, byLocation, places, options)
    compiled ??= documentAt(locationOf(loaded[0].path!))
    for (const {root, path} of loaded) {
      const base = baseOf(path, options)
      /**
       * Those that take the place of a part of this one, as in `{definitions: {$ref: 'definitions.json'}}` or
       * `{definitions: {address: {$ref: 'address.json'}}}`
       */
      const parts = once(() => {
        const found: Document[] = []
        const add = (schema: unknown) => {
          const {$ref} = (isPlainObject(schema) ? schema : {}) as JSONSchema
          const part = typeof $ref === 'string' && byLocation.get(locationOf(splitRef($ref)[0], base))
          if (part) {
            found.push(part)
          }
        }
        eachSchema(root, (node, kind) => {
          if (kind === 'map') {
            add(node)
          }
          for (const key of kind === 'schema' ? HOLDS_DEFINITIONS : []) {
            Object.values(node[key] ?? {}).forEach(add)
          }
        })
        return found
      })
      eachSchema(root, node => {
        const [file, name] = typeof node.$ref === 'string' ? splitRef(node.$ref) : ['', '']
        if (name.startsWith('/') || (file && !name)) {
          const place = root === node ? undefined : follow(node.$ref!, path)
          if (place) {
            take(node, place)
          }
          return
        }
        if (!isAnchorName(name)) {
          return
        }
        // `#name` is not in its own document, or it would have an id
        const target = file ? byLocation.get(locationOf(file, base)) : parts().find(_ => _.anchors.has(name))
        const place = target && (target.resources[0].anchors.get(name) ?? target.anchors.get(name))
        if (place) {
          take(node, place)
        }
      })
    }
  }

  const settleDynamic = dynamicScope(
    compiled,
    read,
    byLocation,
    once(() => (set ? overriders(set, loaded) : [])),
    options,
  )
  for (const {targets} of read) {
    for (const [id, target] of targets) {
      if ('document' in target) {
        places.set(id, target)
      } else {
        const place = settleDynamic(target)
        places.set(id, place)
        if (place?.document !== target.resource.document) {
          rebinds.add(id)
        }
        unsettled.set(id, target.node)
      }
    }
  }

  // The ref-parser has to go through all of these, wherever it goes itself. Those in other documents it
  // has to find there, for what is in them to be relative to the right one
  const root = loaded[0].root as JSONSchema
  const targets: Settled['targets'] = {}
  const pointers = new Map<unknown, Map<unknown, string>>()
  const asWritten = (value: unknown): unknown => {
    const id = isPlainObject(value) ? ((value as JSONSchema)[REFERENCE] as string | undefined) : undefined
    if (id === undefined) {
      return value
    }
    const {[REFERENCE]: _, ...others} = value as JSONSchema
    return {...(unsettled.get(id) ?? {$ref: texts.get(id)}), ...others}
  }
  const paths = reachable(loaded, places, options, asWritten)
  for (const [id, place] of places) {
    if (paths && !paths.has(id)) {
      continue
    }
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
        const known = pointers.get(other) ?? pointersIn(other)
        pointers.set(other, known)
        const pointer = known.get(valueAt(place))
        if (pointer !== undefined) {
          targets[id] = {$ref: `${place.document.path}#${pointer}`}
        }
        continue
      }
      other[TARGETS] ??= {}
      ;(other[TARGETS] as Record<string, unknown>)[id] = valueAt(place)
      targets[id] = {$ref: `${place.document.path}#/${TARGETS}/${id}`}
    }
  }
  const isRootRef = typeof root.$ref === 'string'
  if (Object.keys(targets).length && !isRootRef) {
    root[TARGETS] = targets
  }
  const refs = new Set<unknown>()
  eachObject(loaded[0].root, node => typeof node.$ref === 'string' && refs.add(node))
  return {
    compiled,
    places,
    twins: read.flatMap(({resources, rootTarget}) => {
      const [{place}, ...embedded] = resources
      const isEmbedded = embedded.some(_ => _.place.node === rootTarget?.node)
      return isEmbedded ? [[place.node as JSONSchema, rootTarget!.node as JSONSchema] as const] : []
    }),
    rebinds,
    unsettled,
    refs,
    texts,
    roots: new Set(loaded.map(_ => _.root)),
    isExcluded: id => !!options.excludedPathMatcher && !paths?.has(id),
    asWritten,
    path: loaded[0].path,
    pathOf: id => paths?.get(id) ?? `#${places.get(id)?.path ?? ''}`,
    targets,
    isRootRef,
    isAlone: loaded.length === 1,
  }
}

/**
 * The document being compiled, for the ref-parser to go through: with what it wouldn't come by, if that is not
 * in there yet
 */
export function withTargets(root: JSONSchema, {targets, isRootRef}: Settled): {[ROOT]: JSONSchema} | undefined {
  const whole = {[ROOT]: root, [TARGETS]: targets}
  return isRootRef && Object.keys(targets).length ? whole : undefined
}

/** A path from the root of a document, whether or not `withTargets` put the document in another object */
export function pathFromRoot(path: string): string {
  return path.replace(`#/${ROOT}`, '#')
}

/** The same for one that may go through this module's targets; undefined for what is only there for this module */
export function pathForCaller(path: string, {pathOf}: Settled): string | undefined {
  if (path.endsWith(`/${REFERENCE}`) || path.endsWith(`/${BESIDE}`)) {
    return undefined
  }
  const [before, after] = path.split(`#/${TARGETS}`)
  if (after === undefined) {
    return pathFromRoot(path)
  }
  const [, id, ...rest] = after.split('/')
  return id && [`${before}${pathOf(decodeURIComponent(id))}`, ...rest].join('/')
}

/** Whether a reference is one that step 3 made for the ref-parser, and no one's business */
export function isTargetsRef($ref: string): boolean {
  return $ref.includes(TARGETS)
}

interface Callbacks {
  /** Is told what took the place of a reference, and where */
  onDereference: ($ref: string, target: JSONSchema, holder: object, key: string) => void
  /** Is told of the copies made of schemas with keywords beside their reference */
  onCopy: (schema: object, copy: object) => void
  /** Is told what the root's own reference leads to, if it is no schema */
  rejectRoot: ($ref: string, target: unknown) => void
}

/**
 * Step 4
 * @returns `rebound`: what holds a dynamic reference that means something else here than in a document of its own
 */
export function connectReferences(
  root: JSONSchema,
  {compiled, places, twins, rebinds, unsettled, refs, texts, roots, targets, isExcluded, path, isAlone}: Settled,
  {onDereference, onCopy, rejectRoot}: Callbacks,
  {
    maxDepth = DEFAULT_MAX_DEPTH,
    circular,
    onCircular,
    mergeKeys = true,
    preservedProperties = [],
  }: DereferenceOptions = {},
): {rebound: Set<unknown>} {
  const results = new Map<object, unknown>()
  /** The references that became a schema of their own, not just what they lead to */
  const extended = new Set<unknown>()
  /** What was named after such a reference */
  const named = new Set<unknown>()
  const rebound = new Set<unknown>()
  /** What took the place of a reference */
  const referredTo = new Set<unknown>()
  const passed = new Set<unknown>()

  function targetOf(id: string): unknown {
    const place = places.get(id)
    if (!place) {
      return undefined
    }
    if (!place.holder && place.document === compiled) {
      return root
    }
    if (isExcluded(id)) {
      return undefined
    }
    // (where it is still what it was, the ref-parser didn't come by: it went through a copy)
    const value = place.holder && valueAt(place)
    return value === undefined || (isPlainObject(value) && typeof (value as JSONSchema).$ref === 'string')
      ? (targets[id] ?? value)
      : value
  }

  /** The schemas a combined one was made of, by number: what one says goes before what the next one does */
  const parts = new Map<object, number[]>()
  function partsOf(schema: object): number[] {
    const known = parts.get(schema) ?? [parts.size]
    parts.set(schema, known)
    return known
  }
  const madeFrom = (target: object, source: object) => [...new Set([...partsOf(source), ...partsOf(target)])]
  /** By those, as a recursive schema may combine the same ones again and again: what one says twice counts once */
  const combinations = (results = new Map<string, object>()): Merged => ({
    // One reference overrides another: what the other leads to has no say
    isOverridden: (target, source) => [target, source].every(_ => REFERENCE in _ || referredTo.has(_)),
    get: (target, source) => results.get(madeFrom(target, source).join()),
    set(target, source, result) {
      const made = madeFrom(target, source)
      if (made.length > maxDepth) {
        throw tooDeep(maxDepth, `#/${trail.join('/')}`)
      }
      results.set(made.join(), result)
      parts.set(result, made)
      for (const _ of [target, source]) {
        onCopy(_, result)
        if (refs.has(_)) {
          refs.add(result)
        }
      }
    },
  })
  /** References with what they lead to, and what is within those, which may be a reference itself */
  const [combined, merged] = [combinations(), combinations()]
  const trail: string[] = []

  /** A schema with what it refers to, as the ref-parser combines them: what both have an object for is merged */
  function combine(schema: JSONSchema, by: JSONSchema): JSONSchema {
    const target = by === root ? (rootTarget ?? root) : by // (without what the root has to say about itself)
    const siblings = Object.keys(schema).filter(_ => _ !== REFERENCE && _ !== '$ref')
    if (siblings.every(_ => IGNORED.has(_) || isSame(schema[_], target[_]))) {
      return target
    }
    const before = combined.get(target, schema)
    if (before) {
      return before
    }
    const result: JSONSchema = {}
    for (const key of siblings) {
      Object.defineProperty(result, key, {value: schema[key], writable: true, enumerable: true, configurable: true})
    }
    // (a `tsType` is not the target's type, so doesn't go by its name)
    const {title, $id, id, ...unnamed} = target
    overlay(result, 'tsType' in schema ? unnamed : target)
    combined.set(target, schema, result)
    for (const key of siblings) {
      const isMerged = mergeKeys && !preservedProperties.includes(key)
      if (isMerged && target[key] && schema[key] && typeof schema[key] === 'object') {
        result[key] = deepMerge(target[key], schema[key], merged)
      }
    }
    return result
  }

  /** What a schema that is or has one of the references becomes */
  function settle(node: JSONSchema): unknown {
    if (results.has(node)) {
      return results.get(node)
    }
    const id = node[REFERENCE] as string
    if (isAlias(node, id)) {
      // Of nothing but itself: as with a pointer, the parser says so if it is used
      delete node[REFERENCE]
      node.$ref = texts.get(id)
      results.set(node, node)
      return node
    }
    const target = unsettled.has(id) && isCircular(node) ? undefined : targetOf(id)
    results.set(node, node) // (while this is going on)
    // (a reference that has been settled is not one any more, but what became of it is what this leads to)
    const isReference = isPlainObject(target) && (REFERENCE in (target as object) || results.has(target as object))
    const value = isReference ? settle(target as JSONSchema) : target
    // (`node` keeps the reference, for what it may be merged into before it is replaced itself)
    const siblings = Object.keys(node).filter(_ => !IGNORED.has(_))
    let result: unknown = value
    if (value === undefined) {
      delete node[REFERENCE]
      // Anything, or what it says besides; or one that the caller wants nothing done with
      result = Object.assign(node, unsettled.get(id) ?? {$ref: texts.get(id)})
    } else if (isPlainObject(value) && roots.has(node)) {
      // As in the output for that file itself, see `standsFor`
      const isItsOwn = places.get(id)!.document.resources[0].place.node === node
      if (isItsOwn ? !standsFor(node, value as JSONSchema) : siblings.some(_ => hasSay(_) || NAMES.has(_))) {
        result = {...combine(node, value as JSONSchema)}
        extended.add(node)
        copySource(node, result as JSONSchema) // (for the files that import it)
      }
    } else if (isPlainObject(value) && !siblings.every(_ => isSame(node[_], (value as JSONSchema)[_]))) {
      result = combine(node, value as JSONSchema)
      extended.add(node)
    }
    results.set(node, result)
    return result
  }

  /** What becomes of a `$ref` that the ref-parser left: it does in a copy it made, of a schema that it had begun with */
  function settleRest(node: JSONSchema): unknown {
    const $ref = typeof node.$ref === 'string' ? (node.$ref = pathFromRoot(node.$ref)) : undefined
    if ($ref === undefined || !/^#($|\/)/.test($ref) || !(isAlone || refs.has(node))) {
      return node
    }
    if (!results.has(node)) {
      const target = $ref === '#' ? root : inDocumentPointerValue(root, $ref)
      results.set(
        node,
        target === undefined ? node : isPlainObject(target) ? combine(node, target as JSONSchema) : target,
      )
    }
    return results.get(node)
  }

  /** What the root is, but for what it has to say about itself */
  let rootTarget: JSONSchema | undefined
  /** Makes the root and a schema one type, not two */
  function standFor(schema: JSONSchema): void {
    rootTarget ??= {}
    results.set(schema, root)
    copySource(schema, root) // (for the files that import it)
  }

  /** Whether a `$ref` leads back to itself by way of others alone */
  function isAlias(node: JSONSchema, id: string): boolean {
    const passed = new Set<unknown>()
    let next: string | undefined = id
    while (next !== undefined && texts.has(next)) {
      const target = targetOf(next)
      if (target === node) {
        return true
      }
      if (!isPlainObject(target) || passed.has(target)) {
        return false
      }
      passed.add(target)
      next = referenceOf(target as JSONSchema)
    }
    return false
  }

  /** Where that is which a reference leads to, by way of others that are nothing but a reference */
  function nameOf(id: string): Place | undefined {
    const passed = new Set<unknown>()
    let place = places.get(id)
    while (place && !passed.has(place.node) && isPlainObject(place.node) && !extended.has(place.node)) {
      passed.add(place.node)
      const next = (place.node as JSONSchema)[REFERENCE] as string | undefined
      if (next === undefined) {
        break
      }
      place = places.get(next)
    }
    return place
  }

  /** The id of the reference a schema is, if it hasn't been settled */
  function referenceOf(node: JSONSchema): string | undefined {
    return results.has(node) ? undefined : (node[REFERENCE] as string | undefined)
  }

  /** What a type for a schema would be an alias of, or a union or an intersection of */
  function madeOf(node: unknown): unknown[] {
    if (!isPlainObject(node)) {
      return []
    }
    const {allOf, anyOf, oneOf} = node as JSONSchema
    const id = referenceOf(node as JSONSchema)
    const members: unknown[] = [allOf, anyOf, oneOf].flatMap(_ => (Array.isArray(_) ? _ : []))
    return id === undefined ? members : [targetOf(id), ...members]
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

  if (typeof root.$ref === 'string') {
    root.$ref = pathFromRoot(root.$ref)
  }
  while (typeof root[REFERENCE] === 'string') {
    // As the prenormalizer does for a pointer
    const id = root[REFERENCE]
    const target = targetOf(id)
    delete root[REFERENCE]
    if (texts.has(id) && (target === root || passed.has(target))) {
      root.$ref = texts.get(id) // to nothing but itself: the parser says so
      break
    }
    if (isPlainObject(target) && target !== root && !passed.has(target)) {
      passed.add(target)
      const schema = target as JSONSchema
      if (standsFor(root, schema)) {
        standFor(schema)
      }
      overlay(root, schema)
      if (rootTarget) {
        delete overlay(rootTarget, schema)[REFERENCE]
      }
    } else if (typeof target === 'boolean') {
      root.allOf = [...(Array.isArray(root.allOf) ? root.allOf : []), target as unknown as JSONSchema]
    } else if (target !== undefined && !isPlainObject(target)) {
      rejectRoot(String(compiled?.rootRef), target)
    }
  }
  // Or the prenormalizer did
  for (const [other, twin] of twins) {
    if (!results.has(twin) && !results.has(other) && standsFor(other, twin)) {
      if (other === compiled?.resources[0].place.node) {
        standFor(twin)
        rootTarget = twin
      } else {
        results.set(other, twin)
      }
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
      trail.push(key)
      let value = holder[key]
      const passed = new Set<unknown>()
      while (value && isPlainObject(value) && !passed.has(value)) {
        passed.add(value)
        const {[REFERENCE]: id, $ref} = value as JSONSchema
        if (rebinds.has(id as string)) {
          rebound.add(holder)
        }
        holder[key] = id === undefined && !results.has(value) ? settleRest(value) : settle(value as JSONSchema)
        // (a copy goes by the name that is written, as the ref-parser's do)
        const isCopy = extended.has(value)
        const place = isCopy ? places.get(id as string) : nameOf(id as string)
        const isOwn = place && extended.has(place.node)
        if (
          place &&
          (isOwn || (isCopy && !named.has(holder[key])) || !(named.has(holder[key]) || hasOwn(place.node, '$ref')))
        ) {
          const {document, path} = place
          const file = document === compiled || document.path === undefined ? '' : document.path
          // (spelled as in the `$ref`, if that is a path)
          const [, fragment] = splitRef(place === places.get(id as string) ? (texts.get(id as string) ?? '') : '')
          const pointer = fragment.startsWith('/') ? fragment : path
          onDereference(pointer || !file ? `${file}#${pointer}` : file, holder[key] as JSONSchema, holder, key)
          if (isOwn) {
            named.add(holder[key])
          }
        } else if (place && !isPlainObject(holder[key])) {
          onDereference(texts.get(id as string) ?? `#${place.path}`, holder[key] as JSONSchema, holder, key) // to be rejected
        } else if ($ref !== undefined && holder[key] !== value) {
          onDereference($ref, holder[key] as JSONSchema, holder, key)
        }
        value = holder[key]
        referredTo.add(value)
      }
      visit(holder[key])
      trail.pop()
    }
  }
  visit(root)
  unify(root, parts)
  if (texts.size || unsettled.size) {
    findCircular(root, `${path ?? ''}#`, path => {
      onCircular?.(path)
      if (circular === false) {
        throw new ReferenceError(`Circular $ref pointer found at ${path}`)
      }
    })
  }
  return {rebound}
}

/** For the caller's `circular: false` and `onCircular`: the ref-parser sees to those for the references it gets to see */
function findCircular(root: unknown, from: string, report: (path: string) => void): void {
  const seen = new Set<unknown>()
  const within = new Set<unknown>()
  const visit = (node: unknown, path: string) => {
    if (within.has(node)) {
      report(path)
    }
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return
    }
    seen.add(node)
    within.add(node)
    for (const [key, value] of Object.entries(node)) {
      // (the root may stand for one of its definitions)
      if (node !== root || !HOLDS_DEFINITIONS.has(key)) {
        visit(value, `${path}/${escapeSegment(key)}`)
      }
    }
    within.delete(node)
  }
  visit(root, from)
}

/**
 * Whether a root and the schema that its `$ref` leads to are one type: they have the same name, and the root adds
 * nothing. (Otherwise there are two, as the definition is one that others may refer to by its own name)
 */
function standsFor(root: JSONSchema, target: JSONSchema): boolean {
  const name = target.title ?? target.$id ?? target.id
  return (
    typeof name === 'string' &&
    toSafeString(name) === toSafeString(String(root.title ?? target.title ?? root.$id ?? root.id ?? name)) &&
    Object.keys(root).every(_ => !hasSay(_) || isSame(root[_], target[_]))
  )
}

/** Keywords that change what a type is called, or its comment, but not what it is */
const NAMES = new Set(['title', '$id', 'id', 'description', 'deprecated'])

/** Keys that are this library's own, or only say how to refer to a schema */
const IGNORED = new Set([REFERENCE, TAG, REF, '$anchor', '$dynamicAnchor'])

/** Whether a keyword makes a schema any different from the one that a `$ref` beside it leads to */
function hasSay(key: string): boolean {
  return (TYPE_RELEVANT_KEYWORDS.has(key) && key !== '$id' && key !== 'id') || key === 'unevaluatedProperties'
}

const HOLDS_DEFINITIONS = new Set(['$defs', 'definitions'])

/** Two spellings of one keyword, which can't both be in a schema */
const SPELLINGS = new Map([
  ['$defs', 'definitions'],
  ['definitions', '$defs'],
  ['$id', 'id'],
  ['id', '$id'],
])

/** Lets a schema go by where another one was written */
function copySource(from: JSONSchema, to: JSONSchema): void {
  const value = (from as LinkedJSONSchema)[Source]
  if (value) {
    Object.defineProperty(to, Source, {value, configurable: true})
  }
}

/** Adds to a schema what `target` says that it doesn't */
function overlay(schema: JSONSchema, target: JSONSchema): JSONSchema {
  for (const key of Object.keys(target)) {
    if (!hasOwn(schema, key) && !hasOwn(schema, SPELLINGS.get(key) ?? key)) {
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

/** The same for what may be a schema: not for the data in `const`, `default` and such */
function eachSchema(root: unknown, callback: (node: JSONSchema, kind: 'schema' | 'map' | 'other') => void): void {
  const seen = new Set<unknown>()
  // (as in `readDocument`: `other` is what is under a key that means nothing to JSON Schema)
  const visit = (node: unknown, kind: 'schema' | 'map' | 'other') => {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return
    }
    seen.add(node)
    if (Array.isArray(node)) {
      node.forEach(_ => visit(_, kind))
      return
    }
    callback(node as JSONSchema, kind) // (one that stands in for a map, too)
    for (const [key, value] of Object.entries(node)) {
      if (kind === 'map') {
        visit(value, 'schema')
      } else if (kind === 'other' || !JSON_DATA_KEYWORDS.has(key) || isListRef(key, value)) {
        const holds = kind === 'schema' ? HOLDS.get(key) : key === 'schemas' ? 'schemaMap' : undefined // (OpenAPI's)
        visit(value, holds === 'schemaMap' ? 'map' : holds === undefined ? 'other' : 'schema')
      }
    }
  }
  visit(root, 'schema')
}

function findSchema(root: unknown, isIt: (node: JSONSchema) => boolean): JSONSchema | undefined {
  let found: JSONSchema | undefined
  eachSchema(root, node => {
    found ??= isIt(node) ? node : undefined
  })
  return found
}

/** Whether a value is a `$ref` in place of the list of an `enum`, which is no data of its own */
function isListRef(key: string, value: unknown): boolean {
  return key === 'enum' && isPlainObject(value) && typeof (value as JSONSchema).$ref === 'string'
}

/**
 * Which references the document being compiled leads to: what others have to do with is not to be
 * looked into, as something may be wrong with it
 * @returns by id, how one gets there from the root; undefined if it leads to all
 */
function reachable(
  loaded: Array<{path?: string; root: unknown}>,
  places: Settled['places'],
  options: DereferenceOptions,
  asWritten: (value: unknown) => unknown,
): Map<string | undefined, string> | undefined {
  const {excludedPathMatcher} = options
  if (loaded.length === 1 && !excludedPathMatcher) {
    return undefined
  }
  const paths = new Map<string | undefined, string>()
  const byLocation = new Map(loaded.map(_ => [locationOf(_.path ?? ''), _]))
  const seen = new Set<unknown>()
  /** @param from how one gets there from the root, which is what the ref-parser tells the caller's matcher */
  const visit = (node: unknown, path: string | undefined, from: string) => {
    if (!node || typeof node !== 'object' || seen.has(node) || excludedPathMatcher?.(from, asWritten(node))) {
      return
    }
    seen.add(node)
    const {$ref, [REFERENCE]: id, [BESIDE]: beside} = node as JSONSchema
    for (const _ of [id, beside] as Array<string | undefined>) {
      const place = places.get(_!)
      paths.set(_, paths.get(_) ?? from)
      visit(place?.node, place?.document.path, from)
    }
    if (typeof $ref === 'string') {
      const [file, pointer] = splitRef($ref)
      const target = byLocation.get(file ? locationOf(file, baseOf(path, options)) : locationOf(path ?? ''))
      // (all of it, where the pointer goes through another reference)
      visit((pointer && inDocumentPointerValue(target?.root, `#${pointer}`)) || target?.root, target?.path, from)
    }
    for (const [key, value] of Object.entries(node)) {
      visit(value, path, `${from}/${escapeSegment(key)}`)
    }
  }
  visit(loaded[0].root, loaded[0].path, '#')
  return paths
}

/**
 * Has one schema wherever there are several that say the same, or they would be a type each: a recursive
 * schema that is combined with itself is often what it was
 * @param parts by schema, what it was made of; one that was made of nothing else stays
 */
function unify(root: unknown, parts: ReadonlyMap<object, number[]>): void {
  const same = new Map<unknown, object>()
  const byName = new Map<unknown, JSONSchema[]>()
  for (const [schema, made] of parts as ReadonlyMap<JSONSchema, number[]>) {
    const name = schema.title ?? schema.$id ?? made[made.length - 1]
    const namesakes = byName.get(name) ?? []
    byName.set(name, namesakes)
    namesakes.push(schema)
  }
  for (const schemas of byName.values()) {
    const different: object[] = []
    for (const schema of schemas) {
      const known = parts.get(schema)!.length > 1 && different.find(_ => isSame(schema, _))
      if (known) {
        same.set(schema, known)
      } else {
        different.push(schema)
      }
    }
  }
  if (!same.size) {
    return
  }
  const seen = new Set<unknown>()
  const visit = (node: unknown) => {
    if (node && typeof node === 'object' && !seen.has(node)) {
      seen.add(node)
      for (const [key, value] of Object.entries(node)) {
        const known = same.get(value) ?? (value as unknown)
        if (known !== value) {
          ;(node as Record<string, unknown>)[key] = known
        }
        visit(known)
      }
    }
  }
  visit(root)
}

/** Whether two values say the same, as far as one can see from either, also if they lead back to themselves */
function isSame(
  a: unknown,
  b: unknown,
  isSameValue = (a: unknown, b: unknown) => a === b,
  assumed = new Map<unknown, Set<unknown>>(),
): boolean {
  if (a === b || !a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return isSameValue(a, b)
  }
  if (![a, b].every(_ => Array.isArray(_) || isPlainObject(_))) {
    return isDeepStrictEqual(a, b) // dates, in YAML
  }
  const others = assumed.get(a) ?? new Set()
  if (others.has(b)) {
    return true
  }
  assumed.set(a, others.add(b))
  const keys = Object.keys(a)
  return (
    Array.isArray(a) === Array.isArray(b) &&
    keys.length === Object.keys(b).length &&
    keys.every(
      _ =>
        hasOwn(b, _) &&
        isSame((a as Record<string, unknown>)[_], (b as Record<string, unknown>)[_], isSameValue, assumed),
    )
  )
}

function pointerSegment(key: string): string {
  return encodeURIComponent(escapeSegment(key))
}

/** The same with nothing encoded, as in the paths that the ref-parser tells the caller's callbacks */
function escapeSegment(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1')
}

/** The JSON Pointers that lead to what is in a document from its root */
function pointersIn(root: unknown): Map<unknown, string> {
  const pointers = new Map<unknown, string>()
  const visit = (node: unknown, pointer: string) => {
    if (node && typeof node === 'object' && !pointers.has(node)) {
      pointers.set(node, pointer)
      for (const [key, child] of Object.entries(node)) {
        visit(child, `${pointer}/${pointerSegment(key)}`)
      }
    }
  }
  visit(root, '')
  return pointers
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
    texts: new Map(),
  }
  const {definitions, $defs}: JSONSchema = Array.isArray(root) ? {} : root
  const refs: Place[] = []
  /** What was read, and whether as a schema */
  const seen = new Map<unknown, boolean>()
  /** What was read in one resource, and is in another as well */
  const shared: Array<{place: Place; outer: Resource; resource: Resource; known: boolean}> = []
  /** The root, if it is no schema but holds some by name, and what in there does the same */
  const groups = new Set<unknown>(isGroup(root) ? [root] : [])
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
    const names = {...schema, ...forgotten.get(schema)}
    const id = names.$id ?? (draft.hasLegacyId ? names.id : undefined)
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
        resource = {document, place, uri, outer, id: file, anchors: new Map(), dynamicAnchors: new Map(), draft}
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
    const {$anchor, $dynamicAnchor} = names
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
      document.dynamicRefs.push({node: schema, resource, path: place.path, isInSchema: true})
    }

    for (const key of Object.keys(schema)) {
      const value: unknown = schema[key]
      if (!value || typeof value !== 'object') {
        continue
      }
      const inner = below(place, key)
      if (known && JSON_DATA_KEYWORDS.has(key)) {
        if (isListRef(key, value) && enter(inner, resource, resource, false)) {
          refs.push(inner)
        }
        continue
      }
      const holds = known ? HOLDS.get(key) : undefined
      const isNamed = known && groups.has(schema)
      if (holds === 'schemaMap') {
        visitMap(inner, resource)
      } else if (known && !place.holder && key === 'components' && isPlainObject((value as JSONSchema).schemas)) {
        // OpenAPI keeps its definitions here
        visitMap(below(inner, 'schemas'), resource)
        visitSchema(inner, resource, false)
      } else {
        if (isNamed && isGroup(value)) {
          groups.add(value)
        }
        visitSchema(inner, resource, holds !== undefined || isNamed)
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
  let hasLegacyId = true
  eachSchema(root, (node, kind) => {
    hasLegacyId &&= kind !== 'schema' || !Object.keys(node).some(_ => NEWER_THAN_DRAFT_4.has(_))
  })
  const draft: Draft = {refOverridesSiblings: definitions !== undefined && $defs === undefined, hasLegacyId}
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
  // What is data is a schema after all if a pointer leads to it, as some do with `examples`. (`refs` grows as it goes)
  const readTarget = ($ref: unknown, resource: Resource) => {
    if (typeof $ref === 'string' && splitRef($ref)[1].startsWith('/')) {
      const place = resolve($ref, resource)
      if (place && typeof place.node === 'object' && !seen.get(place.node)) {
        visitSchema(place, document.resourceOf.get(place.node) ?? whole, true)
      }
    }
  }
  // (and until there is nothing new: a schema may have an `$id` that a reference before it goes by)
  for (let size = -1; size < document.resources.length + refs.length + document.dynamicRefs.length;) {
    size = document.resources.length + refs.length + document.dynamicRefs.length
    for (const {node} of refs) {
      readTarget((node as JSONSchema).$ref, document.resourceOf.get(node) ?? whole)
    }
    for (const {node, resource} of document.dynamicRefs) {
      readTarget(node.$dynamicRef, resource)
    }
  }

  // Something shared by two resources is two things if a reference in it is relative to them
  for (const {place, outer, resource, known} of shared) {
    const own = document.resourceOf.get(place.node)!
    let differs = false
    let isInItself = false
    const within = new Set<Resource>()
    eachObject(place.node, node => {
      const nested = document.resourceOf.get(node)
      if (nested && nested !== own && nested.place.node === node) {
        within.add(nested)
      }
    })
    /** The URI that an embedded schema has in the other resource */
    const uriThere = (_: Resource): string | undefined =>
      _ === own ? resource.uri : within.has(_) && _.outer ? resolveUri(_.id!, uriThere(_.outer) ?? NO_BASE) : _.uri
    eachObject(place.node, node => {
      isInItself ||= Object.values(node).some(
        _ => _ === place.node || (Array.isArray(_) && _.flat(Infinity).includes(place.node)),
      )
      const {$ref, $dynamicRef, $recursiveRef} = node
      const nested = document.resourceOf.get(node)
      if (nested === own) {
        differs ||=
          typeof $recursiveRef === 'string' ||
          [$ref, $dynamicRef].some(_ => typeof _ === 'string' && resolve(_, own)?.node !== resolve(_, resource)?.node)
      } else if (nested && !within.has(nested)) {
        // (something shared within what is shared, that was read elsewhere first)
        differs ||= [$ref, $dynamicRef].some(
          _ => typeof _ === 'string' && resolve(_, nested)?.node !== resolve(_, resource)?.node,
        )
      } else if (nested) {
        for (const _ of [$ref, $dynamicRef]) {
          const [file] = typeof _ === 'string' ? splitRef(_) : ['']
          const target = file ? resourceNamed(file, nested) : undefined
          const uri = file ? resolveUri(file, uriThere(nested) ?? NO_BASE) : undefined
          differs ||= target && within.has(target) ? uriThere(target) !== uri : target !== document.byUri.get(uri!)
        }
      }
    })
    if (differs && !isInItself) {
      place.holder![place.key] = place.node = cloneDeepPlain(place.node)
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
    isInSchema: seen.get(node)!,
  }))
  return document
}

/** Whether something is a file of schemas by name, `{Address: {...}, Person: {...}}`, not a schema: it has no keywords */
function isGroup(node: unknown): boolean {
  return (
    isPlainObject(node) &&
    !Object.entries(node as object).some(
      ([key, value]) =>
        HOLDS.has(key) ||
        JSON_DATA_KEYWORDS.has(key) ||
        // (or a name that is spelled like one)
        (!isPlainObject(value) && (VALIDATION_KEYWORDS.has(key) || NOT_IN_GROUPS.has(key))),
    )
  )
}

function draftOf($schema: string): Draft {
  return {refOverridesSiblings: REF_OVERRIDES_SIBLINGS.test($schema), hasLegacyId: LEGACY_ID.test($schema)}
}

/** The place under a key of what is at a place */
function below({document, node, path}: Place, key: string): Place {
  const holder = node as Record<string, unknown>
  return {document, node: holder[key], holder, key, path: `${path}/${escapeSegment(key)}`}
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
  const place = placeOf({node, resource, path}, followed)
  if (!place || file || isAnchorName(fragment)) {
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

/** Where a `$ref` leads within its document, whether or not the ref-parser would find that */
function placeOf(
  {node, resource, path}: Pick<Reference, 'node' | 'resource' | 'path'>,
  followed?: Set<unknown>,
): Place | undefined {
  const fragment = splitRef(node.$ref!)[1]
  const place = resolve(node.$ref!, resource, followed)
  if (!place || (place.node === node && !isAnchorName(fragment))) {
    return undefined // (`{$id: 'address.json', $ref: 'address.json'}`: the file of that name, not itself)
  }
  if (!fragment && path.startsWith(place.path) && MEMBER.test(path.slice(place.path.length))) {
    // `{$id: 'Parent', anyOf: [{$ref: '#'}]}`: not a union that has itself for a member, but the document;
    // or, with 'Parent' for the `$ref`, the file of that name
    return undefined
  }
  return place
}

/** The path from a schema to what is a part of it wherever it is used, not of a property or item of it */
const MEMBER = /^(?:\/(?:allOf|anyOf|oneOf)\/\d+)+$/

/** Where a `$ref` in a resource leads within its document */
function resolve(
  $ref: string,
  resource: Resource,
  followed = new Set<unknown>(),
  within?: ReadonlySet<unknown>,
): Place | undefined {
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
  return walk(target, fragment, followed, within) ?? (file ? undefined : walk(document.resources[0], fragment))
}

/** The resource a reference's URI names, if it is one of its own document's */
function resourceNamed(file: string, {document, uri}: Resource): Resource | undefined {
  const resolved = resolveUri(file, uri)
  return resolved === undefined ? undefined : document.byUri.get(resolved)
}

/** The place a pointer leads to from a resource: through any `$ref` on the way, if given a set to note those in */
function walk(
  {place, document}: Resource,
  pointer: string,
  followed?: Set<unknown>,
  within: ReadonlySet<unknown> = new Set(),
): Place | undefined {
  let current = place
  for (const segment of pointer.split('/').slice(1)) {
    const key = decodeSegment(segment)
    // The references that led to one place: again to one of those is a loop, but not from further down the pointer
    const passed = new Set(within)
    while (!hasOwn(current.node, key)) {
      const {node} = current
      const {$ref, [REFERENCE]: id} = (isPlainObject(node) ? node : {}) as JSONSchema
      const hidden = document.targets.get(id as string)
      if (followed && !passed.has(node) && hidden && 'document' in hidden) {
        followed.add(node)
        passed.add(node)
        current = hidden
        continue
      }
      const resource = document.resourceOf.get(node)
      if (!followed || passed.has(node) || typeof $ref !== 'string' || !resource) {
        return undefined
      }
      followed.add(node)
      passed.add(node)
      const next = resolve($ref, resource, followed, passed)
      if (!next) {
        return undefined
      }
      current = next
    }
    current = below(current, key)
  }
  return current
}

/**
 * Follows references through all documents, once each has been read
 */
function follower(
  loaded: Array<{path?: string; root: unknown}>,
  byLocation: ReadonlyMap<string, Document>,
  places: ReadonlyMap<string, Place | undefined>,
  options: DereferenceOptions,
): {
  documentAt: (location: string) => Document | undefined
  follow: (reference: string, path: string | undefined) => Place | undefined
} {
  const roots = new Map(loaded.map(({root, path}) => [locationOf(path!), {root, path}]))
  /** For a document that has nothing for this module to do, so wasn't read by it */
  const others = new Map<unknown, Document>()
  const documentAt = (location: string): Document | undefined => {
    const known = byLocation.get(location)
    const {root, path} = roots.get(location) ?? {}
    if (known || !root || typeof root !== 'object') {
      return known
    }
    const document = others.get(root) ?? readDocument(root)
    document.path = path
    others.set(root, document)
    return document
  }
  const visit = ($ref: string, from: string | undefined, within: ReadonlySet<unknown>): Place | undefined => {
    const [file, pointer] = splitRef($ref)
    const document = documentAt(file ? locationOf(file, baseOf(from, options)) : locationOf(from!))
    if (!document) {
      return undefined
    }
    const [{place: root, anchors}] = document.resources
    if (isAnchorName(pointer)) {
      return anchors.get(pointer) ?? document.anchors.get(pointer)
    }
    let place: Place | undefined = root
    for (const segment of pointer.split('/').slice(1)) {
      const key = decodeSegment(segment)
      const passed = new Set(within) // as in `walk`
      while (place && !hasOwn(place.node, key)) {
        const {node, document}: Place = place
        const {$ref, [REFERENCE]: id} = (isPlainObject(node) ? node : {}) as JSONSchema
        if (passed.has(node)) {
          return undefined
        }
        passed.add(node)
        if (typeof id === 'string') {
          const target: Place | Reference | undefined = places.get(id) ?? document.targets.get(id)
          place = target && 'document' in target ? target : undefined
        } else {
          place = typeof $ref === 'string' ? visit($ref, document.path, passed) : undefined
        }
      }
      if (!place) {
        return undefined
      }
      place = below(place, key)
    }
    return place
  }
  return {documentAt, follow: (reference, from) => visit(reference, from, new Set())}
}

/**
 * The text of the files compiled together with this one that may be the outermost schema for a reference in the
 * loaded ones: those that lead to one of these, and what is loaded already if it leads back to this one
 */
function overriders(
  {files: contents}: {files: ReadonlyMap<string, unknown>},
  loaded: Array<{path?: string}>,
): string[] {
  const files = new Map([...contents].map(([file, text]) => [file, String(text)]))
  const inPlay = loaded.map(_ => fileKey(_.path!))
  const isAmong = (paths: string[], file: string) =>
    paths.includes(file.replace(/\\/g, '/')) || paths.includes(fileKey(file)) // (a path can have a `%20` of its own)
  const others = [...files].filter(([file]) => !isAmong(inPlay, file))
  const back = [...files].filter(([file]) => !isAmong(inPlay.slice(0, 1), file))
  const inSet = new Set([...files.keys()].map(_ => basename(fileKey(_))))
  return [...leadingTo(inPlay, others, inSet), ...leadingTo(inPlay.slice(0, 1), back, inSet)]
}

/** The texts of the files that may lead to one of `paths`, judging by the names in them */
function leadingTo(paths: string[], files: Array<[file: string, text: string]>, inSet: Set<string>): string[] {
  const names = paths.map(_ => basename(_))
  const texts: string[] = []
  const rest = new Map(files)
  const add = (file: string, text: string) => {
    rest.delete(file)
    texts.push(text)
    names.push(basename(file))
  }
  // One that leads to a file outside the set may lead anywhere from there
  for (const [file, text] of rest) {
    const $refs = [...text.matchAll(/\$(?:ref|dynamicRef)["']?\s*:\s*["']?([^"'#\s]+)/g)].map(_ => _[1])
    if ($refs.map(_ => basename(fileKey(_))).some(_ => !inSet.has(_) && !names.includes(_))) {
      add(file, text)
    }
  }
  for (const name of names) {
    // (grows as it goes: what leads to one of those may be led to in turn)
    for (const [file, text] of rest) {
      if (text.includes(name) || text.includes(encodeURI(name)) || text.includes(encodeURIComponent(name))) {
        add(file, text)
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
  byLocation: ReadonlyMap<string, Document>,
  others: () => string[],
  options: DereferenceOptions,
): (reference: Reference) => Place | undefined {
  const outermost = compiled?.resources[0]
  const resources = read.flatMap(_ => _.resources)

  function choose(has: (_: Resource) => Place | undefined, keyword: string, value: string): Place | undefined {
    const declaration = new RegExp(
      `\\${keyword}["']?\\s*:\\s*["']?${value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}(?![-\\w.])`,
    )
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
    const location = locationOf(file, baseOf(resource.document.path, options))
    const target = file ? (resourceNamed(file, resource) ?? byLocation.get(location)?.resources[0]) : resource
    return target?.dynamicAnchors.has(name)
      ? choose(_ => _.dynamicAnchors.get(name), '$dynamicAnchor', name)
      : target?.anchors.get(name)
  }
}

/** Whether two places are one, in a document read twice: the one being compiled, if another file refers to it */
function isSameFile(a: Place, b: Place): boolean {
  return a.path === b.path && isSameDocument(a.document.resources[0].place.node, b.document.resources[0].place.node)
}

/** Whether two documents say the same, whichever ids their references got */
export function isSameDocument(a: unknown, b: unknown): boolean {
  const [inA, inB] = [a, b].map(referencesIn)
  const isId = (_: unknown): _ is string => typeof _ === 'string' && isReferenceId(_)
  return isSame(a, b, (x, y) => x === y || (isId(x) && isId(y) && isSame(inA.written(x), inB.written(y))))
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

/** A function that does its work the first time only */
function once<T>(work: () => T): () => T {
  let result: {value: T} | undefined
  return () => (result ??= {value: work()}).value
}
