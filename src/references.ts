import {messageOf, toPath} from './files'
import {path as nodePath} from './node'
import {
  JSON_DATA_KEYWORDS,
  KEYWORDS,
  NAME_MAPS,
  SCHEMA_HOLDING_KEYWORDS,
  SCHEMA_LIST_KEYWORDS,
  TYPE_RELEVANT_KEYWORDS,
} from './keywords'
import {type ApiKind, isApiKind, isDescribing, isOpenAPI, kindIn, mergeMarks} from './openapi'
import {carryDefaults} from './defaults'
import {isDeepEqual} from './objects'
import {
  decodePercent,
  decodeSegment,
  encodeSegment,
  inDocumentPointerValue,
  locationOf,
  splitRef,
  toShown,
} from './pointer'
import {copyNameForId, GivenName, giveName, JSONSchema, LinkedJSONSchema, Source, Unresolved} from './types/JSONSchema'
import {allInOrder, hasOwn, isOpaque, isPlainObject, leadsToDefinition, RefError, toSafeString} from './utils'

/*
 * Every `$ref` goes through here, in two steps, with the prenormalizer in between:
 *
 * 1. `linkReferences` reads the files, and finds the schema that each reference leads to, as an object. It does
 *    so while the documents are as they were written, since a JSON Pointer or an `$id` only means something there.
 * 2. `inlineReferences` puts those objects in place of the references, wherever these are by then.
 *
 * What a reference can be, and what it is relative to:
 *
 * - `$id`: https://json-schema.org/draft/2020-12/json-schema-core#id-keyword
 *   (draft 4 `id`: https://json-schema.org/draft-04/json-schema-core#rfc.section.7.2)
 * - `$anchor`: https://json-schema.org/draft/2020-12/json-schema-core#anchor
 *   (draft 7 `$id: "#name"`: https://json-schema.org/draft-07/json-schema-core#rfc.section.8.2.3)
 * - `$ref`: https://json-schema.org/draft/2020-12/json-schema-core#ref
 * - `$dynamicRef`: https://json-schema.org/draft/2020-12/json-schema-core#dynamic-ref
 * - `$recursiveRef`: https://json-schema.org/draft/2019-09/json-schema-core#recursive-ref
 *
 * Two differences from the specification are on purpose. A relative `$ref` that matches no `$id` in its document
 * is a file next to that document, and a URL under the `$id` only if there is no such file. And a name or pointer that
 * isn't in its own `$id`'s schema is looked up in the whole document, because many schemas use `$id` as a plain name.
 */

/** A document, or a schema in it that has an `$id`: what a `#` in a reference is relative to */
export interface Resource {
  document: Document
  node: unknown
  uri: string
  /** `$anchor`s and `$dynamicAnchor`s by name */
  anchors: Map<string, object>
  dynamicAnchors: Map<string, object>
  /** What the paths in it that were followed lead to: large schemas have many references to each definition */
  targets: Map<string, Target>
  /** The draft that it is written for */
  draft: Draft
}

export interface Document {
  root: unknown
  /** Its URL */
  location: string
  /** The document itself first */
  resources: Resource[]
  byUri: Map<string, Resource>
  byNode: Map<unknown, Resource>
  /** Those of all its resources */
  anchors: Map<string, object>
  /** What has an `$id` under an unknown keyword, such as OpenAPI's `components`: a schema if a reference leads there */
  unknownIds: Map<string, object>
  /** Whether a type in it depends on the document being compiled, by a `$dynamicRef` */
  isContextual: boolean
  /** Whether it is the document being compiled, or says the same */
  isMain: boolean
  /** Whether it is an OpenAPI document, or one of the files of one, which don't say so themselves */
  isOfApi: boolean
}

/** What is expected somewhere: a schema (or a list of them), a map of them, or anything, under an unknown keyword */
export type Kind = 'schema' | 'map' | 'unknown' | 'data' | ApiKind

export interface Reference {
  /** As it was written */
  $ref: string
  resource: Resource
  kind: Kind
  target?: Target
  /** Why there is no target */
  error?: Error
  /** Whether that only matters if the reference is used */
  isLazy?: boolean
  /** Of a dynamic reference: what it was, and what that leads to if nothing is dynamic. `$ref` is what we made of it */
  written?: {keyword: '$dynamicRef' | '$recursiveRef'; $ref: string; target?: Target}
}

/** Where a node is: what holds it (none for a document), by which key; and what `visit` found it to be */
interface Place {
  holder?: object
  key?: string
  kind?: Kind
  resource?: Resource
}

/** (with all its keys from the start: added later, they take an object of their own) */
function placeOf(holder?: object, key?: string): Place {
  return {holder, key, kind: undefined, resource: undefined}
}

/** A reference whose file is to be read */
interface Found {
  $ref: string
  resource: Resource
  node: object
}

interface Whereabouts {
  location: string
  /** Whether it can be a schema that we have, by its `$id`, instead of what is at that URL */
  isById: boolean
}

export interface Target {
  node: unknown
  /** The `$ref` that leads straight to where it is written, whatever led there. Its end is a name for the type */
  path: string
}

type Passed = Map<object, Map<string, {node: unknown} | undefined>>

/** What a `$dynamicRef` or `$recursiveRef` leads to, unless a schema around it has the same `anchor` */
export interface DynamicLink {
  node: unknown
  /** None if it always leads to `node`; `RECURSIVE` for a `$recursiveRef` */
  anchor?: string
}

/** (no `$dynamicAnchor` has this name) */
export const RECURSIVE = '#'

/** By what `$ref`s say once they are linked */
export type Links = Map<string, Reference>

/** The keys that led to an object in its document, as that was written; undefined for one that wasn't in there */
export type PointerOf = (node: object) => string[] | undefined

export interface Linked {
  links: Links
  /** The one being compiled first */
  documents: Document[]
  pointerOf: PointerOf
  /** The part of a document with an `$id` of its own, or the whole, that a schema is in */
  resourceOf: (node: unknown) => Resource | undefined
  /** Only with `isDynamicKept` */
  /** An error for one that leads nowhere, which only matters if it is used */
  dynamicLinks: Map<object, DynamicLink | Error>
  /** What an object in a document was found to be, if it was looked at. (An enum's values are not) */
  kindOf: (node: unknown) => Kind | undefined
  /** Where the dynamic reference that is left in a schema leads, if the document being compiled is always the outermost */
  dynamicRefOf: (node: unknown) => {canStandAlone: boolean; target?: Target} | undefined
  /** What a reference would lead to, if it were in `from`, and if what it leads to was read */
  nodeAt: ($ref: string, from: object) => unknown
  /** Calls `visit` with each schema that was found, and the key that it is under */
  eachSchema: (visit: (schema: JSONSchema, key: string | undefined) => void) => void
  /** What the schemas said that have been changed since, for paths that lead through them */
  asWritten: ReadonlyMap<unknown, object>
  /** Notes that, before a change */
  keep: (schema: object) => void
}

