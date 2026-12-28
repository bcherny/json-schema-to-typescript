import {basename, dirname, extname, normalize, sep, posix} from 'path'
import {Intersection, JSONSchema, JSONSchemaTypeName, LinkedJSONSchema, NormalizedJSONSchema} from './types/JSONSchema'
import {isPlainObject} from './objects'
import {decodePercent, decodeSegment} from './pointer'
import {styleText} from 'util'
import {JSONSchema4} from 'json-schema'
import {
  binaryTag,
  CORE_SCHEMA,
  load as loadYaml,
  loadAll,
  mergeTag,
  omapTag,
  pairsTag,
  setTag,
  timestampTag,
} from 'js-yaml'
import type {Options} from './'
import {
  CONTAINER_KEYWORDS,
  JSON_DATA_KEYWORDS,
  KEYWORDS,
  NOT_SCANNED_FOR_DEFINITIONS,
  SCHEMA_MAP_KEYWORDS,
  SUBSCHEMA_KEYWORDS,
} from './keywords'

export {isPlainObject}

function traverseObjectKeys(
  obj: LinkedJSONSchema,
  parent: LinkedJSONSchema,
  callback: TraverseCallback,
  processed: Set<LinkedJSONSchema>,
  scan: boolean,
) {
  for (const k of Object.keys(obj)) {
    const child = obj[k]
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      traverse(child, callback, processed, k, parent, scan)
    }
  }
}

function traverseArray(
  arr: LinkedJSONSchema[],
  parent: LinkedJSONSchema,
  callback: TraverseCallback,
  processed: Set<LinkedJSONSchema>,
  scan: boolean,
) {
  arr.forEach((s, k) => traverse(s, callback, processed, k.toString(), parent, scan))
}

/**
 * Gets each schema along with the key it is held under (if in a map or list) and the schema it
 * belongs to (`null` for the root; for what the definitions scan finds, the object scanned)
 */
type TraverseCallback = (schema: LinkedJSONSchema, key: string | null, parent: LinkedJSONSchema | null) => void

/** `schema` and what it is made of: the schemas in its `allOf`, `anyOf`, `oneOf` and `extends`, at any depth */
export function withParts(schema: LinkedJSONSchema): LinkedJSONSchema[] {
  const parts = new Set([schema])
  for (const {allOf, anyOf, extends: bases, oneOf} of parts) {
    ;[allOf, anyOf, bases, oneOf].flat().forEach(_ => isPlainObject(_) && parts.add(_ as LinkedJSONSchema))
  }
  return [...parts]
}

/**
 * Whether `key` has a `default` in `schema`, or in what it is made of. `removeOptionalIfDefaultExists` then makes it
 * required. (A schema that this one is a part of doesn't count: a definition has one type, whatever refers to it.)
 */
export function hasDefault(schema: LinkedJSONSchema, key: string): boolean {
  return withParts(schema).some(({properties}) => {
    const property = properties && hasOwn(properties, key) ? properties[key] : undefined
    return property !== undefined && isPlainObject(property) && 'default' in property
  })
}

/** Each subschema keyword's position in `traverse`'s visiting order; -1 for the keywords it passes over */
const KEYWORD_ORDER = new Map<string, number>([
  ...[...NOT_SCANNED_FOR_DEFINITIONS].map(keyword => [keyword, -1] as const),
  ...SUBSCHEMA_KEYWORDS.map(([keyword], order) => [keyword, order] as const),
])

/**
 * Visits a schema and its subschemas: what is under the keywords that hold those.
 *
 * Schemas can technically sit under any other key too (OpenAPI's `components`), and are found through the
 * `$ref`s that lead to them. For before those are resolved, `scan` looks for them under every other key.
 */
