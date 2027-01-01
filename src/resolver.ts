import {readDefaults} from './defaults'
import {mergeDefinitions} from './definitions'
import {ExternalTags} from './externalTypes'
import {
  describeApi,
  dialectOf,
  dropEmptyProperties,
  dropSharedDefaults,
  isOpenAPI,
  markSharedDefaults,
  readDiscriminators,
  useTitlesAsComments,
} from './openapi'
import type {Style} from './layout'
import {MAX_DOWNLOADS, ParsedContent, readDocument, RefOptions, Resolver} from './files'
import {exportSchema} from './exportedSchema'
import {locationOf, splitRef, toShown} from './pointer'
import {LACKS_DRAFT_3, LEAVES_FORMATS, type Linked} from './validators'
import {
  collectIds,
  Document,
  type Resource,
  InlineOptions,
  inlineReferences,
  linkReferences,
  toLocation,
  isUrl,
} from './references'
import {isObjectLike} from './objects'
import {prenormalizeDocument} from './prenormalizer'
import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {Origins, withoutCommonFolder} from './origins'
import {
  DefinitionKey,
  DefinitionKeywords,
  JSONSchema,
  LinkedJSONSchema,
  ListsToJudge,
  SchemaSource,
  Source,
  giveName,
  markShared,
} from './types/JSONSchema'
import {memoize} from './memoize'
import {nameAfterFile} from './names'
import {cwd as workingDirectory, path} from './node'
import {
  cloneDeepPlain,
  hasOwn,
  isPlainObject,
  log,
  RefError,
  stripExtension,
  UserError,
  UserReferenceError,
} from './utils'

export type DereferencedPaths = WeakMap<JSONSchema, string>

/**
 * A set of schema files being compiled together (`compileFiles`), as seen from one of them:
 * which file this schema is, and the contents of every file of the set, read once up front.
 */
export interface SchemaSet {
  /** The absolute path this schema was read from */
  file: string
  /** Every file of the set by absolute path, this one included: its contents as read from disk */
  files: ReadonlyMap<string, unknown>
  /** Its `fileKey`, if this file is only compiled to find out which types it declares; `files` go by theirs then too */
  externalKey?: string
  /** What `dereference` found as `documentsById`, for that */
  documentsById?: ReadonlyMap<string, string[]>
  /** Whether each file is to get the types that it has alone, also where a `$dynamicRef` makes them its own */
  isOneFile?: boolean
  /** If the schemas are in memory, and the caller named them */
  named?: NamedSchemas
}

export interface NamedSchemas {
  /** What to call the type of each, whatever it asks for itself, by its `fileKey` */
  typeNames: ReadonlyMap<string, string>
  /** See `members` of `linkReferences` */
  locations: ReadonlyMap<string, string>
}

/** The files that were loaded for a schema, by their `fileKey`: the path and contents, and what those were parsed into */
export type ExternalDocuments = ReadonlyMap<string, {path: string; contents: unknown; document: unknown}>

/** The absolute paths of the files being compiled, or, if those aren't known, what they could be */
export interface CompiledFiles {
  paths: string[]
  areKnown: boolean
  /** Where the schema is, if that is a URL. It can have a key in it, so it is not to be printed */
  location?: string
}

/** The documents as they were written, for what needs more than their types: see `validators.ts` */
export interface DereferencedDocuments {
  linked: Linked
  /** The one being compiled */
  root: unknown
  /** The schema that a `Source` is about */
  find(source: SchemaSource): unknown
}