/** Keywords of newer drafts that hold schemas, and have no say in the type */
export const HOLDS = new Map<string, Kind>([
  ...SCHEMA_HOLDING_KEYWORDS.map(([key, holds]) => [key, holds === 'schemaMap' ? 'map' : 'schema'] as const),
  ['contains', 'schema'],
  ['contentSchema', 'schema'],
  ['dependentSchemas', 'map'],
])

interface Draft {
  /** Whether nothing beside a `$ref` counts, an `$id` included */
  refOverridesSiblings: boolean
  /** Whether `id` is a keyword */
  hasLegacyId: boolean
}

function draftOf($schema: string): Draft {
  const [, version] = /^https?:\/\/json-schema\.org\/draft-0([3-7])\//.exec($schema) ?? []
  return {refOverridesSiblings: version !== undefined, hasLegacyId: version === '3' || version === '4'}
}

/** The base of a document with no absolute `$id` */
const NO_BASE = 'json-schema-document:///1/2/3/4/'

const PREFIX = 'json-schema-to-typescript:ref:'

/**
 * @param read reads and parses another document
 * @param isExternalAllowed whether to follow references to other files
 * @param base what references to files are relative to, if not to the document they are in
 */
export async function linkReferences(
  root: unknown,
  location: string,
  read: (location: string) => Promise<unknown>,
  isExternalAllowed: boolean,
  base?: string,
  /**
   * The files that are compiled together, if they are. They import each other's types, so a type has to be the same
   * for all of them
   */
  set?: string[],
  /**
   * Which files have which `$id`, besides those that references lead to; and what to tell of each `$id` that a file is
   * found by, before it is linked
   */
  {
    idsOfFiles,
    onFound,
    isDynamicKept = false,
    members,
    others,
  }: {
    idsOfFiles?: () => Promise<ReadonlyMap<string, string[]>>
    onFound?: (id: string, document: Document) => void
    /** Whether to say in `dynamicLinks` what a dynamic reference can mean, instead of picking one target for a type */
    isDynamicKept?: boolean
    /** Where the schemas are that the caller named, by what else a reference in one of them can call another */
    members?: ReadonlyMap<string, string>
    /** Documents to link as well, whether or not `root` leads there */
    others?: {root: unknown; location: string}[]
  } = {},
): Promise<Linked> {
  /** Where one of those had `null` for a schema */
  const leftEmpty: {node: JSONSchema; key: string}[] = []
  const links = new Map<string, Reference>()
  const documents = new Map<string, Document>()
  const roots = new Set<unknown>()
  const reading = new Map<string, Promise<void>>()
  /** The files and URLs that references lead to by their path, and that don't exist */
  const missingFiles = new Map<string, RefError>()
  /** What isn't a file here, and waits until all of those are read */
  const elsewhere: Found[] = []
  /** What we have with an `$id` that was looked for, if anything */
  const byId = new Map<string, Resource | undefined>()
  // (one map and not three, as a large schema has a million nodes)
  const places = new Map<object, Place>()
  const resourceOf = (node: unknown) => places.get(node as object)?.resource
  const refs: Array<{node: JSONSchema; reference: Reference}> = []
  const referenceAt = new Map<object, Reference>()
  /** What has an `$id` under an unknown keyword: the resource that it is if a reference leads there, and the one around it */
  const candidates = new Map<object, {resource: Resource; outer: Resource}>()
  const dynamicRefs: Array<{node: JSONSchema; resource: Resource}> = []
  const memberLocations = new Set(members?.values())

  /**
   * @param kind what the reference expects that leads to it, if that isn't a schema
   * @param from the document that has the reference
   */
  function addDocument(root: unknown, location: string, kind: Kind = 'schema', from?: Document): Document {
    const isApi = isOpenAPI(root)
    const document: Document = {
      root,
      location,
      resources: [],
      byUri: new Map(),
      byNode: new Map(),
      anchors: new Map(),
      unknownIds: new Map(),
      isContextual: false,
      isMain: false,
      isOfApi: isApi || Boolean(from?.isOfApi),
    }
    documents.set(location, document)
    roots.add(root)
    const {$schema, definitions, $defs} = (isObject(root) ? root : {}) as JSONSchema
    // (without a `$schema`, by the spelling)
    const refOverridesSiblings = definitions !== undefined && $defs === undefined
    // (no version of OpenAPI has `id`)
    const draft =
      typeof $schema === 'string'
        ? draftOf($schema)
        : {refOverridesSiblings, hasLegacyId: $defs === undefined && !isApi && !isApiKind(kind)}
    const resource = addResource(document, root, NO_BASE, draft)
    if (isApi) {
      // https://spec.openapis.org/oas/v3.2.0.html#oas-self
      const {$self} = root as {$self?: unknown}
      const uri = typeof $self === 'string' ? resolveUri($self, NO_BASE) : undefined
      if (uri) {
        resource.uri = uri
        document.byUri.set(uri, resource)
      }
    }
    visit(root, resource, isApi ? 'openapi:document' : kind)
    return document
  }

  function addResource(document: Document, node: unknown, uri: string, draft: Draft): Resource {
    const resource = candidates.get(node as object)?.resource ?? {
      document,
      node,
      uri,
      anchors: new Map(),
      dynamicAnchors: new Map(),
      targets: new Map(),
      draft,
    }
    document.resources.push(resource)
    setNew(document.byNode, node, resource)
    if (!document.byUri.has(uri)) {
      document.byUri.set(uri, resource)
    }
    return resource
  }

  /** Finds the names and references in a value. What is data to JSON Schema is left out, until a reference leads there */
  function visit(value: unknown, resource: Resource, kind: Kind): void {
    const node = value as JSONSchema
    if (!isContainer(node)) {
      return
    }
    let place = places.get(node)
    // (a file, or a definition, that turns out to be a map of schemas is read again: `default` is a name there)
    const isMap = kind === 'map' && place?.kind === 'schema'
    // (nor is it known of a file at first that all of it is a path of an OpenAPI document)
    const isApiPart = isApiKind(kind) && !isApiKind(place?.kind)
    if (place?.kind && (kind === 'unknown' || place.kind !== 'unknown') && !isMap && !isApiPart) {
      if (kind === 'schema' && isObject(node)) {
        readNames(node, resource) // (one JavaScript object in two places can have a name in both)
      }
      return
    }
    if (!place) {
      places.set(node, (place = placeOf()))
    }
    place.kind = kind
    if (kind === 'schema' && isObject(node)) {
      resource = readNames(node as JSONSchema, resource)
    } else if (kind === 'unknown') {
      const {$anchor, $dynamicAnchor, $id = resource.draft.hasLegacyId ? node.id : undefined} = node
      const [file, name] = splitRef(typeof $id === 'string' && looksLikeSchema(node) ? $id : '')
      const uri = file && resolveUri(file, resource.uri)
      if (uri) {
        setNew(resource.document.unknownIds, uri, node)
        const outer = resource
        resource = {...outer, node, uri, anchors: new Map(), dynamicAnchors: new Map(), targets: new Map()}
        candidates.set(node, {resource, outer})
      }
      for (const anchor of [name, $anchor, $dynamicAnchor]) {
        if (typeof anchor === 'string' && isName(anchor)) {
          setNew(resource.document.anchors, anchor, node)
          if (candidates.has(resource.node as object)) {
            setNew(resource.anchors, anchor, node)
          }
        }
      }
    }
    place.resource = resource
    const {$dynamicRef} = node
    if (typeof $dynamicRef === 'string' && !isName(splitRef($dynamicRef)[1]) && node.$ref === undefined) {
      node.$ref = $dynamicRef // (there is nothing dynamic about a path)
      delete node.$dynamicRef
    }
    const known = referenceAt.get(node)
    if (known) {
      known.kind = kind
      if (known.target) {
        visit(known.target.node, resourceOf(known.target.node) ?? resource, kind)
      }
    } else if (typeof node.$ref === 'string') {
      addReference(node, resource, kind)
    }
    if (kind === 'schema' && (typeof node.$dynamicRef === 'string' || typeof node.$recursiveRef === 'string')) {
      dynamicRefs.push({node, resource})
    }
    // (what is in several places in YAML goes by its name in `components`)
    const {isOfApi} = resource.document
    const keys = Object.keys(node)
    for (const key of kind === 'openapi:document' && node.components ? new Set(['components', ...keys]) : keys) {
      if (isOfApi && kind === 'map' && node[key] === null) {
        node[key] = {} // (a schema that was left empty in YAML)
        leftEmpty.push({node, key})
      }
      const value = node[key] as JSONSchema
      if (!isContainer(value)) {
        continue
      }
      if (!places.has(value)) {
        places.set(value, placeOf(node, key))
      }
      if (isApiKind(kind)) {
        const kindOfValue = kindIn(kind, key)
        if (kindOfValue) {
          visit(value, resource, kindOfValue)
        }
      } else if (Array.isArray(node)) {
        visit(value, resource, kind)
      } else if (kind === 'map') {
        visit(value, resource, 'schema')
      } else if (
        isOfApi &&
        (key === 'example' || key === 'links' || key.startsWith('x-')) &&
        ((key !== 'links' && (kind === 'schema' || looksLikeSchema(node))) ||
          (kind === 'unknown' && !hasName(value, resource.draft.hasLegacyId)))
      ) {
        continue // (for data in OpenAPI. If this is a name for a schema after all, a reference leads there)
      } else if (!JSON_DATA_KEYWORDS.has(key)) {
        visit(value, resource, kind === 'unknown' ? kind : (HOLDS.get(key) ?? 'unknown'))
      } else if (key === 'enum' && typeof value.$ref === 'string' && !referenceAt.has(value)) {
        addReference(value, resource, 'data') // in place of the list
      }
    }
  }

  function addReference(node: JSONSchema, resource: Resource, kind: Kind): Reference {
    const reference: Reference = {$ref: node.$ref!, resource, kind, target: undefined}
    referenceAt.set(node, reference)
    refs.push({node, reference})
    return reference
  }

  function readNames(schema: JSONSchema, outer: Resource): Resource {
    outer = candidates.get(schema)?.outer ?? outer
    let resource = outer
    const {$anchor, $dynamicAnchor} = schema
    const draft = typeof schema.$schema === 'string' ? draftOf(schema.$schema) : outer.draft
    const id = schema.$id ?? (draft.hasLegacyId ? schema.id : undefined)
    const [file, name] = typeof id === 'string' ? splitRef(id) : ['', '']
    const {document} = outer
    const uri = file && !(draft.refOverridesSiblings && typeof schema.$ref === 'string') && resolveUri(file, outer.uri)
    if (uri && schema === document.root) {
      outer.uri = uri
      document.byUri.set(uri, outer)
    } else if (uri && name && document.byUri.has(uri)) {
      resource = document.byUri.get(uri)! // only a name (or a path) in that one: `root.json#/properties/a`
    } else if (uri) {
      const same = document.byNode.get(schema)
      if (same) {
        setNew(document.byUri, uri, same)
      }
      resource = same ?? addResource(document, schema, uri, draft)
    }
    for (const anchor of [isName(name) ? name : undefined, $anchor, $dynamicAnchor]) {
      if (typeof anchor === 'string') {
        setNew(resource.anchors, anchor, schema)
        setNew(document.anchors, anchor, schema)
      }
    }
    if (typeof $dynamicAnchor === 'string') {
      setNew(resource.dynamicAnchors, $dynamicAnchor, schema)
    }
    return resource
  }

  function resourceIn({byUri, unknownIds}: Document, id: string): Resource | undefined {
    const node = unknownIds.get(id)
    if (node && !byUri.has(id)) {
      visit(node, resourceOf(node)!, 'schema')
    }
    return byUri.get(id)
  }

  /** The schema with an `$id` in the same document that a reference leads to */
  function embeddedIn({document, uri}: Resource, $ref: string, from: unknown): Resource | undefined {
    const [file, fragment] = splitRef($ref)
    const embedded = resourceIn(document, resolveUri(file, uri)!)
    // (`{$id: "address.json", $ref: "address.json"}` is not itself)
    return embedded && (/[^/]/.test(fragment) || !isWithin(from, embedded.node)) ? embedded : undefined
  }

  /** Where the file is that a reference leads to by its path, or the URL if it is one */
  function pathOfFile(file: string, document: Document): string {
    return locationOf(file, base !== undefined && isLocal(document.location) ? base : document.location)
  }

  /** Where the member is that a reference in another one leads to */
  function memberAt(file: string, {document, uri}: Resource): string | undefined {
    if (!memberLocations.has(document.location)) {
      return undefined
    }
    const location = pathOfFile(file, document)
    return memberLocations.has(location)
      ? location
      : (members!.get(file) ?? members!.get(decodePercent(file)) ?? members!.get(resolveUri(file, uri) ?? file))
  }

  /** Where the document is that a reference leads to, unless that is the one it is in */
  function whereIs($ref: string, resource: Resource, from: unknown): Whereabouts | undefined {
    const [file] = splitRef($ref)
    if (!file || embeddedIn(resource, $ref, from)) {
      return undefined
    }
    const member = memberAt(file, resource)
    if (member !== undefined) {
      return {location: member, isById: false}
    }
    const location = pathOfFile(file, resource.document)
    const url = missingFiles.has(location) ? resolveUri(file, resource.uri) : undefined
    return url && isHttp(url) ? {location: url, isById: true} : {location, isById: isHttp(location)}
  }

  function resourceAt({location, isById}: Whereabouts, from: unknown): Resource | undefined {
    const known = isById ? byId.get(location) : undefined
    return known && !isWithin(from, known.node) ? known : documents.get(location)?.resources[0]
  }

  /** Why a reference may not lead to a file, if so */
  function refusalOf(location: string, {document}: Resource): string | undefined {
    if (memberLocations.has(location) && memberLocations.has(document.location)) {
      return undefined
    }
    if (!isExternalAllowed) {
      return 'to another file: $refOptions.resolve.external is off'
    }
    // Whoever serves a schema should not get to read the files of who compiles it
    return !isLocal(document.location) && isLocal(location)
      ? `to a local file, as it is in ${toShown(document.location)}`
      : undefined
  }

  /**
   * Reads what the references found so far lead to, and then what those lead to. Files come first, and each round of
   * downloads only once they are all there, so that what we have by then, and with it the types, doesn't depend on
   * what is read faster
   */
  let started = [0, 0]
  async function load(): Promise<void> {
    await loadFiles()
    while (elsewhere.length || started[0] < refs.length || started[1] < dynamicRefs.length) {
      let round: Found[] = []
      do {
        round = round.concat(elsewhere.splice(0))
        await Promise.all(idsIn(round).map(loadFileWithId))
        await loadFiles()
      } while (elsewhere.length)
      for (const id of idsIn(round)) {
        if (!byId.has(id)) {
          const resource = findById(id)
          byId.set(id, resource)
          if (resource) {
            onFound?.(id, resource.document)
          }
        }
      }
      await Promise.all(round.map(loadUrl))
      await loadFiles()
    }
  }

  async function loadFiles(): Promise<void> {
    const found: Found[] = []
    const add = ($ref: unknown, resource: Resource, node: object) => {
      // (most references lead to the document that they are in)
      if (typeof $ref === 'string' && !$ref.startsWith('#')) {
        found.push({$ref, resource, node})
      }
    }
    refs.slice(started[0]).forEach(({node, reference}) => add(reference.$ref, reference.resource, node))
    dynamicRefs.slice(started[1]).forEach(({node, resource}) => add(node.$dynamicRef, resource, node))
    started = [refs.length, dynamicRefs.length]
    await allInOrder(found.map(loadFile))
  }

  async function loadFile(found: Found): Promise<void> {
    const {$ref, resource, node} = found
    const {location, isById} = whereIs($ref, resource, node) ?? {}
    if (location === undefined || (!isById && documents.has(location)) || refusalOf(location, resource)) {
      return
    }
    if (!isLocal(location)) {
      elsewhere.push(found)
      return
    }
    const isNew = !reading.has(location)
    await readOnce(location, kindOfFile($ref, node), resource.document)
    if (missingFiles.has(location)) {
      if (whereIs($ref, resource, node)?.location === location) {
        throw missingFiles.get(location)
      }
      elsewhere.push(found)
    } else if (isNew) {
      // (only by the first that needs the file: two files may lead to each other)
      await loadFiles()
    }
  }

  async function loadUrl(found: Found): Promise<void> {
    const {$ref, resource, node} = found
    const where = whereIs($ref, resource, node)
    if (!where) {
      return
    }
    const missingFile = missingFiles.get(pathOfFile(splitRef($ref)[0], resource.document))
    if (missingFile && isWithin(node, byId.get(where.location)?.node)) {
      throw missingFile // (`{$id: "https://example.com/address", $ref: "address"}` is not itself)
    }
    if (resourceAt(where, node)) {
      return
    }
    try {
      await readOnce(where.location, kindOfFile($ref, node), resource.document)
      if (missingFiles.has(where.location)) {
        if (whereIs($ref, resource, node)?.location === where.location) {
          throw missingFiles.get(where.location)
        }
        elsewhere.push(found) // (it may be what it is by the `$id`)
      }
    } catch (error) {
      throw missingFile && missingFile !== error
        ? new RefError(`${missingFile.message}. Nor by its $id: ${messageOf(error)}`, missingFile.file, error)
        : error
    }
  }

  /** What a file is, going by the reference that it is read for */
  function kindOfFile($ref: string, node: object): Kind {
    const {kind} = referenceAt.get(node) ?? {}
    return isApiKind(kind) && !splitRef($ref)[1] ? kind : 'schema'
  }

  function readOnce(location: string, kind?: Kind, from?: Document): Promise<void> {
    if (!reading.has(location)) {
      reading.set(location, readDocument(location, kind, from))
    }
    return reading.get(location)!
  }

  async function readDocument(location: string, kind?: Kind, from?: Document): Promise<void> {
    try {
      const root = await read(location)
      if (isMain(root, location)) {
        documents.set(location, main)
      } else {
        addDocument(root, location, kind, from)
      }
    } catch (error) {
      if (!(error instanceof RefError && error.isMissing)) {
        throw error
      }
      missingFiles.set(location, error)
    }
  }

  /** The `$id`s by which references may lead to a schema that we have */
  function idsIn(found: Found[]): string[] {
    const wheres = found.map(({$ref, resource, node}) => whereIs($ref, resource, node))
    return [...new Set(wheres.flatMap(_ => (_?.isById ? _.location : [])))]
  }

  async function loadFileWithId(id: string): Promise<void> {
    if (!byId.has(id) && !findById(id)) {
      const locations = (await idsOfFiles?.())?.get(id) ?? []
      await Promise.all(locations.filter(_ => !documents.has(_)).map(_ => readOnce(_)))
    }
  }

  /** The schema with an `$id` in the document being compiled, or in a file */
  function findById(id: string): Resource | undefined {
    const own = [...new Set(documents.values())]
      .filter(_ => _ === main || isLocal(_.location))
      .sort((a, b) => {
        // (none of several comes first, as each is the one being compiled for its own types)
        const byMain = others ? 0 : Number(b === main) - Number(a === main)
        return byMain || (a.location < b.location ? -1 : 1)
      })
    for (const document of own) {
      const resource = resourceIn(document, id)
      if (resource) {
        return resource
      }
    }
    return undefined
  }

  /** @param passed what the rest of the path led to from each `$ref` on the way; nothing while that is being found out */
  function follow($ref: string, resource: Resource, from?: object, passed: Passed = new Map()): Target | undefined {
    const [file, fragment] = splitRef($ref)
    const where = whereIs($ref, resource, from)
    const target = where
      ? refusalOf(where.location, resource)
        ? undefined
        : resourceAt(where, from)
      : file
        ? embeddedIn(resource, $ref, from)
        : resource
    if (!target) {
      return undefined
    }
    const {document} = target
    if (fragment === '' || (fragment === '/' && !(isContainer(target.node) && hasOwn(target.node, '')))) {
      const node = !file && isWithin(from, target.node) ? document.root : target.node
      return {node, path: pathOf(document, node)}
    }
    const known = target.targets.get(fragment)
    if (known) {
      return known
    }
    for (const text of new Set([fragment, decodePercent(fragment)])) {
      if (isName(text)) {
        const node = target.anchors.get(text) ?? document.anchors.get(text)
        if (node) {
          return {node, path: pathOf(document, node)}
        }
        continue
      }
      for (const {node} of new Set([target, document.resources[0]])) {
        const found = walk(node, target, text.slice(1).split('/').map(decodeSegment), passed)
        if (found) {
          const path = pathOf(resourceOf(found.node)?.document ?? document, found.node)
          const result = {node: found.node, path}
          // (another `$ref` on the way may yet lead elsewhere, as more files and `$id`s are found)
          if (!passed.size) {
            target.targets.set(fragment, result)
          }
          return result
        }
      }
    }
    return undefined
  }

  /**
   * Whether a schema is another one, or a member of its `anyOf` and such: `{$id: "Parent", anyOf: [{$ref: "#"}, …]}`
   * would be nothing but itself, and is written by those who use `$id` as a plain name. They mean the document
   */
  function isWithin(node: unknown, outer: unknown): boolean {
    let at = node as object | undefined
    const passed = new Set<object>()
    while (at && at !== outer) {
      if (passed.has(at)) {
        return false
      }
      passed.add(at)
      const {holder, key}: Place = places.get(at) ?? {}
      at = Array.isArray(holder) || SCHEMA_LIST_KEYWORDS.has(key!) ? holder : undefined
    }
    return at !== undefined
  }

  /** Follows a JSON Pointer, also through other references */
  function walk(node: unknown, resource: Resource, keys: string[], passed: Passed): {node: unknown} | undefined {
    for (let i = 0; i < keys.length; i++) {
      if (!isContainer(node)) {
        return undefined
      }
      resource = resourceOf(node) ?? resource
      // (a key with a `/` that isn't escaped takes several: `/paths//users/get`)
      let end = keys.length
      while (end > i + 1 && !hasOwn(node, keys.slice(i, end).join('/'))) {
        end--
      }
      const key = hasOwn(node, keys[i]) ? keys[i] : keys.slice(i, end).join('/')
      if (hasOwn(node, key)) {
        i += key === keys[i] ? 0 : end - i - 1
        const value = node[key] as unknown
        if (isContainer(value) && !resourceOf(value)) {
          // (it was taken for data)
          const place = places.get(value)
          places.set(value, {...(place?.holder ? place : placeOf(node, key)), kind: place?.kind, resource})
        }
        node = value
      } else if (typeof node.$ref === 'string') {
        const rest = keys.slice(i)
        const results = passed.get(node) ?? new Map<string, {node: unknown} | undefined>()
        passed.set(node, results)
        const path = JSON.stringify(rest)
        if (!results.has(path)) {
          results.set(path, undefined)
          // (one that was taken for data is new, and the file that it leads to may have to be read first)
          const reference = referenceAt.get(node) ?? addReference(node as JSONSchema, resource, 'unknown')
          const next = follow(reference.$ref, reference.resource, node, passed)
          results.set(path, next && walk(next.node, resource, rest, passed))
        }
        return results.get(path)
      } else {
        return undefined
      }
    }
    return {node}
  }

  /** Calls `visit` with each schema that was found, and the key that it is under */
  function eachSchema(visit: (schema: JSONSchema, key: string | undefined) => void): void {
    places.forEach(({kind, key}, node) => kind === 'schema' && isObject(node) && visit(node, key))
  }

  const asWritten = new Map<unknown, object>()
  function keep(schema: object): void {
    if (!asWritten.has(schema)) {
      asWritten.set(schema, {...schema})
    }
  }

  function nodeAt($ref: string, from: object): unknown {
    const resource = resourceOf(from)
    return resource && follow($ref, resource, from)?.node
  }

  function pointerOf(node: object): string[] | undefined {
    if (!places.get(node)?.holder && !roots.has(node)) {
      return undefined
    }
    const keys: string[] = []
    const passed = new Set<object>()
    for (let at = places.get(node); at?.holder && !passed.has(at.holder); at = places.get(at.holder)) {
      passed.add(at.holder)
      keys.unshift(at.key!)
    }
    return keys
  }

  function pathOf(document: Document, node: unknown): string {
    const keys = (isContainer(node) && pointerOf(node)) || []
    const pointer = keys.map(_ => `/${encodeSegment(_)}`).join('')
    return document === main ? `#${pointer}` : `${document.location}${pointer && `#${pointer}`}`
  }

  /** Only once all are followed: until then, what a node says is still needed */
  function link(node: JSONSchema, reference: Reference): void {
    // (names have done their job, and don't make another type of it)
    delete node.$anchor
    delete node.$dynamicAnchor
    const id = `${PREFIX}${links.size}`
    links.set(id, reference)
    referenceAt.set(node, reference)
    node.$ref = id
  }

  /**
   * A dynamic reference leads to the outermost of the schemas being evaluated that has the anchor it names, so it
   * can mean something else each time; a type cannot. The document being compiled is always the outermost, unless
   * others import its types, so there is one answer if that has the anchor, or if only one schema does among those
   * that can lead here. Otherwise it stays, and is `unknown`.
   */
  function followDynamic(
    {$dynamicRef, $recursiveRef}: JSONSchema,
    resource: Resource,
    isMainOutermost = false,
  ): Target | undefined {
    const $ref = ($dynamicRef ?? $recursiveRef) as string
    const target = follow($ref, resource)
    if (!target) {
      return undefined
    }
    const name = splitRef($ref)[1]
    const anchorIn = (_: Resource): unknown =>
      $dynamicRef === undefined
        ? isObject(_.node) && (_.node as JSONSchema).$recursiveAnchor === true && _.node
        : _.dynamicAnchors.get(name)
    if (!isContainer(target.node) || anchorIn(resourceOf(target.node)!) !== target.node) {
      return target
    }
    const candidates =
      (isMainOutermost || !set) && anchorIn(main.resources[0])
        ? main.resources.slice(0, 1)
        : [...new Set(documents.values())]
            .filter(_ => !isMainOutermost || leadsTo(main, _))
            .filter(_ => leadsTo(_, resource.document) || _ === resourceOf(target.node)?.document)
            .flatMap(_ => _.resources.filter(anchorIn))
    if (!candidates.length) {
      return target // (in a schema with an `$id` under an unknown keyword, that only a path into it led to)
    }
    const node = anchorIn(candidates[0])
    const {document} = candidates[0]
    if (!isMainOutermost && (node !== target.node || candidates.length > 1)) {
      resource.document.isContextual = true
    }
    return candidates.length === 1 ? {node, path: pathOf(document, node)} : undefined
  }

  /** Whether one can get from a document to another by references */
  function leadsTo(from: Document, to: Document, passed = new Set<Document>()): boolean {
    passed.add(from)
    return from === to || [...(ledTo.get(from) ?? [])].some(_ => !passed.has(_) && leadsTo(_, to, passed))
  }

  let followed = 0
  async function followAll(): Promise<void> {
    // (`refs` grows, as what a reference leads to is a schema, even among data)
    for (; followed < refs.length; followed++) {
      const {node, reference} = refs[followed]
      const {$ref, resource, kind} = reference
      reference.target = follow($ref, resource, node)
      while (!reference.target && started[0] < refs.length) {
        await load()
        reference.target = follow($ref, resource, node)
      }
      if (reference.target) {
        const {node: target} = reference.target
        if (isContainer(target) && kind !== 'data') {
          visit(
            target,
            resourceOf(target) ?? resource,
            kind === 'unknown' ? (places.get(target)?.kind ?? 'schema') : kind,
          )
          if (started[0] < refs.length || started[1] < dynamicRefs.length) {
            await load()
          }
        }
      } else {
        const at = whereIs($ref, resource, node)?.location
        const refusal = at === undefined ? undefined : refusalOf(at, resource)
        const {location} = resource.document
        const file = splitRef($ref)[0]
        const source = file
          ? (at ?? pathOfFile(file, resource.document))
          : resource.document === main && !set
            ? undefined
            : location
        const path = source === undefined ? undefined : toShown(toPath(source))
        reference.isLazy = refusal !== undefined || isName(splitRef($ref)[1])
        reference.error = refusal
          ? new RefError(`Unable to follow $ref "${$ref}" ${refusal}`)
          : new RefError(`${missing(reference)}${path === undefined ? '' : ` (in ${path})`}`, path)
      }
    }
  }

  const main = addDocument(root, location)
  // The document being compiled may lead back to itself by its path, or another one may
  const isMain = (other: unknown, at: string) => {
    // (each document of several counts by itself)
    if (others || members || locationOf('.', at) !== locationOf('.', location)) {
      return false
    }
    // (as it was written)
    const schemas = leftEmpty.map(({node, key}) => node[key])
    leftEmpty.forEach(({node, key}) => (node[key] = null))
    const isSame = isDeepEqual(other, root)
    leftEmpty.forEach(({node, key}, i) => (node[key] = schemas[i]))
    return isSame
  }
  others?.forEach(_ => addDocument(_.root, _.location))
  await load()
  await followAll()
  if (dynamicRefs.length && set) {
    const missing = set.filter(_ => !documents.has(_) && _ !== location)
    await Promise.all(missing.map(async _ => addDocument(await read(_), _)))
    await load()
    await followAll()
  }
  for (const document of documents.values()) {
    document.isMain = document === main || isDeepEqual(document.root, root)
  }
  refs.forEach(({node, reference}) => link(node, reference))
  const api = [root, ...(others ?? []).map(_ => _.root)].find(isOpenAPI) as {openapi?: unknown} | undefined
  if (api) {
    // By OpenAPI 3.0, nothing beside a `$ref` counts: https://spec.openapis.org/oas/v3.0.4.html#reference-object
    // (But references can lead to what is there, and there may be keywords of ours. A file with a `$schema` is no part)
    for (const {node, reference} of refs) {
      const {document} = reference.resource
      const {$schema, openapi = api.openapi} = Object(document.root)
      const isOfApi = !others || document.isOfApi
      if (reference.kind === 'schema' && isOfApi && $schema === undefined && /^3(\.0|$)/.test(String(openapi))) {
        const others = Object.keys(node).filter(_ => !isDescribing(_) && _ !== 'tsType' && _ !== 'tsEnumNames')
        if (others.length) {
          keep(node)
          others.forEach(_ => delete node[_])
        }
      }
    }
  }
  const ledTo = new Map<Document, Set<Document>>()
  const lead = ({document}: Resource, target?: Target) => {
    const to = target && resourceOf(target.node)?.document
    if (to && to !== document) {
      ledTo.set(document, (ledTo.get(document) ?? new Set()).add(to))
    }
  }
  links.forEach(_ => lead(_.resource, _.target))
  dynamicRefs.forEach(({node, resource}) => lead(resource, follow((node.$dynamicRef ?? node.$recursiveRef)!, resource)))
  const dynamicLinks = new Map<object, DynamicLink | Error>()
  for (const {node, resource} of dynamicRefs.splice(0, isDynamicKept ? Infinity : 0)) {
    const $ref = (node.$dynamicRef ?? node.$recursiveRef) as string
    const target = follow($ref, resource)
    if (!target) {
      dynamicLinks.set(node, new RefError(`Unable to follow the reference ${JSON.stringify($ref)}`))
      continue
    }
    const {recursive, dynamicAnchors} = {
      recursive: isObject(target.node) && (target.node as JSONSchema).$recursiveAnchor === true,
      dynamicAnchors: resourceOf(target.node)?.dynamicAnchors,
    }
    const name = splitRef($ref)[1]
    const anchor =
      node.$dynamicRef === undefined
        ? recursive
          ? RECURSIVE
          : undefined
        : dynamicAnchors?.get(name) === target.node
          ? name
          : undefined
    dynamicLinks.set(node, {node: target.node, anchor})
  }
  for (const {node, resource} of dynamicRefs) {
    const target = followDynamic(node, resource)
    if (!target) {
      continue
    }
    const keyword = typeof node.$dynamicRef === 'string' ? '$dynamicRef' : '$recursiveRef'
    const $ref = node[keyword]!
    const written: Reference['written'] = {keyword, $ref, target: follow($ref, resource)}
    const reference: Reference = {$ref: target.path, resource, kind: 'schema', target, written}
    delete node.$dynamicRef
    delete node.$recursiveRef
    if (node.$ref === undefined) {
      link(node, reference)
    } else {
      const member: JSONSchema = {}
      link(member, reference)
      node.allOf = [...(Array.isArray(node.allOf) ? node.allOf : []), member]
    }
  }
  // What leads to a type that depends on the document being compiled does so too
  const contextual = [...documents.values()].filter(_ => _.isContextual)
  for (const document of documents.values()) {
    document.isContextual = contextual.some(_ => leadsTo(document, _))
  }
  const kindOf: Linked['kindOf'] = _ => places.get(_ as object)?.kind
  const resourceOfDynamic = new Map<unknown, Resource>(dynamicRefs.map(_ => [_.node, _.resource]))
  const dynamicRefOf: Linked['dynamicRefOf'] = _ => {
    const node = _ as JSONSchema
    const resource = resourceOfDynamic.get(node)
    if (!resource) {
      return undefined
    }
    const reference = {$ref: (node.$dynamicRef ?? node.$recursiveRef)!, resource}
    return {
      canStandAlone: canStandAlone({...reference, target: follow(reference.$ref, resource)}, main),
      target: followDynamic(node, resource, true),
    }
  }
  return {
    links,
    documents: [...new Set(documents.values())],
    pointerOf,
    resourceOf,
    dynamicLinks,
    kindOf,
    dynamicRefOf,
    nodeAt,
    eachSchema,
    asWritten,
    keep,
  }
}

