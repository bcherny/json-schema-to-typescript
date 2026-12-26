import {
  $RefParser,
  FileInfo,
  JSONParserErrorGroup,
  ParserOptions as $RefOptions,
  Plugin,
  ResolverOptions,
  dereferenceInternal,
  getJsonSchemaRefParserDefaultOptions,
  jsonSchemaParserNormalizeArgs,
} from '@apidevtools/json-schema-ref-parser'
import {mergeDefinitions} from './definitions'
import {ExternalTags} from './externalTypes'
import {hideLiteralRefs, restoreLiteralRefs} from './literalRefs'
import {LoadedDocument, followMoves, inDocumentPointerValue, locationOf, splitRef} from './pointer'
import {isObjectLike} from './objects'
import {joinBooleanTarget, prenormalizeDocument} from './prenormalizer'
import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {
  DefinitionKey,
  DefinitionKeywords,
  JSONSchema,
  LinkedJSONSchema,
  ListsToJudge,
  SchemaSource,
  Source,
  markShared,
} from './types/JSONSchema'
import {basename} from 'path'
import {isDeepStrictEqual} from 'util'
import {cloneDeepPlain, eachSchemaNode, hasOwn, isPlainObject, log} from './utils'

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
  const dereferencedPaths: DereferencedPaths = new WeakMap()
  const wholeDocuments = new Set<JSONSchema>()
  const nonSchemaTargets: NonSchemaTarget[] = []
  const onDereference = ($ref: string, schema: JSONSchema, holder?: object, key?: string) => {
    // The target of a $ref need not be an object schema: it can be a boolean (`true`/`false`),
    // or -- for a pointer into a keyword's value, or a file holding one -- any JSON value, an
    // array included. Only objects can be WeakMap keys, and only objects are named after the
    // path they were referenced by.
    if (schema !== null && typeof schema === 'object') {
      dereferencedPaths.set(schema, $ref)
      if (isWholeDocumentRef($ref)) {
        wholeDocuments.add(schema)
      }
    }
    if (!isSchema(schema) && holder && key !== undefined) {
      nonSchemaTargets.push({$ref, holder, key, value: schema}) // fine or not depending on where it sits: see below
    }
  }
  let prepare: Prepare = prenormalizeDocument
  let judgeLists = hasListsToJudge(schema)
  const definitionKeywords = new Set(schema[DefinitionKeywords])
  let resolve = $refOptions.resolve
  if (set) {
    const keyOf = set.externalKey === undefined ? fileKey : (key: string) => key
    stampSource(schema, set.externalKey ?? fileKey(set.file))
    prepare = (document, file) => stampSource(prenormalizeDocument(document), fileKey(file.url))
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
  if (compiledFiles) {
    const inner = prepare
    prepare = (document, file) => {
      // (copies, because both may be a plugin's own objects, and be changed below)
      // (a parser with a callback may return nothing, after the call with the document)
      if (document !== undefined) {
        const contents: unknown = cloneDeepPlain(file.data)
        files.set(fileKey(file.url), {path: file.url, contents, document: cloneDeepPlain(document)})
      }
      return inner(document, file)
    }
  }
  // `resolve` and `parse` settings only concern other files; any other option can change what
  // $RefParser does. A member of a file set goes to $RefParser too: it is registered there under
  // its own path, for the other members' `$ref`s to find.
  const optionsConcernOtherFiles = Object.keys($refOptions).every(_ => _ === 'resolve' || _ === 'parse')
  // The root's own `$ref` into this document was resolved by `prenormalizeDocument` if it led to a
  // schema. One that leads to a keyword's value instead (`#/definitions/unit/default`) is judged
  // here, before either route: the ref-parser (16 on) follows the root's `$ref` while walking that
  // very pointer's tokens, and so reports the pointer as missing when it is not.
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    const target = inDocumentPointerValue(schema, schema.$ref)
    if (target !== undefined && !isSchema(target)) {
      rejectNonSchemaTargets(schema, target, [], () => ({}))
    }
  }
  // (the other files of a set may refer into this one, so what is a schema in here is known once they are read)
  // (by the same route as when it is compiled on its own, which has a say in the names of the types)
  const isAlone = set?.externalKey !== undefined || !set
  let hasHiddenRefs = isAlone && hideLiteralRefs([{root: schema}])
  const targets = optionsConcernOtherFiles && isAlone ? inDocumentTargets(schema) : undefined
  const externalTags = new ExternalTags()
  let dereferencedSchema = schema
  if (targets) {
    if (set?.externalKey !== undefined) {
      externalTags.tagExternal(schema, set.externalKey)
    }
    completeCopies(schema, dereferenceInDocument(schema, targets, onDereference))
    if (set?.externalKey !== undefined) {
      externalTags.settle(schema)
      ExternalTags.remove([schema])
    }
    if (nonSchemaTargets.length) {
      rejectNonSchemaTargets(schema, schema, nonSchemaTargets, () => ({})) // (pointers within the document: no file to name)
    }
    if (hasHiddenRefs) {
      restoreLiteralRefs([schema])
    }
  } else {
    const parser = new $RefParser()
    const documents = new IdScopeMask()
    const {path, options} = jsonSchemaParserNormalizeArgs<JSONSchema, $RefOptions>([
      set?.file ?? cwd,
      schema,
      {
        ...$refOptions,
        mutateInputSchema: true, // `schema` is this module's own copy already
        resolve,
        parse: prenormalizingParsers($refOptions.parse, (document, file) => {
          const prepared = prepare(document, file)
          judgeLists = judgeLists || hasListsToJudge(prepared)
          ;(prepared as JSONSchema | null)?.[DefinitionKeywords]?.forEach(_ => definitionKeywords.add(_))
          return documents.hide(prepared)
        }),
        dereference: {...$refOptions.dereference, onDereference},
      },
    ])
    let loaded: LoadedDocument[] = []
    try {
      // = parser.dereference(path, schema, options), with the documents' `$id`s out of the way while it
      // reads them in (which is when it decides what their `$ref`s are relative to) and back before it
      // inlines anything (so every copy it makes of a `$ref` target is whole)
      try {
        await parser.resolve(path, documents.hide(schema), options)
      } finally {
        documents.restore()
      }
      loaded = Object.values(parser.$refs._$refs).map(_ => ({root: _.value, path: _.path})) // the root is the first
      followMoves(loaded)
      hasHiddenRefs =
        hideLiteralRefs(loaded, options.dereference?.externalReferenceResolution === 'root') || hasHiddenRefs
      // The root's own `$ref` is reported to no hook, and with a keyword beside it (a `title`; the
      // `definitions` a pointer into this document leads through) the ref-parser merges its target
      // into the root -- an array's members as keys `0`, `1`, ... -- so that one is looked up first
      const rootTarget = typeof schema.$ref === 'string' ? rootRefTarget(parser, schema.$ref, options) : undefined
      if (Array.isArray(rootTarget)) {
        rejectNonSchemaTargets(schema, rootTarget, [], () => parser.$refs.values() as object)
      } else if (typeof rootTarget === 'boolean') {
        // The ref-parser would put the boolean in place of the root, and its title and definitions with it
        joinBooleanTarget(schema, rootTarget)
      }
      if (compiledFiles) {
        const compiledKeys = new Set(compiledFiles.paths.map(fileKey))
        // A schema can refer to itself by its path, or by its `$id`: it is then loaded again
        const id = idOf(schema)
        const ownLocation = typeof id === 'string' ? locationOf(splitRef(id)[0], loaded[0].path) : undefined
        // (or by its file's name, if its `$id` ends in that, as `urn:example:order` and `Order` do for
        // `order.json`; the same `$id` alone may be a copied one)
        const nameOf = (location: string) => basename(location).split(':').pop()!.split('.')[0].toLowerCase()
        const hasOwnId = ({root, path}: LoadedDocument) =>
          (!compiledFiles.areKnown || /^https?:/i.test(path!)) &&
          ownLocation !== undefined &&
          idOf(root) === id &&
          nameOf(ownLocation) === nameOf(locationOf(path!))
        const own = loaded.filter(
          _ =>
            _.root === schema ||
            compiledKeys.has(fileKey(_.path!)) ||
            locationOf(_.path!) === ownLocation ||
            hasOwnId(_) ||
            isDeepStrictEqual(_.root, schema),
        )
        for (const document of loaded) {
          if (set?.externalKey === undefined && own.includes(document)) {
            externalTags.markOwn(document.root)
          } else {
            externalTags.tagExternal(
              document.root,
              document.root === schema ? set!.externalKey! : fileKey(document.path!),
            )
          }
        }
      }
      const refs = findRefs(loaded.map(_ => _.root))
      dereferenceInternal(parser, options)
      completeCopies(parser.schema, resolvedRefs(refs))
      if (JSONParserErrorGroup.getParserErrors(parser).length) {
        throw new JSONParserErrorGroup(parser) // what `continueOnError: true` collected instead of throwing
      }
      if (compiledFiles) {
        externalTags.settle(parser.schema)
      }
    } catch (error) {
      throw tooDeepFromRefParser(error) ?? error
    } finally {
      if (compiledFiles) {
        ExternalTags.remove([parser.schema, ...loaded.map(_ => _.root)])
      }
      if (hasHiddenRefs) {
        // (all of them, because the objects may be the caller's: a `resolve` plugin can return any)
        restoreLiteralRefs([parser.schema, ...loaded.map(_ => _.root)])
      }
    }
    dereferencedSchema = parser.schema as JSONSchema
    if (nonSchemaTargets.length || !isSchema(dereferencedSchema)) {
      // (`values()` is every document read, by path or URL -- typed upstream as if it were one schema)
      rejectNonSchemaTargets(schema, dereferencedSchema, nonSchemaTargets, () => parser.$refs.values() as object)
    }
  }
  if (definitionKeywords.size === 2) {
    mergeDefinitions(resolveNamedAnchors(dereferencedSchema), dereferencedPaths)
  }
  if (!targets) {
    tagExternalDefinitions(wholeDocuments, dereferencedSchema)
  }
  if (judgeLists) {
    rejectNonSchemaLists(dereferencedSchema, dereferencedPaths)
  }
  return {
    dereferencedPaths,
    dereferencedSchema: markSharedNodes(resolveNamedAnchors(dereferencedSchema)),
    externalDocuments: compiledFiles && files,
  }
}