export function traverse(
  schema: LinkedJSONSchema,
  callback: TraverseCallback,
  processed = new Set<LinkedJSONSchema>(),
  key: string | null = null,
  parent: LinkedJSONSchema | null = null,
  scan = false,
): void {
  // (it may be the caller's own: see `cloneDeepPlain`)
  if (isOpaque(schema)) {
    return
  }

  // Handle recursive schemas (one lookup, not a `has` and an `add`: most nodes are new)
  const {size} = processed
  if (processed.add(schema).size === size) {
    return
  }

  callback(schema, key, parent)

  // One look at the node's own keys (rather than a probe for every subschema keyword there is,
  // most of which any one node lacks) finds the subschema keywords it has, visited first in
  // keyword-table order, and whether there are keys that definitions may technically sit under,
  // visited after. The keywords are a bit each, as a list for each node adds up in a large schema.
  const keys = Object.keys(schema)
  let subschemaKeywords = 0
  let hasOtherKeys = false
  for (const key of keys) {
    const order = KEYWORD_ORDER.get(key)
    if (order === undefined) {
      hasOtherKeys = true
    } else if (order >= 0) {
      subschemaKeywords |= 1 << order
    }
  }

  for (; subschemaKeywords; subschemaKeywords &= subschemaKeywords - 1) {
    const i = 31 - Math.clz32(subschemaKeywords & -subschemaKeywords) // (the lowest bit)
    const [keyword, holds] = SUBSCHEMA_KEYWORDS[i]
    const child = schema[keyword]
    if (!child) {
      continue
    }
    switch (holds) {
      case 'schema':
        traverse(child, callback, processed, null, schema, scan)
        break
      case 'schemaOrBoolean':
        if (typeof child === 'object') {
          traverse(child, callback, processed, null, schema, scan)
        }
        break
      case 'schemaOrSchemaArray':
        if (Array.isArray(child)) {
          traverseArray(child, schema, callback, processed, scan)
        } else {
          traverse(child, callback, processed, null, schema, scan)
        }
        break
      case 'schemaArray':
        if (Array.isArray(child)) {
          traverseArray(child, schema, callback, processed, scan)
        } else if (typeof child === 'object') {
          // a `$ref` standing in for the whole list, until dereferenced (the resolver judges what it led to)
          traverse(child, callback, processed, null, schema, scan)
        }
        break
      case 'schemaMap':
        traverseObjectKeys(child, schema, callback, processed, scan)
        break
    }
  }
  const intersection = (schema as NormalizedJSONSchema)[Intersection]
  if (intersection && Array.isArray(intersection.allOf)) {
    traverseArray(intersection.allOf, schema, callback, processed, scan)
  }

  for (const key of hasOtherKeys ? keys : []) {
    const child = schema[key]
    if (!child || typeof child !== 'object' || KEYWORD_ORDER.has(key)) {
      continue
    }
    if (key === 'extends' && !Array.isArray(child)) {
      traverse(child, callback, processed, null, schema, scan)
    } else if (key === 'extends') {
      traverseObjectKeys(child, schema, callback, processed, scan)
    } else if (scan) {
      traverseObjectKeys(child, child, callback, processed, scan)
    }
  }
}

/**
 * Calls `visit` once with each plain object reachable from `schema`, outside instance data (`enum`, `default`...).
 * Where `traverse` knows which keywords hold schemas, this walk is keyword-agnostic: container objects such as a
 * `properties` map are visited too.
 */
export function eachSchemaNode(
  schema: unknown,
  visit: (node: JSONSchema) => void,
  seen = new Set<unknown>(),
  isMap = false,
): void {
  if (!schema || typeof schema !== 'object' || isOpaque(schema) || seen.has(schema)) {
    return
  }
  seen.add(schema)
  if (!Array.isArray(schema)) {
    visit(schema as JSONSchema)
  }

  for (const childKey of Object.keys(schema)) {
    const child = (schema as any)[childKey]
    // instance data, never a nested schema, so an `$id`/`$ref` (or anything else) found
    // underneath is not schema vocabulary (but in a map, `const` is the name of a schema)
    if (child && typeof child === 'object' && (isMap || !JSON_DATA_KEYWORDS.has(childKey))) {
      eachSchemaNode(child, visit, seen, !isMap && isSchemaMap(childKey, child, schema))
    }
  }
}