/**
 * Whether a validator that only has `main` can follow a reference in it, as it was written: by the specification alone,
 * without what we do for schemas that use `$id` as a plain name
 */
export function canStandAlone(
  {resource, written, ...reference}: Pick<Reference, '$ref' | 'resource' | 'target' | 'written'>,
  main: Document,
): boolean {
  const {$ref, target} = written ?? reference
  if (resource.document !== main) {
    return false
  }
  const [file, fragment] = splitRef($ref)
  const uri = file && resolveUri(file, resource.uri)
  const {node, anchors} = (uri ? main.byUri.get(uri) : resource) ?? {}
  if (node === undefined || (uri === undefined && file)) {
    return false
  }
  return fragment === ''
    ? node === target?.node
    : isName(fragment)
      ? anchors!.get(fragment) === target?.node
      : inDocumentPointerValue(node, `#${fragment}`) === target?.node
}

export interface InlineOptions {
  /** Is told of everything that took the place of a reference */
  onInline: (target: {$ref: string; path: string; alias?: string; value: unknown}, holder: object, key: string) => void
  isCircularAllowed: boolean
  /** Whether the types of other files are left out of the output, so that they have the names that those files give them */
  areOthersLeftOut: boolean
  maxDepth: number
  tooDeep: (maxDepth: number, path: string) => Error
}