export async function dereference(
  schema: JSONSchema,
  {
    cwd,
    exportSchema: isExported = false,
    $refOptions,
    location: address,
    removeOptionalIfDefaultExists = false,
    style,
  }: {
    cwd: string
    exportSchema?: boolean | string
    $refOptions: RefOptions
    location?: string
    removeOptionalIfDefaultExists?: boolean
    style?: Partial<Style>
  },
  /**
   * Only when compiling a set of files together (`compileFiles`). The schema is then
   * known under its own path rather than under `cwd` -- so a `$ref`
   * in another file that leads back to this one resolves to this very object instead of a
   * second copy -- the other files of the set are served from memory rather than read again,
   * and every node of every document gets stamped with the file and JSON Pointer it was read
   * from (its `Source`) before any `$ref` is inlined.
   */
  set?: SchemaSet,
  /**
   * Only with `declareExternallyReferenced: false`: the files being compiled. The schemas of all others get
   * their `ExternalOrigin`.
   */
  compiledFiles?: CompiledFiles,
  areDocumentsKept = false,
): Promise<{
  /** Only with `areDocumentsKept` */
  written?: DereferencedDocuments
  dereferencedPaths: DereferencedPaths
  dereferencedSchema: LinkedJSONSchema
  externalDocuments?: ExternalDocuments
  /** The `$id`s that led to a file, or to `schema` itself, instead of a download, and the URLs of those files */
  documentsById: ReadonlyMap<string, string[]>
  /** Where the schemas are that are in their own `anyOf` or `oneOf`, or in that of a member. One for each such circle */
  endless: string[]
  /** Only with `exportSchema` */
  exportedSchema?: unknown
}> {
  log('green', 'dereferencer', 'Dereferencing input schema:', cwd, schema)
  const rootRef = {$ref: schema.$ref} as JSONSchema // (as it was written)
  const dereferencedPaths: DereferencedPaths = new WeakMap()
  const wholeDocuments = new Set<JSONSchema>()
  const nonSchemaTargets: NonSchemaTarget[] = []
  /** The `$ref`s that led to something, as they were written, for errors */
  const writtenRefs = new Map<unknown, string>()
  const places = new Map<unknown, string>()
  const onInline: InlineOptions['onInline'] = ({$ref, path, alias, value}, holder, key) => {
    // The target of a $ref need not be an object schema: it can be a boolean (`true`/`false`),
    // or -- for a pointer into a keyword's value, or a file holding one -- any JSON value, an
    // array included. Only objects can be WeakMap keys, and only objects are named after the
    // path they were referenced by.
    if (value !== null && typeof value === 'object') {
      dereferencedPaths.set(value, alias ?? path)
      if (isWholeDocumentRef(path)) {
        wholeDocuments.add(value)
      }
    }
    writtenRefs.set(value, $ref)
    places.set(value, path)
    if (!isSchema(value)) {
      nonSchemaTargets.push({$ref, holder, key, value}) // fine or not depending on where it sits: see below
    }
  }
  let prepareSource: <T>(document: T, location: string) => T = _ => _
  let resolve = $refOptions.resolve
  if (set) {
    prepareSource = (document, location) => stampSource(document, fileKey(location))
    stampSource(schema, set.externalKey ?? keyOfPath(set.file))
    resolve = {...resolve, set: resolverOf(set.externalKey === undefined ? byFileKey(set.files) : set.files)}
  } else if (areDocumentsKept) {
    prepareSource = (document, location) => stampSource(document, fileKey(location))
  }
  const written = areDocumentsKept ? cloneDeepPlain(schema) : undefined
  const files = new Map<string, {path: string; contents: unknown; document: unknown}>()

  const documentsById = new Map<string, string[]>()
  const downloads = {left: MAX_DOWNLOADS}

  /** Only with `areDocumentsKept`: what `read` gave, for the second time that it is needed */
  const contents = new Map<string, unknown>()

  /** Reads and parses one file, with the user's resolvers and parsers */
  async function read(location: string): Promise<unknown> {
    const {url, data, document} = await readDocument(location, {...$refOptions, resolve}, downloads)
    if (areDocumentsKept) {
      contents.set(location, cloneDeepPlain(document))
    }
    if (compiledFiles && document !== undefined) {
      files.set(fileKey(url), {path: url, contents: cloneDeepPlain(data), document: cloneDeepPlain(document)})
    }
    // (a copy, because it may be a plugin's own object)
    return prepareSource(cloneDeepPlain(document), location)
  }

  const {circular = true, maxDepth = DEFAULT_MAX_DEPTH} = $refOptions.dereference ?? {}
  const location = toLocation(set?.file ?? address ?? (isUrl(cwd) ? cwd : path.resolve(cwd) + '/'))
  const isExternalAllowed = ($refOptions.resolve as unknown) !== false && $refOptions.resolve?.external !== false
  const base = baseOf($refOptions)
  if (written !== undefined) {
    stampSource(schema, fileKey(location))
  }
  const writtenSchema = isExported && set?.externalKey === undefined ? cloneDeepPlain(schema) : undefined
  // (two APIs in one output would both have a type `paths`)
  const isApi = !set?.isOneFile && isOpenAPI(schema)
  if (isApi && isExported) {
    throw new UserError(
      'The option exportSchema is for a JSON Schema, and this is an OpenAPI document, which is no schema. To check requests and responses, use the option validators.',
    )
  }
  const idsOfFiles = set && (async () => set.documentsById ?? idsOfSet(set.files, {...$refOptions, resolve}))
  const linked = await linkReferences(
    schema,
    location,
    read,
    isExternalAllowed,
    base,
    set && !set.isOneFile ? locationsOf(set.files) : undefined,
    {
      idsOfFiles,
      members: set?.named?.locations,
      onFound(id, {root, location}) {
        documentsById.set(id, [location])
        const key = fileKey(location)
        if (compiledFiles && !set && !files.has(key)) {
          files.set(key, {path: key, contents: cloneDeepPlain(root), document: cloneDeepPlain(root)})
        }
      },
    },
  )
  const writtenDocuments =
    written === undefined
      ? undefined
      : await linkWritten(written, location, contents, _ =>
          linkReferences(written, location, _, isExternalAllowed, base, undefined, {idsOfFiles, isDynamicKept: true}),
        )
  const {links, documents, pointerOf, nodeAt, eachSchema, keep} = linked
  const exportedSchema = writtenSchema === undefined ? undefined : exportSchema(writtenSchema, linked)
  /** An OpenAPI document as it was written, of which `schema` describes the types then */
  const api = isApi ? schema : undefined
  if (api) {
    readDiscriminators(api, links, nodeAt, keep)
    eachSchema(useTitlesAsComments)
    eachSchema(dropEmptyProperties)
    if (removeOptionalIfDefaultExists) {
      eachSchema(markSharedDefaults)
    }
    schema = describeApi(api, links, style ?? {}, removeOptionalIfDefaultExists)
    documents.find(_ => _.root === api)!.root = schema
  }
  if (set?.isOneFile) {
    documents.filter(_ => _.isContextual && _.root !== schema).forEach(_ => disownSource(_.root))
  }
  const externalTags = new ExternalTags(pointerOf)
  for (const root of [...documents.map(_ => _.root), ...(api ? [api] : [])]) {
    prenormalizeDocument(root)
  }
  const origins = new Origins()
  const others = documents.filter(_ => _.root !== schema)
  const names = withoutCommonFolder(others.map(_ => fileKey(_.location)))
  origins.mark(schema)
  others.forEach((_, i) => origins.mark(_.root, names[i]))
  // (what is at a URL may well be a `schema` or `v1`)
  const local = others.filter(_ => !isUrl(fileKey(_.location)))
  local.forEach(_ => nameAfterFile(_.root, stripExtension(fileKey(_.location))))
  if (set?.named) {
    for (const {root, location} of documents.filter(_ => isPlainObject(_.root))) {
      giveName(root as JSONSchema, set.named.typeNames.get(fileKey(location)))
    }
  }
  // (before the tags, which are in each object)
  readDefaults(
    documents.map(_ => _.root),
    _ => links.get((_ as JSONSchema).$ref!)?.target?.node,
  )
  if (api && removeOptionalIfDefaultExists) {
    dropSharedDefaults(links, pointerOf)
  }
  if (compiledFiles) {
    tagDocuments(schema, documents, externalTags, compiledFiles, set)
  }
  const dereferencedSchema = inlineReferences(
    schema,
    documents.map(_ => _.root),
    links,
    {
      onInline,
      isCircularAllowed: circular !== false,
      areOthersLeftOut: compiledFiles !== undefined,
      maxDepth,
      tooDeep,
    },
  ) as JSONSchema
  if (compiledFiles) {
    externalTags.settle(dereferencedSchema)
    ExternalTags.remove([dereferencedSchema])
  }
  if (nonSchemaTargets.length || !isSchema(dereferencedSchema)) {
    rejectNonSchemaTargets(rootRef, dereferencedSchema, nonSchemaTargets, () =>
      Object.fromEntries(documents.slice(1).map(_ => [fileKey(_.location), _.root])),
    )
  }
  if (documents.some(({root}) => (root as JSONSchema | undefined)?.[DefinitionKeywords]?.size)) {
    const keywords = new Set(documents.flatMap(({root}) => [...((root as JSONSchema)?.[DefinitionKeywords] ?? [])]))
    if (keywords.size === 2) {
      mergeDefinitions(dereferencedSchema, dereferencedPaths)
    }
  }
  tagExternalDefinitions(wholeDocuments, dereferencedSchema)
  origins.settle()
  if (documents.some(({root}) => hasListsToJudge(root))) {
    rejectNonSchemaLists(dereferencedSchema, writtenRefs)
  }
  return {
    dereferencedPaths,
    dereferencedSchema: markSharedNodes(dereferencedSchema),
    externalDocuments: compiledFiles && files,
    documentsById,
    endless: findEndless(places).map(_ => {
      const [location, pointer] = _.split('#')
      return `${fileKey(location) === fileKey(documents[0].location) ? '' : fileKey(location)}#${pointer ?? ''}`
    }),
    exportedSchema,
    written: writtenDocuments,
  }
}