/**
 * Tells a map of schemas from a schema that is itself called `properties` (under a key like OpenAPI's
 * `schemas`). `{properties: {const: {}}}` could be either, and counts as a map if there is a keyword of
 * another kind beside `properties`.
 */
function isSchemaMap(key: string, value: object, parent: object): boolean {
  return (
    SCHEMA_MAP_KEYWORDS.has(key) &&
    Object.values(value).every(member => typeof member === 'boolean' || isPlainObject(member)) &&
    (Object.keys(value).some(name => !JSON_DATA_KEYWORDS.has(name)) ||
      Object.keys(parent).some(sibling => KEYWORD_ORDER.has(sibling) && !SCHEMA_MAP_KEYWORDS.has(sibling)))
  )
}

/**
 * What a `$ref` calls its target, a file or part of one. Eg. `foo/bar/baz.json` => `baz`, and `user.v1.json` => `user.v1`
 *
 * `$ref`s that point into a document (eg `other.json#/definitions/v1.Foo` or
 * `#/definitions/v1.Foo`) are not file paths, so the part after `#` is a JSON
 * Pointer, not a filename with an extension: any `.` it contains is part of the
 * name and must not be stripped as though it were a file extension.
 */
export function justName(filename = ''): string {
  const hashIndex = filename.indexOf('#')
  if (hashIndex !== -1) {
    return decodeSegment(basename(filename.slice(hashIndex + 1)))
  }
  return stripExtension(decodePercent(basename(filename.replace(/\?.*$/, ''))))
}

/**
 * The name that `compile` was given, without its extension if it is a file's. Only these are: all of `user.v1` is
 * the name.
 */
export function stripSchemaExtension(name: string): string {
  return name.replace(/\.(json|json5|jsonc|jsonschema|ya?ml|[cm]?[jt]s)$/i, '')
}

/** The path without its file's extension, whatever that is */
export function stripExtension(filename: string): string {
  return filename.slice(0, filename.length - extname(filename).length)
}

/** The Latin letters up to U+017F that Unicode doesn't define as a basic letter with an accent */
const LATIN_LETTERS: Record<string, string> = Object.fromEntries(
  (
    'Æ:Ae Ð:D Ø:O Þ:Th ß:ss æ:ae ð:d ø:o þ:th Đ:D đ:d Ħ:H ħ:h ı:i Ĳ:IJ ĳ:ij ĸ:k Ŀ:L ŀ:l Ł:L ł:l ' +
    "ŉ:'n Ŋ:N ŋ:n Œ:Oe œ:oe Ŧ:T ŧ:t ſ:s"
  )
    .split(' ')
    .map(_ => _.split(':')),
)

/**
 * Accented Latin letters as basic ones: `é` => `e`, `ß` => `ss`. Goes no further than U+017F, since
 * more would rename the types of existing schemas.
 */
function deburr(string: string): string {
  return string
    .replace(/[\u00c0-\u017f]/g, letter => LATIN_LETTERS[letter] ?? letter.normalize('NFD'))
    .replace(/[\u0300-\u036f\u20d0-\u20ff\ufe20-\ufe2f]/g, '')
}

/** (`ẖ` has no capital of its own: it is an `H` with a mark after it. The capitals of Georgian are no ES5 letters) */
function upperCase(string: string): string {
  return deburr(string.replace(/[^\u10d0-\u10ff]+/g, _ => _.toUpperCase()).normalize('NFC'))
}

/**
 * Convert a string that might contain spaces or special characters to one that
 * can safely be used as a TypeScript interface or enum name. Empty if nothing in it can.
 *
 * Letters of every script stay, as TypeScript allows: https://tc39.es/ecma262/#prod-IdentifierName. (Except those
 * past U+FFFF, such as `𠮷`: with `target: ES5`, it takes none of them.)
 * Accented Latin ones become basic ones (`Café` => `Cafe`).
 */
