import {
  $RefParser,
  FileInfo,
  ParserOptions as $RefOptions,
  Plugin,
  ResolverOptions,
  getJsonSchemaRefParserDefaultOptions,
} from '@apidevtools/json-schema-ref-parser'
import {mergeDefinitions} from './definitions'
import {ExternalTags} from './externalTypes'
import {locationOf, splitRef} from './pointer'
import {Document, inlineReferences, linkReferences, toLocation, toPath} from './references'
import {isObjectLike} from './objects'
import {joinBooleanTarget, prenormalizeDocument} from './prenormalizer'
import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {Origins, withoutCommonFolder} from './origins'
import {
  DefinitionKey,
  DefinitionKeywords,
  JSONSchema,
  LinkedJSONSchema,
  ListsToJudge,
  SchemaSource,
  Origin,
  Source,
  WrittenIn,
  markShared,
} from './types/JSONSchema'
import {basename, resolve as pathResolve} from 'path'
import {isDeepStrictEqual} from 'util'
import {cloneDeepPlain, hasOwn, isPlainObject, justName, log, toSafeString} from './utils'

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
}

/** The files that were loaded for a schema, by their `fileKey`: the path and contents, and what those were parsed into */
export type ExternalDocuments = ReadonlyMap<string, {path: string; contents: unknown; document: unknown}>

/** The absolute paths of the files being compiled, or, if those aren't known, what they could be */
export interface CompiledFiles {
  paths: string[]
  areKnown: boolean
}