/** Serves the files of a set from memory, ahead of every other resolver (copies, as they may be objects) */
function resolverOf(files: ReadonlyMap<string, unknown>): Resolver {
  return {
    order: Number.MIN_SAFE_INTEGER,
    canRead: ({url}) => files.has(fileKey(url)),
    read: ({url}) => cloneDeepPlain(files.get(fileKey(url))),
  }
}

/** Links the documents once more, without a change to what they say */
async function linkWritten(
  root: unknown,
  location: string,
  contents: ReadonlyMap<string, unknown>,
  link: (read: (location: string) => Promise<unknown>) => ReturnType<typeof linkReferences>,
): Promise<DereferencedDocuments> {
  const linked = await link(async location => {
    if (!contents.has(location)) {
      throw new RefError(`Unable to read ${location}`, location, undefined, true)
    }
    return contents.get(location)
  })
  const roots = new Map(linked.documents.map(_ => [fileKey(_.location), _.root]))
  roots.set(fileKey(location), root)
  if (isOpenAPI(root)) {
    readDiscriminators(root, linked.links, linked.nodeAt, linked.keep)
  }
  return {linked, root, find: finder(linked, roots)}
}

/**
 * Links the files that are compiled together, as they were written. A schema that several of them use is one object then
 *
 * @param files what is in each, by its absolute path. It is changed
 * @param isUsed whether these documents are for the validators of a file, and not only for what others refer to in it
 * @returns the documents, as seen from each of the files
 */