export function toSafeString(string: string): string {
  let name = safeStrings.get(string)
  if (name === undefined) {
    if (typeof string !== 'string' || string.length > MAX_LENGTH) {
      return makeSafe(string)
    }
    // (a new string, as one that is a part of another keeps all of that in memory: a whole YAML file)
    string = string.split('').join('')
    name = makeSafe(string)
    if (safeStrings.size >= MAX_SAFE_STRINGS) {
      safeStrings.clear()
    }
    safeStrings.set(string, name)
  }
  return name
}

/** What `toSafeString` returned: a schema has the same few names in it many times over */
const safeStrings = new Map<string, string>()
const MAX_SAFE_STRINGS = 10_000
const MAX_LENGTH = 200

function makeSafe(string: string): string {
  const name =
    // one form for `é`, whether it was typed as one character or two; then without its accent
    deburr(String(string ?? '').normalize('NFC'))
      // replace chars which are not valid for typescript identifiers with whitespace
      // (and punctuation such as `·`, which is valid but no part of a word)
      .replace(/^\s*[^\p{ID_Start}_$]|[^\p{ID_Continue}$]|[^\p{L}\p{M}\p{N}_$]|[\u{10000}-\u{10ffff}]/gu, ' ')
      // a mark is part of the letter before it. The one after an emoji is invisible
      .replace(/\p{Variation_Selector}/gu, '')
      .replace(/(^|[\s_$])\p{M}+/gu, '$1')
      // uppercase leading underscores followed by lowercase
      .replace(/^_\p{Ll}/gu, upperCase)
      // remove non-leading underscores followed by lowercase (convert snake_case)
      .replace(/_\p{Ll}/gu, match => upperCase(match.slice(1)))
      // uppercase letters after digits, dollars (not `[\d$]+`, nor `\s+` below: a long run of them would take quadratic time)
      .replace(/[\d$]\p{L}/gu, upperCase)
      // uppercase first letter after whitespace
      .replace(/\s\p{L}/gu, match => upperCase(match.trim()))
      // remove remaining whitespace
      .replace(/\s/g, '')
      // strip any leading digits and combining marks: they're valid elsewhere in an identifier, but
      // never as the first character (this can be exposed after prior chars are stripped above)
      .replace(/^[^\p{ID_Start}_$]+/u, '')
  return name.replace(/^./u, upperCase)
}

/** Whether `comment` has a JSDoc tag: TypeScript reads one (`@word`) at the start of a line or after a space */
export function hasTag(comment: string): boolean {
  return /(^|\s)@\w/.test(comment)
}

/** Whether `key` matches `pattern`, an (unanchored, ECMA-262) JSON-Schema regex; one JS can't compile matches nothing */
/**
 * The only keys that an object can have, if its `propertyNames` lists them. Not if there are too many to print, since
 * lists in each other's `additionalProperties` multiply, nor next to draft 3's `extends`, which may declare some
 */
export function allowedNames(schema: LinkedJSONSchema): string[] | undefined {
  const names = hasOwn(schema, 'propertyNames') && !schema.extends ? stringsIn(schema.propertyNames) : undefined
  return names && countNames(schema) <= MAX_NAMES ? names : undefined
}

const MAX_NAMES = 10_000

function countNames(schema: unknown, seen = new Set<unknown>()): number {
  if (!isPlainObject(schema) || seen.has(schema)) {
    return 1
  }
  seen.add(schema)
  const {propertyNames, additionalProperties} = schema as LinkedJSONSchema
  return (stringsIn(propertyNames)?.length || 1) * countNames(additionalProperties, seen)
}