export async function dereference(
  schema: JSONSchema,
  {cwd, $refOptions}: {cwd: string; $refOptions: $RefOptions},
  /**
   * Only when compiling a set of files together (`compileFiles`). The schema is then
   * registered with the ref-parser under its own path rather than under `cwd` -- so a `$ref`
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
): Promise<{
  dereferencedPaths: DereferencedPaths
  dereferencedSchema: LinkedJSONSchema
  externalDocuments?: ExternalDocuments
}> {
  log('green', 'dereferencer', 'Dereferencing input schema:', cwd, schema)
  const rootRef = {$ref: schema.$ref} as JSONSchema // (as it was written)
  const dereferencedPaths: DereferencedPaths = new WeakMap()
  const wholeDocuments = new Set<JSONSchema>()
  const nonSchemaTargets: NonSchemaTarget[] = []
  const onDereference = ($ref: string, schema: JSONSchema, holder?: object, key?: string) => {
    // The target of a $ref need not be an object schema: it can be a boolean (`true`/`false`),
    // or -- for a pointer into a keyword's value, or a file holding one -- any JSON value, an
    // array included. Only objects can be WeakMap keys, and only objects are named after the
    // path they were referenced by.
    if (schema !== null && typeof schema === 'object') {
      const other = dereferencedPaths.get(schema)
      dereferencedPaths.set(schema, other === undefined ? $ref : closerRef(schema, $ref, other))
      if (isWholeDocumentRef($ref)) {
        wholeDocuments.add(schema)
      }
    }
    if (!isSchema(schema) && holder && key !== undefined) {
      nonSchemaTargets.push({$ref, holder, key, value: schema}) // fine or not depending on where it sits: see below
    }
  }
  let prepareSource = <T>(document: T, _location: string): T => document
  let resolve = $refOptions.resolve
  if (set) {
    const keyOf = set.externalKey === undefined ? fileKey : (key: string) => key
    prepareSource = (document, location) => stampSource(document, fileKey(location))
    stampSource(schema, set.externalKey ?? fileKey(set.file))
    const files = new Map([...set.files].map(([file, contents]) => [keyOf(file), contents]))
    // Serves the files of the set from memory, ahead of every other resolver (copies, as they may be objects)
    const inMemory: ResolverOptions = {
      order: Number.MIN_SAFE_INTEGER,
      canRead: ({url}) => files.has(fileKey(url)),
      read: ({url}) => cloneDeepPlain(files.get(fileKey(url))) as string,
    }
    resolve = {...resolve, set: inMemory}
  }
  const files = new Map<string, {path: string; contents: unknown; document: unknown}>()
  const failures: unknown[] = []

  /** Reads and parses one file, with the caller's resolvers and parsers */
  async function read(location: string, written: string): Promise<unknown> {
    if ($refOptions.resolve?.external === false) {
      throw new ReferenceError(`Failed to resolve $ref "${written}": $refOptions.resolve.external is off.`)
    }
    let parsed: {document: unknown; file: FileInfo} | undefined
    try {
      await new $RefParser().parse(toPath(location), undefined, {
        ...$refOptions,
        resolve,
        parse: observedParsers($refOptions.parse, (document, file) => {
          parsed = {document, file}
        }),
        continueOnError: false,
      } as $RefOptions)
    } catch (error) {
      // (which is up to where it is used)
      if (!parsed || !(error instanceof SyntaxError) || !error.message.endsWith('is not a valid JSON Schema')) {
        if ($refOptions.continueOnError) {
          failures.push(error)
          return true
        }
        throw error
      }
    }
    // (a copy, because it may be a plugin's own object)
    const document: unknown = cloneDeepPlain(parsed!.document)
    if (compiledFiles && document !== undefined) {
      const {data, url} = parsed!.file as FileInfo & {data: unknown}
      files.set(fileKey(url), {path: url, contents: cloneDeepPlain(data), document: cloneDeepPlain(document)})
    }
    return prepareSource(document, location)
  }

  const {
    circular = true,
    externalReferenceResolution,
    maxDepth = DEFAULT_MAX_DEPTH,
    onCircular,
  } = $refOptions.dereference ?? {}
  const {links, documents, pointerOf} = await linkReferences(
    schema,
    toLocation(set?.file ?? (/^https?:/i.test(cwd) ? cwd : pathResolve(cwd) + '/')),
    read,
    externalReferenceResolution === 'root' ? toLocation(`${process.cwd()}/`) : undefined,
  )
  if (failures.length) {
    const {length} = failures
    const reasons = failures.map(_ => (_ instanceof Error ? _.message : String(_)))
    throw new ReferenceError(
      `${length} error${length > 1 ? 's' : ''} occurred while reading '${toPath(documents[0].location)}':\n${reasons.join('\n')}`,
    )
  }

  const externalTags = new ExternalTags(pointerOf)
  for (const {root} of documents) {
    prenormalizeDocument(root)
  }
  const origins = new Origins()
  const others = documents.filter(_ => _.root !== schema)
  const names = withoutCommonFolder(others.map(_ => fileKey(_.location)))
  origins.mark(schema)
  others.forEach((_, i) => origins.mark(_.root, names[i]))
  if (compiledFiles) {
    tagDocuments(schema, documents, externalTags, compiledFiles, set)
  }
  let dereferencedSchema = inlineReferences(
    schema,
    documents.map(_ => _.root),
    links,
    {
      onInline: ($ref, value, holder, key) => onDereference($ref, value as JSONSchema, holder, key),
      onCircular,
      isCircularAllowed: circular !== false,
      maxDepth,
      tooDeep,
    },
  ) as JSONSchema
  if (compiledFiles) {
    externalTags.settle(dereferencedSchema)
    ExternalTags.remove([dereferencedSchema])
  }
  if (typeof dereferencedSchema === 'boolean' && isPlainObject(schema)) {
    joinBooleanTarget(schema, dereferencedSchema)
    dereferencedSchema = schema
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
    rejectNonSchemaLists(dereferencedSchema, dereferencedPaths)
  }
  return {
    dereferencedPaths,
    dereferencedSchema: markSharedNodes(dereferencedSchema),
    externalDocuments: compiledFiles && files,
  }
}