export async function linkSet(
  files: SchemaSet['files'],
  {$refOptions, validateFormats}: {$refOptions: RefOptions; validateFormats?: boolean | null},
  isUsed: (file: string) => boolean,
  members?: NamedSchemas['locations'],
): Promise<(file: string) => DereferencedDocuments> {
  const parsed = new Map([...files].map(([file, root]) => [file, new ParsedContent(root)]))
  const resolve = {...$refOptions.resolve, set: resolverOf(byFileKey(parsed))}
  const downloads = {left: MAX_DOWNLOADS}
  const [first, ...others] = [...files].map(([file, root]) => ({location: toLocation(file), root}))
  const linked = await linkReferences(
    first.root,
    first.location,
    async _ => cloneDeepPlain((await readDocument(_, {...$refOptions, resolve}, downloads)).document),
    ($refOptions.resolve as unknown) !== false && $refOptions.resolve?.external !== false,
    baseOf($refOptions),
    locationsOf(files),
    {idsOfFiles: () => idsOfSet(parsed, {...$refOptions, resolve}), isDynamicKept: true, members, others},
  )
  const roots = new Map(linked.documents.map(_ => [fileKey(_.location), _.root]))
  const rootOf = (file: string) => {
    const root = roots.get(keyOfPath(file))
    if (root === undefined) {
      throw new Error(`${file} was not linked`) // (or its validator would allow everything)
    }
    return root
  }
  const paths = [...files.keys()]
  for (const root of paths.map(rootOf).filter(isOpenAPI)) {
    readDiscriminators(root, linked.links, linked.nodeAt, linked.keep)
  }
  const draftFor = draftsOfSet(linked, new Set(paths.map(rootOf)), new Set(paths.filter(isUsed).map(rootOf)))
  const find = finder(linked, roots)
  return file => ({linked: {...linked, validateFormats, draftFor}, root: rootOf(file), find})
}

/**
 * The draft for each document that doesn't say its own. A file of the set counts as if it were alone. Another one gets
 * the draft of the files that lead to it. If those differ, it gets one that leaves formats unchecked, or else one of those
 * that lack what draft 3 has, if all do
 *
 * @param used those of the set that count for the others
 */
function draftsOfSet(
  {documents, dynamicLinks, links, resourceOf}: Awaited<ReturnType<typeof linkReferences>>,
  own: ReadonlySet<unknown>,
  used: ReadonlySet<unknown>,
): (root: unknown) => unknown {
  const draftOf = (root: unknown) =>
    isOpenAPI(root) ? dialectOf(root) : isPlainObject(root) ? (root as {$schema?: unknown}).$schema : undefined
  const drafts = new Map<unknown, Set<string>>()
  if (documents.length > own.size) {
    const next = new Map<unknown, Set<unknown>>()
    const connect = (from: Resource | undefined, to: unknown) => {
      const [holder, target] = [from, resourceOf(to)].map(_ => _?.document.root)
      if (target !== undefined && target !== holder) {
        next.set(holder, (next.get(holder) ?? new Set()).add(target))
      }
    }
    links.forEach(({resource, target}) => connect(resource, target?.node))
    dynamicLinks.forEach((link, from) => link instanceof Error || connect(resourceOf(from), link.node))
    for (const file of used) {
      const draft = draftOf(file)
      if (typeof draft !== 'string') {
        continue
      }
      const reached = new Set([file])
      for (const root of reached) {
        next.get(root)?.forEach(_ => reached.add(_))
      }
      reached.forEach(_ => drafts.set(_, (drafts.get(_) ?? new Set()).add(draft)))
    }
  }
  return root => {
    if (own.has(root)) {
      return draftOf(root)
    }
    const all = [...(drafts.get(root) ?? [])]
    return (
      all.find(_ => LEAVES_FORMATS.test(_)) ??
      (all.length < 2 || all.every(_ => LACKS_DRAFT_3.test(_)) ? all[0] : undefined)
    )
  }
}

function baseOf({dereference}: RefOptions): string | undefined {
  return dereference?.externalReferenceResolution === 'root' ? toLocation(`${workingDirectory()}/`) : undefined
}

/** Finds the schema that a `Source` is about */
function finder(
  {asWritten, documents}: Pick<Awaited<ReturnType<typeof linkReferences>>, 'asWritten' | 'documents'>,
  roots: ReadonlyMap<string, unknown>,
): DereferencedDocuments['find'] {
  // (a file may be here for a URL that was read for the types, if it has that as its `$id`)
  const byId = (uri: string) => documents.map(_ => _.byUri.get(uri)).find(Boolean)?.node
  return ({file, pointer}) =>
    pointer
      .split('/')
      .slice(1)
      .reduce<any>(
        (node, _) => (asWritten.get(node) ?? node)?.[_.replace(/~1/g, '/').replace(/~0/g, '~')],
        roots.has(file) ? roots.get(file) : byId(file),
      )
}

/** See `endless`. `places` are those of all that a `$ref` leads to. A circle has one of these, unless a `$ref` stands in for a whole list */
function findEndless(places: ReadonlyMap<unknown, string>): string[] {
  const membersOf = (schema: unknown) => {
    const {anyOf, oneOf} = (isPlainObject(schema) ? schema : {}) as Record<string, unknown>
    return [anyOf, oneOf].flatMap(_ => (Array.isArray(_) ? (_ as unknown[]) : []))
  }
  const found = new Set<string>()
  const seen = new Set<unknown>()
  for (const target of places.keys()) {
    // (no recursion, as this may be too deep for it)
    const path: {schema: unknown; members: unknown[]}[] = []
    const onPath = new Set<unknown>()
    const enter = (schema: unknown) => {
      if (!seen.has(schema)) {
        seen.add(schema)
        onPath.add(schema)
        path.push({schema, members: membersOf(schema)})
      }
    }
    enter(target)
    while (path.length) {
      const {schema, members} = path[path.length - 1]
      if (!members.length) {
        onPath.delete(schema)
        path.pop()
        continue
      }
      const next = members.pop()
      if (onPath.has(next)) {
        const circle = path.slice(path.findIndex(_ => _.schema === next)).map(_ => places.get(_.schema))
        const place = circle.find(_ => _ !== undefined)
        if (place !== undefined) {
          found.add(place)
        }
      }
      enter(next)
    }
  }
  return [...found]
}