/** All strings that are valid, if a schema lists them */
function stringsIn(schema: unknown, seen: unknown[] = []): string[] | undefined {
  if (schema === false) {
    return []
  }
  if (!isPlainObject(schema) || seen.includes(schema)) {
    return undefined
  }
  const {const: value, enum: values, type, allOf, anyOf} = schema as LinkedJSONSchema
  if (value !== undefined || Array.isArray(values)) {
    return [...new Set<unknown>(value === undefined ? values : [value])].filter(_ => typeof _ === 'string')
  }
  if (type === 'null') {
    return []
  }
  const listsIn = (members: unknown) =>
    Array.isArray(members) ? members.map(_ => stringsIn(_, [...seen, schema])) : [undefined]
  // (`nullable` next to an `enum`, and a `description` next to a `$ref`, make these)
  const lists = listsIn(anyOf)
  return lists.every(_ => _ !== undefined) ? [...new Set(lists.flat())] : listsIn(allOf).find(_ => _ !== undefined)
}

export function testPattern(pattern: string, key: string): boolean {
  for (const flags of ['u', '']) {
    try {
      return new RegExp(pattern, flags).test(key)
    } catch {}
  }
  return false
}

export function error(...messages: any[]): void {
  if (!process.env.VERBOSE) {
    return console.error('error:', ...messages)
  }
  console.error(stylize('red', 'error', process.stderr), ...messages)
}

const LOG_STYLES = {
  blue: ['whiteBright', 'bgBlue'],
  cyan: ['whiteBright', 'bgCyan'],
  green: ['whiteBright', 'bgGreen'],
  magenta: ['whiteBright', 'bgMagenta'],
  red: ['whiteBright', 'bgRedBright'],
  white: ['black', 'bgWhite'],
  yellow: ['whiteBright', 'bgYellow'],
} as const

type LogStyle = keyof typeof LOG_STYLES

/** Colored if `stream`, where the text is going, is a terminal (`NO_COLOR` and `FORCE_COLOR` are respected) */
function stylize(style: LogStyle, text: string, stream: NodeJS.WriteStream): string {
  try {
    return styleText(LOG_STYLES[style], text, {stream})
  } catch {
    return text // not a stream that `styleText` knows: a stand-in for stdout, or Cloudflare Workers' own
  }
}

/**
 * Whether `log()` prints: the VERBOSE environment variable, re-read at the start of every
 * `compile()` (`readVerbose`) rather than on every call -- `log()` is called for every schema
 * node and every generated type, and a `process.env` read is not free.
 */
let verbose = Boolean(process.env.VERBOSE)

export function readVerbose(): void {
  verbose = Boolean(process.env.VERBOSE)
}

export function log(style: LogStyle, title: string, ...messages: unknown[]): void {
  if (!verbose) {
    return
  }
  let lastMessage = null
  if (messages.length > 1 && typeof messages[messages.length - 1] !== 'string') {
    lastMessage = messages.splice(messages.length - 1, 1)
  }
  console.info(stylize('cyan', 'debug', process.stdout), stylize(style, title, process.stdout), ...messages)
  if (lastMessage) {
    console.dir(lastMessage, {depth: 6, maxArrayLength: 6})
  }
}

/*
the following logic determines the out path by comparing the in path to the users specified out path.
For example, if input directory MultiSchema looks like:
  MultiSchema/foo/a.json
  MultiSchema/bar/fuzz/c.json
  MultiSchema/bar/d.json
And the user wants the outputs to be in MultiSchema/Out, then this code will be able to map the inner directories foo, bar, and fuzz into the intended Out directory like so:
  MultiSchema/Out/foo/a.json
  MultiSchema/Out/bar/fuzz/c.json
  MultiSchema/Out/bar/d.json
*/
export function pathTransform(outputPath: string, inputPath: string, filePath: string): string {
  const inPathList = normalize(inputPath).split(sep)
  const filePathList = dirname(normalize(filePath)).split(sep)
  const filePathRel = filePathList.filter((f, i) => f !== inPathList[i])

  return posix.join(posix.normalize(outputPath), ...filePathRel)
}

export function hasType(schema: JSONSchema, type: JSONSchemaTypeName): boolean {
  return schema.type === type || (Array.isArray(schema.type) && schema.type.includes(type))
}

// `any` was a type in draft 3, which also allowed custom ones; those are not supported, as they read like typos:
// https://datatracker.ietf.org/doc/html/draft-zyp-json-schema-03#section-5.1
export const TYPE_NAMES = new Set<unknown>([
  'any',
  'array',
  'boolean',
  'integer',
  'null',
  'number',
  'object',
  'string',
  null,
])