/**
 * Puts what references lead to in their place, everywhere under `root`; returns what takes the place of `root`
 * @param roots those of all documents
 */
export function inlineReferences(
  root: unknown,
  roots: unknown[],
  links: Links,
  {onInline, isCircularAllowed, areOthersLeftOut, maxDepth, tooDeep}: InlineOptions,
): unknown {
  const results = new Map<object, unknown>()
  /** The references that became a schema of their own, by that, and what they led to */
  const merged = new Map<unknown, {node: object; base: unknown}>()
  /** Where the targets of references are */
  const paths = new Map<unknown, string>()
  links.forEach(({target}) => target && paths.set(target.node, target.path))
  /**
   * The definition that a file, or a part of another schema, was referred to by. That names it better than what the
   * file or the keyword is called
   */
  const aliases = new Map<unknown, string>()
  /** What the root is another name for, and the root */
  const standIns = new Map<unknown, unknown>()
  const visited = new Set<unknown>()
  /** Only kept if a circle is an error */
  const parents = new Set<unknown>()
  const trail: string[] = []

  const linkOf = (node: unknown): Reference | undefined =>
    isObject(node) && typeof (node as JSONSchema).$ref === 'string' ? links.get((node as JSONSchema).$ref!) : undefined

  /**
   * What a reference becomes: its target, or that and what is beside the reference in a new object. There is one
   * for each reference, however often one comes by it, so a recursive schema has an end
   */
  function resolve(node: JSONSchema, {$ref, target, error, isLazy}: Reference): unknown {
    if (results.has(node)) {
      return results.get(node)
    }
    if (error && !isLazy) {
      throw error
    }
    results.set(node, node) // (while this is going on)
    if (error) {
      node.$ref = $ref
      Object.defineProperty(node, Unresolved, {value: error, enumerable: false}) // the parser throws it if it is used
      return node
    }
    const next = linkOf(target!.node)
    const value = next ? resolve(target!.node as JSONSchema, next) : target!.node
    if (value === node || linkOf(value)) {
      node.$ref = $ref // leads to nothing but itself: the parser says so if it is used
      return node
    }
    const siblings = Object.keys(node).filter(_ => _ !== '$ref')
    // (what only repeats the target makes no other type of it)
    if (!isObject(value) || siblings.every(_ => _.startsWith('\0') || repeats(node[_], (value as JSONSchema)[_]))) {
      results.set(node, value)
      return value
    }
    const result: Record<string, unknown> = {}
    for (const key of siblings) {
      define(result, key, node[key])
    }
    const base = value as JSONSchema
    for (const key of Object.keys(base)) {
      if (!hasOwn(result, key)) {
        define(result, key, base[key])
      } else {
        define(result, key, combine(result[key], base, key))
      }
      if (inlined.get(base)?.has(key)) {
        noteInlined(result, key)
      }
    }
    copySource(node, result)
    mergeMarks(result, node, base)
    // (a name that stands for an `$id` goes with that)
    const hasId = (node.$id ?? node.id) !== undefined
    copyNameForId(hasId ? node : base, result)
    const given = (node as LinkedJSONSchema)[GivenName]
    giveName(result, given ?? (hasId || node.title !== undefined ? undefined : (base as LinkedJSONSchema)[GivenName]))
    results.set(node, result)
    merged.set(result, {node, base})
    return result
  }

  /** Where a `$ref` was. What is beside another `$ref` takes the place of one, and is not merged with its target */
  const inlined = new Map<object, Set<string>>()
  function noteInlined(node: object, key: string): void {
    inlined.set(node, (inlined.get(node) ?? new Set()).add(key))
  }

  /**
   * `own`, and what `holder[key]` has beyond that
   * @param isMap whether `holder` has names for keys (`properties`), not keywords
   */
  function combine(own: unknown, holder: JSONSchema, key: string, isMap = false): unknown {
    if (key === 'default' && !isMap) {
      return own // (data, and not a schema)
    }
    const base = holder[key] as JSONSchema
    if (!isObject(own) || !isObject(base) || linkOf(own) || linkOf(base) || inlined.get(holder)?.has(key)) {
      return own
    }
    const result: Record<string, unknown> = {}
    const isMapOfOwn = !isMap && NAME_MAPS.has(key)
    // (definitions of one name in two schemas have nothing to do with each other)
    const isShallow = key === 'definitions' || key === '$defs'
    for (const key of new Set([...Object.keys(base), ...Object.keys(own)])) {
      const isInBoth = hasOwn(own, key) && hasOwn(base, key) && !isShallow
      define(result, key, isInBoth ? combine(own[key], base, key, isMapOfOwn) : hasOwn(own, key) ? own[key] : base[key])
      if (!hasOwn(own, key) && inlined.get(base)?.has(key)) {
        noteInlined(result, key)
      }
    }
    carryDefaults(result, own, base)
    mergeMarks(result, own as JSONSchema, base)
    return result
  }

  /** A schema that adjusts another goes by its own name if others refer to it, or else by the other's */
  function pathTo(result: unknown): string {
    const {node, base} = merged.get(result) ?? {node: result}
    return paths.get(node) ?? pathTo(base)
  }

  function visit(node: unknown): void {
    if (!isContainer(node) || visited.has(node)) {
      return
    }
    visited.add(node)
    if (!isCircularAllowed) {
      parents.add(node)
    }
    for (const key of Object.keys(node)) {
      if (trail.push(key) > maxDepth) {
        throw tooDeep(maxDepth, `#/${trail.join('/')}`)
      }
      const value = node[key] as unknown
      if (!isContainer(value)) {
        trail.pop()
        continue
      }
      const reference = linkOf(value)
      const resolved = reference ? resolve(value as JSONSchema, reference) : value
      const result = standIns.get(resolved) ?? resolved
      if (!isCircularAllowed && parents.has(result)) {
        throw new RefError(`Circular $ref at #/${trail.join('/')}, and $refOptions.dereference.circular is off`)
      }
      visit(result)
      if (result !== value) {
        node[key] = result
        noteInlined(node, key)
      }
      if (reference && result !== value) {
        onInline({$ref: reference.$ref, path: pathTo(result), alias: aliases.get(result), value: result}, node, key)
      }
      trail.pop()
    }
    parents.delete(node)
  }

  for (const node of roots) {
    const reference = linkOf(node)
    if (reference?.target && isSameType(node as JSONSchema, reference.target.node)) {
      const result = resolve(node as JSONSchema, reference)
      if (merged.has(result)) {
        copySource(reference.target.node as JSONSchema, result as JSONSchema) // (which others may import it by)
        standIns.set(reference.target.node, result)
      }
    }
  }
  const reference = linkOf(root)
  let result = reference ? resolve(root as JSONSchema, reference) : root
  if (reference && result === root) {
    throw reference.error ?? new RefError(`Failed to resolve $ref "${reference.$ref}": it leads to nothing but itself.`)
  }
  if (reference && typeof result === 'boolean') {
    // A root cannot become a boolean: that is one more member of its `allOf`, as for a `$ref` below the root
    const {allOf} = root as JSONSchema
    delete (root as JSONSchema).$ref
    define(root as object, 'allOf', [...(Array.isArray(allOf) ? allOf : []), result])
    result = root
  }
  const isBroken = (reference: Reference | undefined, hops = 0): boolean =>
    reference !== undefined &&
    (reference.error !== undefined || hops > 100 || isBroken(linkOf(reference.target!.node), hops + 1))
  const toDefinitions = [...links.values()].filter(({target}) => {
    const {path} = target ?? {path: ''}
    return (
      (areOthersLeftOut ? path.startsWith('#') : path.includes('#')) &&
      leadsToDefinition(path) &&
      linkOf(target!.node) &&
      !isBroken(linkOf(target!.node))
    )
  })
  for (const {target} of toDefinitions) {
    const value = resolve(target!.node as JSONSchema, linkOf(target!.node)!)
    const path = merged.has(value) ? '#' : (paths.get(value) ?? '#')
    // (those of the document itself come first)
    if ((!path.includes('#') || !leadsToDefinition(path)) && !aliases.get(value)?.startsWith('#')) {
      aliases.set(value, target!.path)
    }
  }
  visit(result)
  return result
}