/*
 * A `$ref` with siblings becomes a copy of its target. If the target is still being dereferenced -- it
 * contains the `$ref` -- the `$ref`s right under its keywords (`items`, `additionalProperties`) are copied
 * as they are, and only the target's own are replaced later. The parser would take such a leftover for a
 * cycle that leads nowhere, so it gets what the same object was replaced with in the target.
 */

type RefPlace = {holder: Record<string, unknown>; key: string; ref: object}

function findRefs(roots: unknown[]): RefPlace[] {
  const refs: RefPlace[] = []
  const seen = new Set<unknown>()
  const visit = (node: unknown) => {
    if (!isObjectLike(node) || seen.has(node) || ArrayBuffer.isView(node)) {
      return
    }
    seen.add(node)
    const holder = node as Record<string, unknown>
    for (const key of Object.keys(holder)) {
      const ref = holder[key]
      if (isRef(ref)) {
        refs.push({holder, key, ref})
      }
      visit(ref)
    }
  }
  roots.forEach(visit)
  return refs
}

function resolvedRefs(refs: RefPlace[]): Map<unknown, unknown> {
  return new Map(refs.filter(_ => _.holder[_.key] !== _.ref).map(_ => [_.ref, _.holder[_.key]]))
}

function completeCopies(schema: unknown, resolved: Map<unknown, unknown> | undefined): void {
  if (!resolved?.size) {
    return
  }
  for (const {holder, key, ref} of findRefs([schema])) {
    if (resolved.has(ref)) {
      holder[key] = resolved.get(ref)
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

/*
 * A `$ref` here resolves against the file it is written in, and `$id`/`id` name types. The ref-parser
 * (from 16 on) instead treats a document that declares an `$id`, a draft `$schema` or `openapi: 3.1` as
 * a JSON Schema resource: its relative `$ref`s resolve against the `$id`, and a `#/…` pointer below a
 * nested `$id` against that sub-schema -- so a schema compiled from disk would fetch its neighbours
 * from wherever its `$id` points, and a pointer to the root's definitions from inside a named
 * sub-schema would no longer resolve. It decides that once per document, from the document's root, as
 * each is read in; so each root goes to it without those keywords and gets them back, in place, once
 * every document has been read.
 */

const ID_SCOPE_KEYWORDS = ['$schema', '$id', 'openapi']

export class IdScopeMask {
  private readonly restorers: Array<() => void> = []

  hide<T>(document: T): T {
    if (!isPlainObject(document)) {
      return document
    }
    const root = document as Record<string, unknown>
    const keys = Object.keys(root)
    const hidden = new Map<string, unknown>()
    for (const key of ID_SCOPE_KEYWORDS) {
      if (hasOwn(root, key)) {
        hidden.set(key, root[key])
        delete root[key]
      }
    }
    if (hidden.size) {
      this.restorers.push(() => {
        // back where they were, not behind the others: keyword order is visiting order downstream
        const current = {...root}
        for (const key of keys) {
          delete root[key]
          if (hidden.has(key)) {
            root[key] = hidden.get(key)
          } else if (hasOwn(current, key)) {
            root[key] = current[key]
          }
        }
      })
    }
    return document
  }

  restore(): void {
    this.restorers.forEach(restore => restore())
  }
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
 * What the root's own `$ref` leads to, once every document is read, as far as the ref-parser can
 * tell without dereferencing: undefined when it cannot (a pointer it finds missing, which its own
 * error reports once it dereferences -- so this lookup's failure is not to be collected as one
 * more error under `continueOnError`).
 */
function rootRefTarget(parser: $RefParser, $ref: string, options: $RefOptions): unknown {
  try {
    return parser.$refs.get($ref, {...options, continueOnError: false})
  } catch {
    return undefined
  }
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
 * `$refOptions.parse`) with each `parse` wrapped, so that every file loaded through a `$ref`
 * gets the same pre-dereference rewrites as the schema being compiled, before its own
 * `$ref`s are resolved.
 */
function prenormalizingParsers(configured: $RefOptions['parse'] = {}, prepare: Prepare): $RefOptions['parse'] {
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
        const tap: ParserCallback | undefined = callback && ((error, data) => callback(error, prepare(data, file)))
        const result: unknown = Reflect.apply(parse, this, [file, tap, ...rest])
        return isThenable(result) ? result.then(_ => prepare(_, file)) : prepare(result, file)
      },
    }
  }
  return parsers
}

type ParserCallback = (error: Error | null, data: any) => any
/** What is done to each parsed document before the ref-parser gets it back */
type Prepare = <T>(document: T, file: FileInfo) => T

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

/*
 * The ref-parser cannot see one kind of cycle: a `$ref` with sibling keywords that points back at
 * its own container, when that container was itself entered through such a `$ref`. It merges the
 * target into a fresh object on every visit, so its "seen this object" checks never fire and it
 * nests without end (`#/a/b/b/b/…`). What stops it is the bound it keeps on nesting depth
 * (`dereference.maxDepth`, 500 unless the caller says otherwise; real schemas stay under 100) --
 * reported here with the likelier cause spelled out, and kept by `dereferenceInDocument`, which
 * copies the ref-parser's bookkeeping and so its blind spot, by the same count.
 */

const DEFAULT_MAX_DEPTH = 500

/**
 * The ref-parser's "Maximum dereference depth (N) exceeded at #/…" (nesting, counted from the root) with the
 * likelier cause spelled out; not its namesake for a chain of N `$ref`s, which names a file instead
 */
function tooDeepFromRefParser(error: unknown): ReferenceError | undefined {
  const match =
    error instanceof RangeError && /^Maximum dereference depth \((\d+)\) exceeded at (#.*?)\. This /.exec(error.message)
  return match ? tooDeep(Number(match[1]), match[2]) : undefined
}

function tooDeep(maxDepth: number, path: string): ReferenceError {
  const levels = path.split('/') // root (`#`) first
  return new ReferenceError(
    `$ref nesting goes deeper than ${maxDepth} levels at ${levels.slice(0, 7).join('/')}${levels.length > 7 ? '/…' : ''} -- ` +
      'either a "$ref" with sibling keywords that leads back to its own parent (a cycle the ref resolver ' +
      'cannot detect), or a schema that really nests this deep: then raise $refOptions.dereference.maxDepth.',
  )
}

/*
 * Most schemas reference nothing outside themselves: every `$ref` is a JSON Pointer into the same
 * document. For those, $RefParser's generality (URLs and files, parsers, pointers that lead through
 * other `$ref`s) is all cost -- about a fifth of compile time on a large schema, most of it URL and
 * pointer string handling. `dereferenceInDocument` does what $RefParser does for that case alone, with
 * the same result; `inDocumentTargets` decides, conservatively, whether a document is that case, and
 * everything else goes to $RefParser. (test/resolver.test.ts compares the two.)
 */

type Ref = {$ref: string; [sibling: string]: unknown}

/** What $RefParser treats as a reference (anything else with a `$ref` key is an ordinary object) */
function isRef(value: unknown): value is Ref {
  return isObjectLike(value) && typeof (value as Ref).$ref === 'string' && (value as Ref).$ref !== ''
}

/**
 * `#/...` made of characters that neither URL resolution nor pointer decoding would rewrite (so no
 * `%`, `\`, whitespace, quotes or non-ASCII: pointers with those are left to $RefParser)
 */
const PLAIN_POINTER = /^#\/(?:(?!["%<>\\`])[\x21-\x7e])*$/

/**
 * The target of every distinct `$ref` in the document, provided all of them are plain pointers to an
 * object in the document that resolve without meeting another `$ref` on the way or at the end (the
 * cases where $RefParser does more than look up a path). Undefined if any is anything else: a URL
 * or file, `#`, a named anchor, a pointer through or onto a `$ref`, a missing target.
 */
export function inDocumentTargets(root: JSONSchema): Map<string, object> | undefined {
  if (!isPlainObject(root) || '$ref' in root) {
    return undefined
  }
  const targets = new Map<string, object>()
  const visited = new Set<unknown>()
  /** False as soon as it meets a `$ref` that rules the document out */
  function scan(node: any): boolean {
    if (!isObjectLike(node) || visited.has(node)) {
      return true
    }
    if (ArrayBuffer.isView(node)) {
      return false // binary data, which $RefParser doesn't look into: rare, leave the document to it
    }
    visited.add(node)
    if (isRef(node) && !targets.has(node.$ref)) {
      const target = PLAIN_POINTER.test(node.$ref) && pointerTarget(root, node.$ref)
      if (!target) {
        return false
      }
      targets.set(node.$ref, target)
    }
    return Object.values(node).every(scan) // instance data too, like $RefParser
  }
  return scan(root) ? targets : undefined
}

function isObjectWithoutRef(value: unknown): boolean {
  return isObjectLike(value) && !('$ref' in (value as object))
}

function pointerTarget(root: JSONSchema, pointer: string): object | undefined {
  let node: any = root
  for (const token of pointer.slice(2).split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~')
    if (!isObjectWithoutRef(node) || !hasOwn(node, key)) {
      return undefined
    }
    node = node[key]
  }
  return isObjectWithoutRef(node) ? node : undefined
}

/**
 * Replaces every `{$ref}` in the document with its target (from `targets`), in place, as $RefParser's
 * dereference step would: a `$ref` with sibling keywords becomes a new object, the siblings laid over the
 * target; each replacement is reported to `onDereference`. The bookkeeping is $RefParser's too -- which
 * objects are done, which are on the path from the root, a cache per pointer that is bypassed while its
 * target is on that path -- because it decides which objects get shared and which copied. The report
 * says where the replacement sits, as $RefParser's does.
 *
 * Returns what each `$ref` was replaced with, for `completeCopies`, if any of the copies needs that.
 */
export function dereferenceInDocument(
  root: JSONSchema,
  targets: Map<string, object>,
  onDereference: ($ref: string, schema: JSONSchema, holder: object, key: string) => void,
): Map<unknown, unknown> | undefined {
  type Resolution = {value: object; circular: boolean}
  const visited = new Set<unknown>()
  const parents = new Set<unknown>() // the objects on the path from the root to here
  const cache = new Map<string, Resolution>()
  const resolved = new Map<unknown, unknown>()
  let hasCopyOfAncestor = false
  const trail: string[] = [] // the keys from the root to here ($RefParser's `pathFromRoot`)

  /** Dereferences everything under `node`; true if something in there refers back to an ancestor */
  function crawl(node: any): boolean {
    if (!isObjectLike(node) || visited.has(node)) {
      return false
    }
    visited.add(node)
    parents.add(node)
    let circular = false
    for (const key of Object.keys(node)) {
      if (trail.push(key) > DEFAULT_MAX_DEPTH) {
        throw tooDeep(DEFAULT_MAX_DEPTH, `#/${trail.join('/')}`)
      }
      const value = node[key]
      if (isRef(value)) {
        const resolution = resolve(value)
        node[key] = resolution.value
        resolved.set(value, resolution.value)
        onDereference(value.$ref, resolution.value, node, key)
        circular = resolution.circular || circular
      } else {
        circular = parents.has(value) || crawl(value) || circular
      }
      trail.pop()
    }
    parents.delete(node)
    return circular
  }

  function resolve(ref: Ref): Resolution {
    const extended = Object.keys(ref).length > 1 // sibling keywords next to the `$ref`
    const cached = cache.get(ref.$ref)
    if (cached && !extended) {
      return cached
    }
    const target = targets.get(ref.$ref)!
    const value = extended ? extend(ref, target as Record<string, unknown>) : target
    hasCopyOfAncestor ||= extended && parents.has(target)
    const resolution = {value, circular: parents.has(target) || crawl(value)}
    if (!extended) {
      cache.set(ref.$ref, resolution)
    }
    return resolution
  }

  crawl(root)
  return hasCopyOfAncestor ? resolved : undefined
}

/**
 * A new object with the `$ref`'s sibling keywords, then the target's keywords they don't restate -- and
 * where both give an object for the same keyword, the two merged, the siblings' members winning
 * ($RefParser's `dereference.mergeKeys`, on by default)
 */
function extend(ref: Ref, target: {[key: string]: unknown}): object {
  const merged: Record<string, unknown> = {}
  for (const key of Object.keys(ref)) {
    if (key !== '$ref') {
      merged[key] = ref[key]
    }
  }
  for (const key of Object.keys(target)) {
    if (!hasOwn(merged, key)) {
      merged[key] = target[key]
    } else if (isObjectLike(target[key]) && isObjectLike(merged[key])) {
      merged[key] = deepMerge(target[key], merged[key] as object)
    }
  }
  return merged
}

/** $RefParser's: `source`'s members laid over a copy of `target`'s, recursively; arrays are copied, never merged, nor merged into */
function deepMerge(target: unknown, source: object): object {
  if (!isObjectLike(target)) {
    return source
  }
  if (Array.isArray(source) || Array.isArray(target)) {
    return Array.isArray(source) ? [...source] : {...source}
  }
  const base = target as Record<string, unknown>
  const merged = {...base}
  for (const key of Object.keys(source)) {
    const value = (source as typeof merged)[key]
    merged[key] = Array.isArray(value)
      ? [...value]
      : isObjectLike(value)
        ? deepMerge(hasOwn(base, key) ? base[key] : undefined, value as object)
        : value
  }
  return merged
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown>)?.then === 'function'
}

// A JSON Pointer fragment always starts with "#/" (or is exactly "#"); anything
// else after the "#" is a draft-07 style plain-name anchor.
function isAnchorRef($ref: string): boolean {
  return $ref.startsWith('#') && $ref !== '#' && !$ref.startsWith('#/')
}

/**
 * @apidevtools/json-schema-ref-parser only resolves `$ref`s that are JSON Pointers
 * (`#/...`). It has no support for draft-07 style named anchors, where a subschema
 * declares `$id: "#name"` and other parts of the document reference it via
 * `$ref: "#name"` -- those `$ref`s are left completely untouched by the parser
 * (@see https://github.com/APIDevTools/json-schema-ref-parser/issues/97), and would
 * otherwise crash the parser downstream.
 *
 * Find every such anchor in the already-dereferenced schema, and rewrite any matching
 * `$ref` in place to point at the same schema node -- the same substitution the
 * ref-parser itself performs for an ordinary (possibly circular) JSON Pointer `$ref`,
 * which the rest of the pipeline already knows how to handle. Returns the (possibly
 * new) root schema, in case the root itself was a named-anchor `$ref`.
 */
function resolveNamedAnchors(schema: JSONSchema): JSONSchema {
  const anchors = new Map<string, JSONSchema>()
  eachSchemaNode(schema, node => {
    if (typeof node.$id === 'string' && isAnchorRef(node.$id) && !anchors.has(node.$id)) {
      anchors.set(node.$id, node)
    }
  })
  if (!anchors.size) {
    return schema
  }

  // An anchor's own node can itself be an alias for another anchor
  // (`$id: "#b", $ref: "#a"`); follow those chains up front so every map entry
  // ends up pointing at a concrete (non-`$ref`) node.
  function resolveChain($ref: string, seen = new Set<string>()): JSONSchema {
    const node = anchors.get($ref)!
    if (typeof node.$ref === 'string' && anchors.has(node.$ref) && !seen.has($ref)) {
      return resolveChain(node.$ref, seen.add($ref))
    }
    return node
  }
  for (const name of anchors.keys()) {
    anchors.set(name, resolveChain(name))
  }

  let resolvedRoot = schema
  eachSchemaNode(schema, (node, replace) => {
    if (typeof node.$ref === 'string' && anchors.has(node.$ref)) {
      const target = anchors.get(node.$ref)!
      if (node === schema) {
        resolvedRoot = target
      }
      replace(target)
    }
  })
  return resolvedRoot
}