/** Tells the files being compiled from the others */
function tagDocuments(
  schema: JSONSchema,
  documents: Document[],
  externalTags: ExternalTags,
  compiledFiles: CompiledFiles,
  set?: SchemaSet,
): void {
  const compiledKeys = new Set(compiledFiles.paths.map(fileKey))
  // A schema can refer to itself by its path, or by its `$id`: it is then loaded again
  const id = idOf(schema)
  const ownLocation = typeof id === 'string' ? locationOf(splitRef(id)[0], documents[0].location) : undefined
  // (or by its file's name, if its `$id` ends in that, as `urn:example:order` and `Order` do for
  // `order.json`; the same `$id` alone may be a copied one)
  const nameOf = (location: string) => basename(location).split(':').pop()!.split('.')[0].toLowerCase()
  const hasOwnId = ({root, location}: Document) =>
    (!compiledFiles.areKnown || /^https?:/i.test(location)) &&
    ownLocation !== undefined &&
    idOf(root) === id &&
    nameOf(ownLocation) === nameOf(location)
  const own = documents.filter(
    _ =>
      _.root === schema ||
      compiledKeys.has(fileKey(_.location)) ||
      _.location === ownLocation ||
      hasOwnId(_) ||
      isDeepStrictEqual(_.root, schema),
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
 * Which of two `$ref`s a schema is called after, whatever their order: the one to the schema itself, rather than one
 * to another `$ref` to it
 */
function closerRef(schema: LinkedJSONSchema, a: string, b: string): string {
  const rankOf = ($ref: string) => {
    const name = justName($ref)
    return !toSafeString(name)
      ? 4
      : name === schema[Origin]?.key
        ? 0
        : !/\/properties\/[^/]+$/.test($ref)
          ? 1
          : name === schema[WrittenIn]?.key
            ? 2
            : 3
  }
  return (rankOf(a) - rankOf(b) || (justName(a) < justName(b) ? -1 : 1)) < 0 ? a : b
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
    throw new ReferenceError(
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
      ? `${file}, which is not a JSON Schema: ${value === undefined ? 'the file is empty' : `it parses to ${found}`}`
      : `${found}${file === undefined ? '' : ` in ${file}`}, which is not a JSON Schema`
  return `$ref "${$ref}" at ${where} resolves to ${target}.`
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
function rejectNonSchemaLists(root: JSONSchema, dereferencedPaths: DereferencedPaths): void {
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
        const $ref = isObjectLike(held) ? dereferencedPaths.get(held as JSONSchema) : undefined
        if (!Array.isArray(held) || ($ref !== undefined && !isSchemaList(held))) {
          const where = `${keyword} at ${trail.length ? trail.join('/') : 'the root'} must be a list of schemas`
          const wrapped = isPlainObject(held) ? standInWithSiblings(held as JSONSchema, dereferencedPaths) : undefined
          throw new ReferenceError(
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
  dereferencedPaths: DereferencedPaths,
): {$ref: string; beside: string} | undefined {
  const list = Array.isArray(held.allOf) && Array.isArray(held.allOf[0]) ? held.allOf[0] : undefined
  const $ref = list && dereferencedPaths.get(list)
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
 * Returns the parsers in effect (the ref-parser's defaults overlaid with the caller's
 * `$refOptions.parse`), with each reporting what it made of a file: the ref-parser itself only
 * hands that out if it is an object.
 */
function observedParsers(configured: $RefOptions['parse'] = {}, onParsed: OnParsed): $RefOptions['parse'] {
  const defaults = getJsonSchemaRefParserDefaultOptions().parse
  const parsers: $RefOptions['parse'] = {...defaults, ...configured}
  for (const [name, options] of Object.entries(parsers)) {
    const plugin = typeof options === 'object' ? {...(defaults[name] as Plugin | undefined), ...options} : undefined
    const parse = plugin?.parse
    if (typeof parse !== 'function') {
      continue // disabled (`false`), or left entirely to the defaults (`true`)
    }
    parsers[name] = {
      ...plugin,
      // A parser may return its result (or a promise of it), or hand it to `callback`. (Not
      // `parse.call`: the ref-parser passes a third argument the `Plugin` type leaves out.)
      parse(this: Plugin, file: FileInfo, callback?: ParserCallback, ...rest: unknown[]) {
        const report = (document: unknown) => {
          onParsed(document, file)
          return document
        }
        const tap: ParserCallback | undefined =
          callback && ((error, data) => callback(error, error ? data : report(data)))
        const result: unknown = Reflect.apply(parse, this, [file, tap, ...rest])
        if (result === undefined && callback) {
          return result
        }
        return isThenable(result) ? result.then(report) : report(result)
      },
    }
  }
  return parsers
}

type ParserCallback = (error: Error | null, data: any) => any
type OnParsed = (document: unknown, file: FileInfo) => void

/**
 * One spelling per file, whichever way it was addressed: the ref-parser hands parsers an
 * encoded, forward-slashed path (or a URL), the CLI hands us a filesystem path.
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

const DEFAULT_MAX_DEPTH = 500

function tooDeep(maxDepth: number, path: string): ReferenceError {
  const levels = path.split('/') // root (`#`) first
  return new ReferenceError(
    `$ref nesting goes deeper than ${maxDepth} levels at ${levels.slice(0, 7).join('/')}${levels.length > 7 ? '/…' : ''} -- ` +
      'either a "$ref" with sibling keywords that leads back to its own parent (a cycle the ref resolver ' +
      'cannot detect), or a schema that really nests this deep: then raise $refOptions.dereference.maxDepth.',
  )
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown>)?.then === 'function'
}