/**
 * Whether a root and the schema that its `$ref` leads to are one type: they have the same name, and the root adds
 * nothing. Otherwise there are two, as others may refer to the definition by its own name
 */
function isSameType(root: JSONSchema, target: unknown): boolean {
  if (!isObject(target)) {
    return false
  }
  const {title, $id, id, [GivenName]: given} = target as LinkedJSONSchema
  const name = given ?? title ?? $id ?? id
  const ownName = (root as LinkedJSONSchema)[GivenName] ?? root.title ?? title ?? root.$id ?? root.id ?? name
  return (
    typeof name === 'string' &&
    toSafeString(name) === toSafeString(String(ownName)) &&
    Object.keys(root).every(
      _ => !TYPE_RELEVANT_KEYWORDS.has(_) || _ === '$id' || _ === 'id' || repeats(root[_], (target as JSONSchema)[_]),
    )
  )
}

function missing({$ref, resource}: Reference): string {
  const [file, fragment] = splitRef($ref)
  const keys = fragment.split('/').slice(1).map(decodeSegment)
  let node: any = file ? undefined : resource.document.root
  const token = file
    ? keys[0]
    : keys.find(key => (node = isContainer(node) && hasOwn(node, key) ? node[key] : undefined) === undefined)
  return token === undefined
    ? `Failed to resolve $ref "${$ref}": nothing has that name.`
    : `Missing $ref pointer "#${fragment}". Token "${token}" does not exist.`
}