// (once for a set, as each of its files needs them)
const byFileKey = memoize((files: SchemaSet['files']) => new Map([...files].map(([file, _]) => [keyOfPath(file), _])))
const locationsOf = memoize((files: SchemaSet['files']) => [...files.keys()].map(toLocation))
const fileKeysOf = memoize((paths: string[]) => new Set(paths.map(keyOfPath)))

/** Which files may have which `$id`s, by the set of files that is compiled together */
const setIds = new WeakMap<SchemaSet['files'], Promise<Map<string, string[]>>>()

function idsOfSet(files: SchemaSet['files'], $refOptions: RefOptions): Promise<Map<string, string[]>> {
  let ids = setIds.get(files)
  if (!ids) {
    const all = [...files.keys()].map(toLocation).map(async location => {
      // (one that can't be read is an error once it is compiled)
      const {document} = await readDocument(location, $refOptions).catch(() => ({document: undefined}))
      return [...collectIds(document)].map(id => [id, location] as const)
    })
    ids = Promise.all(all).then(found => {
      const files = new Map<string, string[]>()
      found.flat().forEach(([id, location]) => files.set(id, [...(files.get(id) ?? []), location]))
      return files
    })
    setIds.set(files, ids)
  }
  return ids
}

/** Tells the files being compiled from the others */
function tagDocuments(
  schema: JSONSchema,
  documents: Document[],
  externalTags: ExternalTags,
  compiledFiles: CompiledFiles,
  set?: SchemaSet,
): void {
  const compiledKeys = fileKeysOf(compiledFiles.paths)
  // A schema can refer to itself by its path, or by its `$id`: it is then loaded again
  const id = idOf(schema)
  const ownLocation = typeof id === 'string' ? locationOf(splitRef(id)[0], documents[0].location) : undefined
  // (or by its file's name, if its `$id` ends in that, as `urn:example:order` and `Order` do for
  // `order.json`; the same `$id` alone may be a copied one)
  const nameOf = (location: string) => path.basename(location).split(':').pop()!.split('.')[0].toLowerCase()
  const hasOwnId = ({root, location}: Document) =>
    (!compiledFiles.areKnown || /^https?:/i.test(location)) &&
    ownLocation !== undefined &&
    idOf(root) === id &&
    nameOf(ownLocation) === nameOf(location)
  const own = documents.filter(
    _ =>
      _.isMain || _.isContextual || compiledKeys.has(fileKey(_.location)) || _.location === ownLocation || hasOwnId(_),
  )
  for (const document of documents) {
    if (set?.externalKey === undefined && own.includes(document)) {
      externalTags.markOwn(document.root)
    } else {
      externalTags.tagExternal(document.root, document.root === schema ? set!.externalKey! : fileKey(document.location))
    }
  }
}

/**
 * With every `$ref` replaced by its target, some nodes are held in more than one place (also: a
 * YAML alias, or one object a caller passed twice). Mark them `[Shared]`, so that a rewrite meant
 * for one of those places is made on a copy. An object met again under the object or array it was
 * first found in (`{a: x, b: x}`) does not count.
 */
export function markSharedNodes(schema: JSONSchema): LinkedJSONSchema {
  const holders = new Map<object, object | null>()
  const visit = (node: object, holder: object | null) => {
    if (!isPlainObject(node) && !Array.isArray(node)) {
      return
    }
    if (holders.has(node)) {
      if (holders.get(node) !== holder) {
        markShared(node)
      }
      return
    }
    holders.set(node, holder)
    for (const key in node) {
      const held = (node as Record<string, unknown>)[key]
      if (held && typeof held === 'object') {
        visit(held, node)
      }
    }
  }
  visit(schema, null)
  return schema as LinkedJSONSchema
}

/** A document's `$id`, which was `id` until draft 6 */
function idOf(document: unknown): string | undefined {
  return isPlainObject(document) ? ((document as JSONSchema).$id ?? (document as JSONSchema).id) : undefined
}

/** `other.json`, `other.json#`, `http://x/y.json#/`: a $ref to a separate document as a whole */
function isWholeDocumentRef($ref: string): boolean {
  const hash = $ref.indexOf('#')
  const fragment = hash === -1 ? '' : $ref.slice(hash + 1)
  return hash !== 0 && (fragment === '' || fragment === '/')
}

/*
 * A `$ref` that stands where a schema is expected has to lead to one: an object or a boolean. One
 * that leads to an empty document, `null`, a string, a number or an array instead -- a schema file
 * saved empty, a `.yaml` file that is really prose, a pointer onto a keyword's value, an `enum` or
 * `required` list among them -- would otherwise surface as a crash somewhere in the parser, or as
 * that value printed as a literal type (a list as a tuple of its members). A `$ref` anywhere else
 * (`description: {$ref: "intro.md"}`, `enum: {$ref: "#/definitions/x/enum"}`, or under some key of
 * the user's own) may lead to anything, so the few suspects `onDereference` collects are only
 * judged once dereferencing is done, by where they ended up: in a subschema position -- under a
 * keyword that holds subschemas, of a schema that is itself in one -- or standing in for such a
 * keyword's whole map or list of them, where a list of schemas is what an array may be. None of
 * this runs for a document whose `$ref`s all lead to objects and booleans.
 */

