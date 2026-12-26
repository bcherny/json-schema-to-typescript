import {basename, dirname, extname, normalize, sep, posix} from 'path'
import {Intersection, JSONSchema, JSONSchemaTypeName, LinkedJSONSchema, NormalizedJSONSchema} from './types/JSONSchema'
import {memoize} from './memoize'
import {isPlainObject} from './objects'
import {styleText} from 'util'
import {JSONSchema4} from 'json-schema'
import {binaryTag, CORE_SCHEMA, load as loadYaml, mergeTag, omapTag, pairsTag, setTag, timestampTag} from 'js-yaml'
import type {Options} from './'
import {
  CONTAINER_KEYWORDS,
  JSON_DATA_KEYWORDS,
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
  // keyword-table order, and the keys that definitions may technically sit under, visited after
  const subschemaKeywords: number[] = []
  const otherKeys: string[] = []
  for (const key of Object.keys(schema)) {
    const order = KEYWORD_ORDER.get(key)
    if (order === undefined) {
      otherKeys.push(key)
    } else if (order >= 0) {
      subschemaKeywords.push(order)
    }
  }

  if (subschemaKeywords.length > 1) {
    subschemaKeywords.sort((a, b) => a - b)
  }
  for (const i of subschemaKeywords) {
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

  for (const key of otherKeys) {
    const child = schema[key]
    if (!child || typeof child !== 'object') {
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
 * Walks every object/array reachable from `schema`, invoking `visit` on each plain
 * object node found outside instance data (`enum`, `default`...). `replace` swaps the node out in
 * its parent container, in place (a no-op for the root node, which has no parent).
 * Where `traverse` knows which keywords hold schemas and visits each node once, this
 * walk is keyword-agnostic (container objects such as a `properties` map are visited
 * too) and per occurrence:
 *
 * the same node object can be reachable from more than one parent/key (eg. two
 * schemas sharing a `$ref` node via a YAML alias, or a node the ref-parser already
 * folded into a cycle), so `visit` runs for every occurrence. Only the recursion
 * into a node's children is guarded against repeating -- via `seen` -- to keep
 * cycles from looping forever.
 */
export function eachSchemaNode(
  schema: unknown,
  visit: (node: JSONSchema, replace: (nextNode: JSONSchema) => void) => void,
  seen = new Set<unknown>(),
  parent?: any,
  key?: string,
  isMap = false,
): void {
  if (!schema || typeof schema !== 'object' || isOpaque(schema)) {
    return
  }

  if (!Array.isArray(schema)) {
    visit(schema as JSONSchema, nextNode => {
      if (parent) {
        parent[key!] = nextNode
      }
    })
  }

  if (seen.has(schema)) {
    return
  }
  seen.add(schema)

  for (const childKey of Object.keys(schema)) {
    // instance data, never a nested schema, so an `$id`/`$ref` (or anything else) found
    // underneath is not schema vocabulary (but in a map, `const` is the name of a schema)
    if (!isMap && JSON_DATA_KEYWORDS.has(childKey)) {
      continue
    }
    const child = (schema as any)[childKey]
    if (child && typeof child === 'object') {
      eachSchemaNode(child, visit, seen, schema, childKey, !isMap && isSchemaMap(childKey, child, schema))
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
 * Eg. `foo/bar/baz.json` => `baz`
 *
 * `$ref`s that point into a document (eg `other.json#/definitions/v1.Foo` or
 * `#/definitions/v1.Foo`) are not file paths, so the part after `#` is a JSON
 * Pointer, not a filename with an extension: any `.` it contains is part of the
 * name and must not be stripped as though it were a file extension.
 */
export function justName(filename = ''): string {
  const hashIndex = filename.indexOf('#')
  if (hashIndex !== -1) {
    return basename(filename.slice(hashIndex + 1))
  }
  return stripExtension(basename(filename))
}

/**
 * The name for a root schema that carries none of its own: the file's name as an identifier,
 * or a placeholder when nothing of it can be one (stdin, a file called `2024.json`).
 */
export function rootNameFromFile(fileName: string): string {
  return toSafeString(justName(fileName)) || 'NoName'
}

/** The name a schema asks for, before `generateName` makes it safe and unique */
export function nameOf(
  schema: LinkedJSONSchema,
  keyNameFromDefinition: string | undefined,
  options: Options,
): string | undefined {
  return options.customName?.(schema, keyNameFromDefinition) || schema.title || schema.$id || keyNameFromDefinition
}

/**
 * Avoid appending "js" to top-level unnamed schemas
 */
export function stripExtension(filename: string): string {
  return filename.replace(extname(filename), '')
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

/**
 * Convert a string that might contain spaces or special characters to one that
 * can safely be used as a TypeScript interface or enum name.
 */
export function toSafeString(string: string): string {
  // identifiers in javaScript/ts:
  // First character: a-zA-Z | _ | $
  // Rest: a-zA-Z | _ | $ | 0-9

  // remove accents, umlauts, ... by their basic latin letters
  // (a `title` can be anything: a YAML file's `title: 404`, or a definition called `title`)
  const name = deburr(String(string ?? ''))
    // replace chars which are not valid for typescript identifiers with whitespace
    .replace(/(^\s*[^a-zA-Z_$])|([^a-zA-Z_$\d])/g, ' ')
    // uppercase leading underscores followed by lowercase
    .replace(/^_[a-z]/g, match => match.toUpperCase())
    // remove non-leading underscores followed by lowercase (convert snake_case)
    .replace(/_[a-z]/g, match => match.substr(1, match.length).toUpperCase())
    // uppercase letters after digits, dollars (not `[\d$]+`, nor `\s+` below: a long run of them would take quadratic time)
    .replace(/[\d$][a-zA-Z]/g, match => match.toUpperCase())
    // uppercase first letter after whitespace
    .replace(/\s[a-zA-Z]/g, match => match.trim().toUpperCase())
    // remove remaining whitespace
    .replace(/\s/g, '')
    // strip any leading digits: they're valid elsewhere in an identifier, but
    // never as the first character (this can be exposed after prior chars are stripped above)
    .replace(/^\d+/, '')
  return name.charAt(0).toUpperCase() + name.slice(1)
}

// The next counter to try for each name, per `usedNames` set, so that the search for a free name
// carries on where the last one ended instead of counting up from 1 for every duplicate (a schema
// with thousands of same-named types -- one copy of a definition per `$ref` that has a sibling
// keyword, say -- would otherwise probe 1 + 2 + ... + n names). Names are only ever added to
// `usedNames`, so every smaller counter is still taken and the result is the same smallest free
// counter that counting from 1 would find.
const nextCounters = memoize<Set<string>, [], Map<string, number>>(() => new Map())

/**
 * Built-in type names a generated type must not take, or it shadows the global for the whole
 * file (`export type Symbol = string` -- #386). A name that lands here gets the same counter
 * suffix as a duplicate (`Symbol1`). Deliberately short: the built-ins from lib.es5 /
 * lib.es2015 that read as TypeScript's own types in an annotation, minus the ones real-world
 * schemas use as type names on purpose (`Date`, `Error`, `Function`, `String`, `Number`,
 * `Boolean`), which are left as the schema author wrote them.
 */
const RESERVED_TYPE_NAMES = new Set(['Array', 'Map', 'Object', 'Promise', 'RegExp', 'Set', 'Symbol'])

/** Whether `key` matches `pattern`, an (unanchored, ECMA-262) JSON-Schema regex; one JS can't compile matches nothing */
export function testPattern(pattern: string, key: string): boolean {
  for (const flags of ['u', '']) {
    try {
      return new RegExp(pattern, flags).test(key)
    } catch {}
  }
  return false
}

export function generateName(from: string, usedNames: Set<string>) {
  let name = toSafeString(from)
  if (!name) {
    name = 'NoName'
  }

  // taken or reserved: increment counter until we find a free name
  if (usedNames.has(name) || RESERVED_TYPE_NAMES.has(name)) {
    const counters = nextCounters(usedNames)
    let counter = counters.get(name) ?? 1
    while (usedNames.has(`${name}${counter}`)) {
      counter++
    }
    counters.set(name, counter + 1)
    name = `${name}${counter}`
  }

  usedNames.add(name)
  return name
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

export function parseFileAsJSONSchema(filename: string | null, contents: string): JSONSchema4 {
  if (filename != null && (filename.endsWith('.yaml') || filename.endsWith('.yml'))) {
    try {
      return loadYaml(contents, {schema: JS_YAML_4_SCHEMA}) as JSONSchema4
    } catch (e) {
      // js-yaml's message carries the reason, the position and a caret under the offending line
      throw new UserError(`Error parsing YAML in file "${filename}": ${messageOf(e)}`)
    }
  }
  try {
    return JSON.parse(contents)
  } catch (e) {
    // JSON.parse's message quotes the text around the error (a line break in it would break the
    // line) and, where it can, says the line and column
    const reason = messageOf(e).replace(/[\r\n]/g, c => (c === '\n' ? '\\n' : '\\r'))
    throw new UserError(
      `Error parsing JSON ${filename == null ? 'from standard input' : `in file "${filename}"`}: ${reason}`,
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
 * As $RefParser merges what is beside a `$ref` with its target: `source`'s members laid over a copy of
 * `target`'s, recursively; arrays are copied, never merged
 * @param merged by target and source, the results so far: both may be recursive, and lead back to themselves
 */
export function deepMerge(target: unknown, source: object, merged: Merged = new MergedByIdentity()): object {
  if (!target || typeof target !== 'object' || target === source) {
    return source
  }
  if (Array.isArray(source)) {
    return [...source]
  }
  if (merged.isOverridden?.(target, source)) {
    return source
  }
  const before = merged.get(target, source)
  if (before) {
    return before
  }
  const base = target as Record<string, unknown>
  const result = {...base}
  merged.set(target, source, result)
  for (const key of Object.keys(source)) {
    const value = (source as typeof result)[key]
    result[key] = Array.isArray(value)
      ? [...value]
      : value && typeof value === 'object'
        ? deepMerge(Object.prototype.hasOwnProperty.call(base, key) ? base[key] : undefined, value, merged)
        : value
  }
  return result
}

/** What has been merged, so that nothing that leads back to itself is merged without an end */
export interface Merged {
  get(target: object, source: object): object | undefined
  set(target: object, source: object, result: object): void
  /** Whether `source` takes the place of `target`, rather than be merged with it */
  isOverridden?(target: object, source: object): boolean
}

class MergedByIdentity implements Merged {
  private readonly results = new Map<object, Map<object, object>>()
  get(target: object, source: object): object | undefined {
    return this.results.get(target)?.get(source)
  }
  set(target: object, source: object, result: object): void {
    this.results.set(target, (this.results.get(target) ?? new Map<object, object>()).set(source, result))
  }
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