/** Whether a `$ref` is one that `linkReferences` found, rather than a piece of data */
export function isLinked($ref: unknown): boolean {
  return typeof $ref === 'string' && $ref.startsWith(PREFIX)
}

/** Whether references can lead somewhere in there by a name, and not only by its path */
function hasName(value: unknown, hasLegacyId: boolean, passed = new Set<unknown>()): boolean {
  if (!isContainer(value) || passed.has(value)) {
    return false
  }
  passed.add(value)
  return (
    [value.$anchor, value.$dynamicAnchor, value.$id, hasLegacyId && value.id].some(_ => typeof _ === 'string') ||
    Object.values(value).some(_ => hasName(_, hasLegacyId, passed))
  )
}

/** Whether there is more to it than an `id`, which much that isn't a schema has: `{id: "common.json", version: 2}` */
export function looksLikeSchema(value: JSONSchema): boolean {
  return Object.keys(value).some(_ => _ !== 'id' && _ !== '$id' && (hasOwn(KEYWORDS, _) || _ === '$ref'))
}

/** Every `$id` in a document, before it is linked. Some may only look like one, in a `default` say */
export function collectIds(root: unknown): Set<string> {
  const ids = new Set<string>()
  const visited = new Set<unknown>()
  function visit(node: unknown, base: string): void {
    if (!isContainer(node) || visited.has(node)) {
      return
    }
    visited.add(node)
    const id = node === root && isOpenAPI(root) ? node.$self : (node.$id ?? node.id)
    const uri = typeof id === 'string' ? resolveUri(splitRef(id)[0], base) : undefined
    if (uri) {
      ids.add(uri)
    }
    Object.values(node).forEach(_ => visit(_, uri ?? base))
  }
  visit(root, NO_BASE)
  return ids
}