/** A `$ref` that resolved to `undefined` (an empty document), `null`, a string, a number or an array */
type NonSchemaTarget = {$ref: string; holder: object; key: string; value: unknown}

/** An object or a boolean: what a `$ref` in place of a schema must lead to (an array is a list, of values or of schemas) */
function isSchema(value: unknown): boolean {
  return typeof value === 'boolean' || (typeof value === 'object' && value !== null && !Array.isArray(value))
}

/** An array whose every item is a schema */
function isSchemaList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isSchema)
}

/**
 * @param root the document as given: for its own `$ref`, when the whole of it was one
 * @param documents every document read while dereferencing, by path or URL (asked for only when
 * there is something to report)
 */
function rejectNonSchemaTargets(
  root: JSONSchema,
  dereferenced: unknown,
  suspects: NonSchemaTarget[],
  documents: () => object,
): void {
  const misplaced: Misplaced[] = isSchema(dereferenced)
    ? misplacedTargets(dereferenced, suspects)
    : [{where: 'the root', $ref: String(root.$ref), value: dereferenced}]
  if (misplaced.length) {
    const files = documents() as Record<string, unknown>
    const lines = new Set(misplaced.map(_ => describeNonSchemaTarget(_, files)))
    throw new UserReferenceError(
      `${[...lines].join('\n')}\nA $ref in place of a schema must lead to an object or a boolean.`,
    )
  }
}

type Misplaced = {where: string; $ref: string; value: unknown}

const MAPS_THAT_MAY_HOLD_LISTS = new Set(['$defs', 'definitions', 'dependencies'])

/** The suspects that sit in a subschema position, found by walking those positions from the root */
function misplacedTargets(root: unknown, suspects: NonSchemaTarget[]): Misplaced[] {
  const misplaced: Misplaced[] = []
  if (!suspects.length) {
    return misplaced
  }
  const byHolder = new Map<object, NonSchemaTarget[]>()
  for (const suspect of suspects) {
    byHolder.set(suspect.holder, [...(byHolder.get(suspect.holder) ?? []), suspect])
  }
  const visited = new Set<object>()
  function visit(schema: unknown): void {
    if (!isPlainObject(schema) || visited.has(schema as object)) {
      return // a boolean schema (or no schema at all) has no positions below it
    }
    const node = schema as Record<string, unknown>
    visited.add(node)
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      if (!(keyword in node)) {
        continue
      }
      const held = node[keyword]
      /** The suspect whose `$ref` stood in for the keyword's whole value, if that is what it did */
      const whole = byHolder.get(node)?.filter(_ => _.key === keyword) ?? []
      if (
        holds === 'schemaMap' ||
        holds === 'schemaArray' ||
        (holds === 'schemaOrSchemaArray' && Array.isArray(held))
      ) {
        if (isObjectLike(held)) {
          // A map or list of schemas, judged entry by entry. A `$ref` that stood in for the whole
          // of it led to an array (the one object that is no schema): fine as the list of schemas
          // an `items` or `extends` may hold, otherwise as misplaced as at an entry. An array in
          // place of an `allOf`, `anyOf`, `oneOf` or `prefixItems` list is left to
          // `rejectNonSchemaLists`, which judges those keywords whatever stands there. An array at
          // an entry of `dependencies` is that name's list of the properties it requires, and one
          // at an entry of `definitions` or `$defs` is a list kept there for an `enum` or an `allOf`
          // to refer to: neither is a schema, unless a `$ref` in place of one leads on to it.
          if (holds !== 'schemaArray') {
            whole.forEach(
              _ =>
                (holds !== 'schemaOrSchemaArray' || !isSchemaList(_.value)) && misplaced.push({where: keyword, ..._}),
            )
          }
          byHolder
            .get(held as object)
            ?.forEach(
              _ =>
                (!MAPS_THAT_MAY_HOLD_LISTS.has(keyword) || !Array.isArray(_.value)) &&
                misplaced.push({where: `${keyword}/${_.key}`, ..._}),
            )
          Object.values(held as object).forEach(visit)
          continue
        }
        // else a `$ref` may have stood in for the whole map or list: judged like a single schema
      }
      whole.forEach(_ => misplaced.push({where: keyword, ..._}))
      visit(held)
    }
  }
  visit(root)
  return misplaced
}

/** `$ref "other.json" at properties/y resolves to /abs/other.json, which is not a JSON Schema: the file is empty.` */
function describeNonSchemaTarget({where, $ref, value}: Misplaced, files: Record<string, unknown>): string {
  const found =
    typeof value === 'string'
      ? `the string ${JSON.stringify(value.length > 40 ? `${value.slice(0, 39)}…` : value)}`
      : typeof value === 'number'
        ? `the number ${value}`
        : Array.isArray(value)
          ? `an array of ${value.length} item${value.length === 1 ? '' : 's'}`
          : String(value) // null; or undefined, which no pointer reaches: then it is a whole, empty file
  const file = fileBehind($ref, value, files)
  const target =
    file !== undefined && isWholeDocumentRef($ref)
      ? `${toShown(file)}, which is not a JSON Schema: ${value === undefined ? 'the file is empty' : `it parses to ${found}`}`
      : `${found}${file === undefined ? '' : ` in ${toShown(file)}`}, which is not a JSON Schema`
  const [address, fragment] = splitRef($ref)
  const shown = `${toShown(address)}${$ref.includes('#') ? `#${fragment}` : ''}`
  return `$ref "${shown}" at ${where} resolves to ${target}.`
}