type TypeKeyword = JSONSchemaTypeName | JSONSchemaTypeName[]

/**
 * The one type in a `type` list of one, else `type` as it is. Draft 3 allows a schema in the list.
 * All that is read of it is its own `type`: with none, anything goes.
 */
export function unwrapType(type: TypeKeyword | undefined): TypeKeyword | undefined {
  if (!Array.isArray(type) || type.length !== 1) {
    return type
  }
  const only: unknown = type[0]
  return isPlainObject(only) ? (only as JSONSchema).type : type[0]
}

/**
 * What is left of `schema`'s `type` once a schema of type `bound` must hold too (`integer` being
 * the whole-number part of `number`): `false` if no type is left, the narrower `type` if some of
 * it goes, `undefined` if `bound` takes nothing away (or `schema` declares no `type` to narrow).
 * What names no type at all stays, for the parser to report.
 */
export function narrowType(schema: JSONSchema | boolean, bound: TypeKeyword): TypeKeyword | false | undefined {
  const type = typeof schema === 'object' && schema ? unwrapType(schema.type) : undefined
  if (type === undefined || type === 'any') {
    return undefined
  }
  const bounds: readonly JSONSchemaTypeName[] = Array.isArray(bound) ? bound : [bound]
  if (bounds.includes('any')) {
    return undefined
  }
  const types: readonly JSONSchemaTypeName[] = Array.isArray(type) ? type : [type]
  const narrowed = types.flatMap((name): JSONSchemaTypeName[] =>
    bounds.includes(name) ||
    (name === 'integer' && bounds.includes('number')) ||
    !(TYPE_NAMES.has(name) || (Array.isArray(type) && isPlainObject(name)))
      ? [name]
      : name === 'number' && bounds.includes('integer')
        ? ['integer']
        : [],
  )
  if (!narrowed.length) {
    return false
  }
  if (narrowed.length === types.length && narrowed.every((name, i) => name === types[i])) {
    return undefined
  }
  return narrowed.length === 1 ? narrowed[0] : narrowed
}

/**
 * Whether a value of type `bound` can match `schema` as far as `type`s go: its own, and those of
 * its `anyOf`/`oneOf` members (a boolean schema admits everything or nothing).
 */
export function admitsType(schema: JSONSchema | boolean, bound: TypeKeyword, seen = new Set<JSONSchema>()): boolean {
  if (typeof schema !== 'object' || !schema || seen.has(schema)) {
    return schema !== false
  }
  if (narrowType(schema, bound) === false) {
    return false
  }
  seen.add(schema)
  return (['anyOf', 'oneOf'] as const).every(
    key => schema[key]?.some(member => admitsType(member, bound, seen)) ?? true,
  )
}