function isContainer(value: unknown): value is JSONSchema & object {
  return Array.isArray(value) || isObject(value)
}

/** Whether a value can be a schema or a map of them, one that is made by a class included */
function isObject(value: unknown): value is JSONSchema {
  return (
    isPlainObject(value) || (typeof value === 'object' && value !== null && !Array.isArray(value) && !isOpaque(value))
  )
}

/** Whether two values are the same, of those that can't lead back to themselves */
function repeats(value: unknown, other: unknown): boolean {
  return value === other || (Array.isArray(value) && !value.some(isContainer) && isDeepEqual(value, other))
}

/** `name`, as opposed to nothing or `/a/pointer` */
function isName(fragment: string): boolean {
  return fragment !== '' && !fragment.startsWith('/')
}

function setNew<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key)) {
    map.set(key, value)
  }
}

/** Lets a schema be imported from where another one was written */
function copySource(from: JSONSchema, to: JSONSchema): void {
  const value = (from as LinkedJSONSchema)[Source]
  if (value) {
    Object.defineProperty(to, Source, {value, configurable: true})
  }
}

/** (not an assignment, which would set the prototype for a key called `__proto__`) */
function define(object: object, key: string, value: unknown): void {
  Object.defineProperty(object, key, {value, writable: true, enumerable: true, configurable: true})
}

function resolveUri(uri: string, base: string): string | undefined {
  for (const _ of [base, NO_BASE]) {
    try {
      return new URL(uri, _).href
    } catch {} // (nothing is relative to a URN)
  }
  return undefined
}

function isHttp(location: string): boolean {
  return /^https?:/i.test(location)
}

function isLocal(location: string): boolean {
  return /^file:/i.test(location) || !isUrl(location)
}

/** (`c:/a.json` is a path) */
export function isUrl(location: string): boolean {
  return /^[a-z][a-z\d+.-]+:/i.test(location)
}

/** The URL of a file, or of what is one */
export function toLocation(path: string): string {
  if (isUrl(path)) {
    return path
  }
  // (not Node's `pathToFileURL`, which browsers don't have)
  const encoded = path
    .split(nodePath.sep)
    .join('/')
    .replace(/[%\\?#\n\r\t]/g, encodeURIComponent)
  return new URL(encoded.startsWith('//') ? `file:${encoded}` : `file://${encoded.replace(/^(?!\/)/, '/')}`).href
}