/**
 * The file (path or URL) behind a `$ref` to another document, as far as the set of documents read
 * can tell. For a `$ref` to a whole document: the one file holding this very value, if several the
 * one also named like the `$ref`'s last path segment (a `$ref` can lead through a file that is
 * itself a `$ref` to the real culprit). For a pointer into another document: the one file named
 * like that segment. Undefined for a pointer within the document, or when no single file is left.
 */
function fileBehind($ref: string, value: unknown, files: Record<string, unknown>): string | undefined {
  const hash = $ref.indexOf('#')
  const name = fileKey(hash === -1 ? $ref : $ref.slice(0, hash))
    .split('/')
    .pop()
  if (!name) {
    return undefined
  }
  const named = Object.keys(files).filter(file => fileKey(file).split('/').pop() === name)
  let candidates = named
  if (isWholeDocumentRef($ref)) {
    const holding = Object.keys(files).filter(file => Object.is(files[file], value))
    candidates = holding.length > 1 ? holding.filter(file => named.includes(file)) : holding
  }
  return candidates.length === 1 ? candidates[0] : undefined
}

/*
 * `allOf`, `anyOf`, `oneOf` and `prefixItems` hold a list of schemas, and a `$ref` may stand in for
 * the whole list (`allOf: {$ref: "mixins.json"}`, `{$ref: "#/definitions/base/allOf"}`): the walks
 * before dereferencing let it through, and what it led to is judged here, once dereferencing is
 * done -- for the documents the prenormalizer marked as holding such a value (`ListsToJudge`),
 * so that the rest pay nothing for it. An array of schemas is the list. Anything else -- a single schema, a boolean, an `enum`'s
 * values -- would crash the parser or print as a type, as would a value that is no array written
 * there directly; each is reported by position, with the `$ref` when one led there. (A `$ref`
 * that led to no schema at all, a string or `null`, is reported by `rejectNonSchemaTargets`
 * before this runs; a `$ref` at a member of a list written in place is judged where it sits.)
 */
function rejectNonSchemaLists(root: JSONSchema, writtenRefs: Map<unknown, string>): void {
  const visited = new Set<object>()
  const trail: string[] = [] // the keys from the root to the node being visited
  function visit(schema: unknown): void {
    if (!isPlainObject(schema) || visited.has(schema as object)) {
      return
    }
    const node = schema as Record<string, unknown>
    visited.add(node)
    for (const keyword of Object.keys(node)) {
      const holds = SCHEMA_HOLDS.get(keyword)
      if (holds === undefined) {
        continue
      }
      const held = node[keyword]
      if (held === undefined) {
        continue // as good as absent
      }
      if (holds === 'schemaArray') {
        // A list written in place is judged member by member downstream: only its shape is checked here
        const $ref = writtenRefs.get(held)
        if (!Array.isArray(held) || ($ref !== undefined && !isSchemaList(held))) {
          const where = `${keyword} at ${trail.length ? trail.join('/') : 'the root'} must be a list of schemas`
          const wrapped = isPlainObject(held) ? standInWithSiblings(held as JSONSchema, writtenRefs) : undefined
          throw new UserReferenceError(
            wrapped
              ? `${where}: $ref "${wrapped.$ref}" leads to one, but the keywords beside it${wrapped.beside} make an object of it ` +
                  '(a $ref standing in for a whole list stands alone).'
              : `${where}: ${$ref === undefined ? 'found' : `$ref "${$ref}" leads to`} ${describeNonSchemaList(held)}.`,
          )
        }
      }
      trail.push(keyword)
      if (holds === 'schemaMap' || Array.isArray(held)) {
        if (isObjectLike(held)) {
          for (const key of Object.keys(held as object)) {
            trail.push(key)
            visit((held as Record<string, unknown>)[key])
            trail.pop()
          }
        }
      } else {
        visit(held)
      }
      trail.pop()
    }
  }
  visit(root)
}

/** What each schema-holding keyword holds, by name */
const SCHEMA_HOLDS = new Map<string, string>(SCHEMA_HOLDING_KEYWORDS)

/**
 * Whether the prenormalizer found a list of schemas that is not a list in `document` (see
 * `ListsToJudge`). An array document -- a file that is a list of schemas -- gets no prenormalizing,
 * so what its members hold is judged whole.
 */
function hasListsToJudge(document: unknown): boolean {
  return (
    Array.isArray(document) || (isPlainObject(document) && (document as Record<symbol, unknown>)[ListsToJudge] === true)
  )
}

/**
 * The `$ref` that stood in for a list, and what stood beside it, when a keyword next to it made
 * an object of the stand-in: the prenormalizer moves such a `$ref` into a one-member `allOf`
 * (annotations stay beside it; assertions join it as a second member), so after dereferencing
 * the list is that member.
 */