export function hasOwn(object: unknown, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

// Schema keys are attacker/document-controlled and may include names like
// `__proto__`: plain `obj[key] = value` assignment goes through the prototype
// chain's setters, so a `__proto__` key would reassign obj's actual prototype
// instead of setting a data property. Define the property directly instead.
export function setOwn(obj: object, key: string, value: unknown): void {
  Object.defineProperty(obj, key, {value, writable: true, enumerable: true, configurable: true})
}

/**
 * Whether a node `traverse` visits is a schema: anything at a subschema keyword is, whatever its
 * key; what the definitions scan finds one level under some other key is unless it is one of that
 * object's containers (its `properties` map, say)
 */
export function isSchemaLike(schema: unknown, parent: JSONSchema | null): schema is LinkedJSONSchema {
  if (!isPlainObject(schema)) {
    return false
  }
  if (parent === null) {
    return true
  }
  for (const keyword of CONTAINER_KEYWORDS) {
    if (parent[keyword] === schema) {
      return false
    }
  }
  return true
}

/**
 * js-yaml@5 loads with CORE_SCHEMA by default, which drops the extra tags that
 * js-yaml@4's default schema carried. Re-add exactly those tags so that YAML
 * schemas keep parsing the way they did under js-yaml@4.
 *
 * Note that YAML11_SCHEMA is NOT the right choice here: on top of these tags it
 * also enables the YAML 1.1 scalar notations, under which `y`, `n`, `yes`, `no`,
 * `on` and `off` resolve to booleans, `0777` is octal, and `12:30` is
 * sexagesimal. That silently rewrites property names (a property called `y`
 * becomes `true`) and enum values, which js-yaml@4 never did.
 */
const JS_YAML_4_SCHEMA = CORE_SCHEMA.withTags(mergeTag, timestampTag, binaryTag, omapTag, pairsTag, setTag)

/**
 * A mistake in the input or the options, not a fault in the program: the message says what to fix,
 * so a caller can show it on its own (the CLI prints it without a stack). Thrown by
 * `parseFileAsJSONSchema`, `validateOptions`, and for an input that is no schema at all.
 */
export class UserError extends Error {}

/** A schema that breaks one of the validator's rules */
export class ValidationError extends Error {}

/** A file that is not even JSON or YAML */
export class SyntaxMistake extends UserError {
  constructor(
    message: string,
    readonly language: 'JSON' | 'YAML',
  ) {
    super(message)
  }
}

/** The same, where a `ReferenceError` was thrown before there was `UserError`: callers may look for one */
export class UserReferenceError extends ReferenceError {}

/** Like `Promise.all`, but of several errors it always throws that of the first promise, and not whichever came first */
export async function allInOrder<T>(promises: Promise<T>[]): Promise<T[]> {
  return (await Promise.allSettled(promises)).map(_ => {
    if (_.status === 'rejected') {
      throw _.reason
    }
    return _.value
  })
}

/** Throws `e`, and says which of several files it is about if it doesn't already */
export function throwNamed(e: unknown, file: string): never {
  const isUnnamed = isStackOverflow(e) || (isUserError(e) && !(e instanceof RefError && e.file))
  // (`a.json` isn't named by `../data.json`)
  const isNamed =
    e instanceof Error &&
    e.message
      .split(file)
      .some(
        (before, i, parts) =>
          i < parts.length - 1 && /(^|[\s"'`(])$/.test(before) && /^($|[\s"'`),:;]|\.(\s|$))/.test(parts[i + 1]),
      )
  if (isUnnamed && !isNamed) {
    e.message += ` (in ${file})`
  }
  throw e
}

export function isStackOverflow(e: unknown): e is RangeError {
  return e instanceof RangeError && /call stack/i.test(e.message)
}

export function isUserError(e: unknown): e is Error {
  return e instanceof UserError || e instanceof UserReferenceError
}

/** Whether what `$ref` leads to is there to be referred to, rather than a part of another schema */
export function leadsToDefinition($ref: string): boolean {
  const pointer = $ref.split('#')[1] ?? ''
  if (pointer === '' || pointer === '/') {
    return true // (a whole file)
  }
  const [group, key] = pointer.split('/').slice(-2).map(decodeSegment)
  return (
    key !== undefined &&
    (group === 'definitions' || group === '$defs' || (!hasOwn(KEYWORDS, group) && !hasOwn(KEYWORDS, key)))
  )
}

/** A `$ref` that leads nowhere, or to a file that can't be read. `file` is the one at fault, unless that is the schema being compiled */
export class RefError extends UserError {
  constructor(
    message: string,
    readonly file?: string,
    readonly cause?: unknown,
    /** Whether that is because there is no such file */
    readonly isMissing = false,
  ) {
    super(message)
  }
}

/** Undefined if there is nothing in it. Dates are strings, as in JSON, unless it needs one of js-yaml@4's other tags */
export function parseYAML(text: string): unknown {
  try {
    return loadYaml(text, {schema: CORE_SCHEMA.withTags(mergeTag)})
  } catch {}
  try {
    return loadYaml(text, {schema: JS_YAML_4_SCHEMA})
  } catch (e) {
    try {
      if (!loadAll(text, {schema: JS_YAML_4_SCHEMA}).length) {
        return undefined // (only comments)
      }
    } catch {}
    throw e
  }
}

export function parseFileAsJSONSchema(filename: string | null, contents: string): JSONSchema4 {
  contents = contents.replace(/^\uFEFF/, '') // (the byte order mark that some editors on Windows add)
  if (filename != null && (filename.endsWith('.yaml') || filename.endsWith('.yml'))) {
    try {
      return loadYaml(contents, {schema: JS_YAML_4_SCHEMA}) as JSONSchema4
    } catch (e) {
      // js-yaml's message carries the reason, the position and a caret under the offending line
      throw new SyntaxMistake(`Error parsing YAML in file "${filename}": ${messageOf(e)}`, 'YAML')
    }
  }
  try {
    return JSON.parse(contents)
  } catch (e) {
    // JSON.parse's message quotes the text around the error (a line break in it would break the
    // line) and, where it can, says the line and column
    const reason = messageOf(e).replace(/[\r\n]/g, c => (c === '\n' ? '\\n' : '\\r'))
    throw new SyntaxMistake(
      `Error parsing JSON ${filename == null ? 'from standard input' : `in file "${filename}"`}: ${reason}`,
      'JSON',
    )
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** The TypeScript type the `formatTypes` option maps this schema's `format` to, if any */
export function formatTypeOf(schema: JSONSchema, options: Options): string | undefined {
  return typeof schema.format === 'string' && Object.prototype.hasOwnProperty.call(options.formatTypes, schema.format)
    ? options.formatTypes[schema.format]
    : undefined
}

/**
 * Deep-copies a schema so that compiling never touches the caller's object.
 * Arrays, plain objects and class instances are copied by their own enumerable keys. Any
 * other value (see `isOpaque`) is carried over by reference. A node reachable along several paths, or through
 * a cycle, is copied exactly once, so the copy shares structure wherever the input does.
 */
export function cloneDeepPlain<T>(value: T, copies = new Map<object, unknown>()): T {
  if (typeof value !== 'object' || value === null) {
    return value
  }
  const copied = copies.get(value)
  if (copied !== undefined) {
    return copied as T
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = new Array(value.length)
    copies.set(value, copy)
    for (let i = 0; i < value.length; i++) {
      copy[i] = cloneDeepPlain(value[i], copies)
    }
    return copy as T
  }
  if (isOpaque(value)) {
    return value
  }
  if (!isPlainObject(value)) {
    const instance = Object.create(Object.getPrototypeOf(value))
    copies.set(value, instance)
    for (const key of Reflect.ownKeys(value)) {
      if (Object.prototype.propertyIsEnumerable.call(value, key)) {
        const member = cloneDeepPlain((value as Record<PropertyKey, unknown>)[key], copies)
        // (not by assignment, which could run into an accessor of the class)
        Object.defineProperty(instance, key, {value: member, writable: true, enumerable: true, configurable: true})
      }
    }
    return instance
  }
  const copy: Record<string, unknown> = {}
  copies.set(value, copy)
  for (const key of Object.keys(value)) {
    const member = cloneDeepPlain((value as Record<string, unknown>)[key], copies)
    if (member === undefined) {
      continue // JSON has no `undefined`: `{enum: undefined}`, written in code, is `{}`
    }
    if (key === '__proto__') {
      // An own `__proto__` key (JSON.parse makes those) must stay an own key, not set the prototype
      Object.defineProperty(copy, key, {value: member, writable: true, enumerable: true, configurable: true})
    } else {
      copy[key] = member
    }
  }
  return copy as T
}

/**
 * Whether an object holds its data somewhere other than under its keys, as those of the language and
 * the platform do: a date, a `Map`, a `URL`... It can be a value in a schema, but not a schema.
 */
export function isOpaque(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !isPlainObject(value) &&
    Object.prototype.toString.call(value) !== '[object Object]'
  )
}