function standInWithSiblings(
  held: JSONSchema,
  writtenRefs: Map<unknown, string>,
): {$ref: string; beside: string} | undefined {
  const list = Array.isArray(held.allOf) && Array.isArray(held.allOf[0]) ? held.allOf[0] : undefined
  const $ref = list && writtenRefs.get(list)
  if ($ref === undefined) {
    return undefined
  }
  const beside = Object.keys(held).filter(key => key !== 'allOf')
  return {$ref, beside: beside.length ? ` (${beside.join(', ')})` : ''}
}

/** `a list whose item 1 is the number 2`, `an object (one schema, not a list of them)`, `true` */
function describeNonSchemaList(value: unknown): string {
  if (Array.isArray(value)) {
    const i = value.findIndex(_ => !isSchema(_))
    return `a list whose item ${i} is ${describeValue(value[i])}`
  }
  return isObjectLike(value) ? 'an object (one schema, not a list of them)' : describeValue(value)
}

/** A value that is not what belongs there, for an error message */
export function describeValue(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return `the string ${JSON.stringify(value.length > 40 ? `${value.slice(0, 39)}…` : value)}`
    case 'number':
      return `the number ${value}`
    case 'undefined':
      return 'nothing'
    default:
      return Array.isArray(value) ? 'a list' : isPlainObject(value) ? 'an object' : String(value) // a boolean, or null
  }
}

/**
 * A schema brought in by a $ref to a separate document keeps its own `definitions`/`$defs`,
 * but once dereferenced into the referencing document that map sits somewhere below the
 * root, so its entries are not among the root's `$defs` that `normalize` names. Record on
 * each of them the key it is held under, so the parser names it as it would when compiling
 * that document on its own (see #143). Only documents referenced as a whole are considered; a definition reached
 * solely through `file.json#/definitions/X` pointers is named as before.
 */
function tagExternalDefinitions(documents: Set<JSONSchema>, rootSchema: JSONSchema) {
  const rootDefinitions = {...rootSchema.definitions, ...rootSchema.$defs}
  for (const document of documents) {
    if (!isPlainObject(document) || document === rootSchema) {
      continue
    }
    const {$defs, definitions} = document
    for (const [key, entry] of [...Object.entries($defs ?? {}), ...Object.entries(definitions ?? {})]) {
      // A name the document being compiled defines itself stays that definition's alone:
      // another file's entry under the same key is left unnamed (inlined, as before)
      // rather than taking the name or a numbered variant of it, depending on visit order.
      if (hasOwn(rootDefinitions, key) || !isPlainObject(entry) || hasOwn(entry, DefinitionKey)) {
        continue
      }
      // configurable: the root document's own `$defs` key takes precedence (see `normalize`)
      Object.defineProperty(entry, DefinitionKey, {configurable: true, enumerable: false, value: key})
    }
  }
}

/**
 * One spelling per file, whichever way it was addressed: `readDocument` gives an encoded,
 * forward-slashed path (or a URL), the CLI hands us a filesystem path.
 */
export function fileKey(urlOrPath: string): string {
  let key = urlOrPath.replace(/^file:\/\//i, '')
  try {
    key = decodeURI(key).replace(/%23/g, '#').replace(/%3F/gi, '?') // (which `decodeURI` leaves encoded)
  } catch {}
  key = key.replace(/\\/g, '/')
  // Windows: '/C:/x' (from a file URL) and 'c:\x' both become 'C:/x'
  return key.replace(/^\/?([a-zA-Z]):\//, (_, drive: string) => `${drive.toUpperCase()}:/`)
}

/** The `fileKey` of a path, which has no encoded characters: `100%25.json` is just the name of a file */
export function keyOfPath(path: string): string {
  return fileKey(toLocation(path))
}

/**
 * Stamps every object in a freshly parsed document with the file it came from and its
 * JSON Pointer within that file. Runs before dereferencing, so a node reached later
 * through an inlined `$ref` still says where it really lives. First stamp wins.
 */
function stampSource<T>(document: T, file: string): T {
  function go(node: unknown, pointer: string): void {
    if (Array.isArray(node)) {
      node.forEach((item, i) => go(item, `${pointer}/${i}`))
      return
    }
    if (!isPlainObject(node) || hasOwn(node, Source)) {
      return
    }
    const value: SchemaSource = {file, pointer}
    Object.defineProperty(node, Source, {enumerable: false, value, writable: false})
    for (const key of Object.keys(node as object)) {
      const child = (node as Record<string, unknown>)[key]
      if (child !== null && typeof child === 'object') {
        go(child, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`)
      }
    }
  }
  go(document, '')
  return document
}

/** Marks what is in `document` as something else than what its file declares */
function disownSource(document: unknown): void {
  const seen = new Set<unknown>()
  const go = (node: unknown) => {
    if (typeof node === 'object' && node !== null && !seen.has(node)) {
      seen.add(node)
      const source = (node as LinkedJSONSchema)[Source]
      if (source) {
        source.file = ''
      }
      Object.values(node).forEach(go)
    }
  }
  go(document)
}

const DEFAULT_MAX_DEPTH = 500

function tooDeep(maxDepth: number, path: string): UserReferenceError {
  const levels = path.split('/') // root (`#`) first
  return new UserReferenceError(
    `$ref nesting goes deeper than ${maxDepth} levels at ${levels.slice(0, 7).join('/')}${levels.length > 7 ? '/…' : ''} -- ` +
      'if your schema really nests this deep, raise $refOptions.dereference.maxDepth.',
  )
}
