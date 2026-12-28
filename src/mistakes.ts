import {readdirSync, readFileSync} from 'fs'
import {basename, dirname, relative, resolve} from 'path'
import type {Options} from './'
import {KEYWORDS, SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {findJSONError, locate, Range, showPlace} from './locate'
import {isPlainObject} from './objects'
import {decodeSegment, splitRef} from './pointer'
import {describeValue} from './resolver'
import {JSONSchema, LinkedJSONSchema} from './types/JSONSchema'
import {hasOwn, isUserError, parseFileAsJSONSchema, RefError, SyntaxMistake, TYPE_NAMES, ValidationError} from './utils'
import {brokenRules, checkKeywords, MalformedKeywordError} from './validator'

/*
 * Once a file fails to compile, looks for everything that is wrong with it, to point at each mistake in the text.
 * The phases of the compiler stop at the first one, and only know the key that it is at.
 */

interface File {
  /** Absolute; empty for standard input */
  path: string
  /** As the user calls it */
  name: string
  text: string
  schema: unknown
  /** What its `$ref`s are relative to */
  directory: string
  /** Whether there are any `$id`s, which change what `$ref`s are relative to, and any besides the one of the file */
  hasIds: boolean
  hasInnerIds: boolean
}

interface Mistake {
  message: string
  file: File
  range?: Range
  /** Whether this is what the compiler stopped at */
  isCauseOf(e: unknown): boolean
  /** It is a mistake for certain, whether or not it is the cause. Not so for a `$ref` that an `$id` may lead elsewhere */
  isSure: boolean
  /** One of the validator's rules is broken, which is an error in an unused definition too */
  isRule?: boolean
}

const mistakes = new WeakMap<Error, string[]>()

/** What is wrong, one message each: what `explain` found, or else the error's own message */
export function mistakesOf(e: Error): string[] {
  return mistakes.get(e) ?? [e.message]
}

/** Like `Promise.all`, but goes on after an error, and then throws the first one with the mistakes of them all */
export async function allOrMistakes<T>(promises: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(promises)
  const errors = settled.flatMap(_ => (_.status === 'rejected' ? [_.reason as unknown] : []))
  if (errors.length) {
    // (one that is no mistake of the user's is thrown as it is: its stack matters)
    const known = errors.filter((_): _ is Error => isUserError(_) || _ instanceof ValidationError)
    throw known.length === errors.length ? withMistakes(known[0], known.flatMap(mistakesOf)) : errors[0]
  }
  return settled.map(_ => (_ as PromiseFulfilledResult<T>).value)
}

function withMistakes(e: Error, messages: string[]): Error {
  const distinct = [...new Set(messages)]
  mistakes.set(e, distinct)
  e.message = distinct.join('\n\n')
  return e
}

/**
 * Rewrites the message of `e` to say where in the file each mistake is. Leaves it as it is if it finds none that
 * explains `e`.
 *
 * @param path the file that didn't compile, as the user gave it; null for standard input
 */
export function explain(e: unknown, path: string | null, text: string, options: Partial<Options> = {}): unknown {
  if (!(e instanceof Error) || mistakes.has(e)) {
    return e
  }
  try {
    const found = findMistakes(e, path, text.replace(/^\uFEFF/, ''), options)
    return found.length ? withMistakes(e, found.map(toMessage)) : e
  } catch {
    return e // (a mistake in here must not hide the user's)
  }
}

function toMessage({message, file, range}: Mistake): string {
  if (range) {
    return `${message}\n\n${showPlace(file.name, file.text, range)}`
  }
  return message.includes(file.name) ? message : `${message} (in ${file.name})`
}

function findMistakes(e: Error, path: string | null, text: string, options: Partial<Options>): Mistake[] {
  const absolute = path === null ? '' : resolve(path)
  const main: File = {
    path: absolute,
    name: path ?? '<stdin>',
    text,
    schema: undefined,
    directory: resolve(options.cwd ?? dirname(absolute)),
    hasIds: false,
    hasInnerIds: false,
  }
  if (e instanceof SyntaxMistake) {
    return [syntaxMistake(e, main)]
  }
  setSchema(main, parseFileAsJSONSchema(path, text))

  const {resolve: resolvers, dereference} = options.$refOptions ?? {}
  const finder = new Finder(main, !resolvers && dereference?.externalReferenceResolution !== 'root')
  finder.visit(main.schema, [], main)
  const used = finder.found.splice(0)
  finder.visitDefinitions(main)
  const all = [...used, ...finder.found]
  const causes = all.filter(_ => _.isCauseOf(e))
  if (causes.length) {
    // (not all that is wrong with a definition that nothing uses is an error)
    const isError = (_: Mistake) => used.includes(_) || _.isRule || options.unreachableDefinitions === true
    return all.filter(_ => causes.includes(_) || (_.isSure && isError(_))).sort(inReadingOrder(main))
  }
  // An error about a `$ref` that is none of the usual ones
  const [, $ref] = /\$ref "((?:[^"\\]|\\.)*)"/.exec(e.message) ?? []
  const ref = finder.refs.find(_ => _.$ref === $ref)
  return ref ? [mistakeAt(ref.file, [...ref.path, '$ref'], e.message, () => true)] : []
}

/** Those in the file being compiled first, each file from top to bottom */
function inReadingOrder(main: File) {
  return (a: Mistake, b: Mistake) =>
    Number(b.file === main) - Number(a.file === main) ||
    (a.file === b.file ? (a.range?.[0] ?? 0) - (b.range?.[0] ?? 0) : a.file.path < b.file.path ? -1 : 1)
}

function mistakeAt(
  file: File,
  path: string[],
  message: string,
  isCauseOf: Mistake['isCauseOf'],
  isSure = true,
): Mistake {
  return {file, message, range: locate(file.text, path), isCauseOf, isSure}
}

function syntaxMistake(e: SyntaxMistake, file: File): Mistake {
  // (js-yaml's message says where it is itself)
  const range = e.language === 'JSON' ? findJSONError(file.text) : undefined
  return {file, range, message: e.message, isCauseOf: () => true, isSure: true}
}

/** Goes through the schemas in a file, and those that `$ref`s lead to, as they were written */
class Finder {
  readonly found: Mistake[] = []
  readonly refs: {$ref: string; file: File; path: string[]}[] = []
  private readonly visited = new Set<object>()
  private readonly files = new Map<string, File | undefined>()

  /** @param readsPaths whether the options leave it at that a `$ref` to another file is its path */
  constructor(
    main: File,
    private readonly readsPaths: boolean,
  ) {
    this.files.set(main.path, main)
  }

  visit(schema: unknown, path: string[], file: File, isUnused = false): void {
    if (!isPlainObject(schema) || this.visited.has(schema as object)) {
      return
    }
    this.visited.add(schema as object)
    const node = schema as JSONSchema & Record<string, unknown>
    this.checkRules(node, path, file)
    this.checkKeywords(node, path, file, isUnused)
    if (typeof node.$ref === 'string') {
      this.refs.push({$ref: node.$ref, file, path})
      this.follow(node.$ref, path, file)
    }
    if (node.tsType) {
      return // whatever else it says
    }
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      const value = node[keyword]
      if (value === undefined || keyword === 'definitions' || keyword === '$defs') {
        continue
      }
      const at = [...path, keyword]
      const isRef = isPlainObject(value) && typeof (value as JSONSchema).$ref === 'string'
      if (holds === 'schemaArray' && !Array.isArray(value) && !isRef) {
        this.found.push(
          mistakeAt(
            file,
            at,
            `${keyword} must be a list of schemas, but it is ${describeValue(value)}`,
            e => e instanceof Error && e.message.startsWith(`${keyword} at `) && /must be a list/.test(e.message),
          ),
        )
      } else if (Array.isArray(value)) {
        value.forEach((_, i) => this.visit(_, [...at, String(i)], file, isUnused))
      } else if (holds === 'schemaMap' && isPlainObject(value) && !isRef) {
        const map = value as Record<string, unknown>
        Object.keys(map).forEach(key => this.visit(map[key], [...at, key], file, isUnused))
      } else {
        this.visit(value, at, file, isUnused)
      }
    }
  }

  /** Those that no `$ref` led to */
  visitDefinitions(file: File): void {
    for (const keyword of ['definitions', '$defs']) {
      const map = (file.schema as Record<string, unknown> | null)?.[keyword]
      if (isPlainObject(map)) {
        const definitions = map as Record<string, unknown>
        Object.keys(definitions).forEach(key => this.visit(definitions[key], [keyword, key], file, true))
      }
    }
  }

  private checkRules(schema: JSONSchema, path: string[], file: File): void {
    for (const {rule, keyword} of brokenRules(schema)) {
      const isCauseOf = (e: unknown) => e instanceof Error && e.message.includes(rule)
      this.found.push({...mistakeAt(file, [...path, keyword], rule, isCauseOf), isRule: true})
    }
  }

  private checkKeywords(schema: JSONSchema, path: string[], file: File, isUnused: boolean): void {
    try {
      checkKeywords(schema as LinkedJSONSchema, undefined, isUnused)
    } catch (e) {
      if (!(e instanceof MalformedKeywordError)) {
        throw e
      }
      const {problem, keyword, index} = e
      const at = [...path, keyword, ...(index === undefined ? [] : [String(index)])]
      const value: unknown = index === undefined ? schema[keyword] : (schema[keyword] as unknown[])[index]
      const names = [...TYPE_NAMES].filter(isString)
      const message =
        keyword === 'type' && isString(value)
          ? `${JSON.stringify(value)} is not a type.${didYouMean(value, names) || ` The types are ${names.join(', ')}.`}`
          : problem
      this.found.push(mistakeAt(file, at, message, e => e instanceof MalformedKeywordError && e.problem === problem))
    }
  }

  private follow($ref: string, path: string[], from: File): void {
    const [target, fragment] = splitRef($ref)
    const at = [...path, '$ref']
    let file: File | undefined = from
    if (target) {
      if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith('//') || target.includes('?')) {
        return // (a URL)
      }
      const location = resolve(from.directory, decodeURIComponent(target))
      file = this.read(location, $ref, at, from)
    }
    if (!file || (fragment && !fragment.startsWith('/'))) {
      return
    }
    const keys = fragment.split('/').slice(1).map(decodeSegment)
    let node: unknown = file.schema
    for (const [i, key] of keys.entries()) {
      if (typeof node !== 'object' || node === null || !hasOwn(node, key)) {
        if (isPlainObject(node) && typeof (node as JSONSchema).$ref === 'string') {
          return // (it goes on where that one leads)
        }
        const hint = isPlainObject(node) ? didYouMean(key, Object.keys(node as object)) : ''
        const place = i > 0 ? `"${keys[i - 1]}"` : target ? `"${target}"` : 'the schema'
        this.found.push(
          mistakeAt(
            from,
            at,
            `$ref "${$ref}" leads nowhere: there is no "${key}" in ${place}.${hint}`,
            e => e instanceof RefError && e.message.includes(`"#${fragment}"`),
            target ? this.isPath(from) : !from.hasInnerIds,
          ),
        )
        return
      }
      node = (node as Record<string, unknown>)[key]
    }
    this.visit(node, keys, file)
  }

  /** Whether `$ref`s to other files in `file` can only be paths */
  private isPath(file: File): boolean {
    return this.readsPaths && !file.hasIds
  }

  /** The file that a `$ref` leads to, unless it can't be read */
  private read(location: string, $ref: string, at: string[], from: File): File | undefined {
    const isCauseOf = (e: unknown) => e instanceof RefError && e.file !== undefined && resolve(e.file) === location
    const known = this.files.get(location)
    if (known) {
      return known
    }
    let text: string
    try {
      text = readFileSync(location, 'utf8').replace(/^\uFEFF/, '')
    } catch (e) {
      const {code, message} = e as NodeJS.ErrnoException
      const reason = code === 'ENOENT' ? `there is no file "${location}".${similarFile($ref, location)}` : `${message}.`
      this.found.push(mistakeAt(from, at, `Unable to read $ref "${$ref}": ${reason}`, isCauseOf, this.isPath(from)))
      return undefined
    }
    const name = relative('', location)
    const directory = dirname(location)
    const file: File = {path: location, name, text, schema: undefined, directory, hasIds: false, hasInnerIds: false}
    const isFirst = !this.files.has(location)
    this.files.set(location, undefined)
    try {
      setSchema(file, parseFileAsJSONSchema(name, text))
    } catch (e) {
      if (e instanceof SyntaxMistake && isFirst) {
        // (not for certain: behind a `$ref`, JSON may have the liberties that YAML takes)
        this.found.push({...syntaxMistake(e, file), isCauseOf, isSure: false})
      }
      return undefined
    }
    this.files.set(location, file)
    return file
  }
}

function setSchema(file: File, schema: unknown): void {
  file.schema = schema
  file.hasInnerIds = isPlainObject(schema) && Object.values(schema as object).some(hasIds)
  file.hasIds = hasIds(schema)
}

/** (or what may be one: a property's `default` can have an `id` as well) */
function hasIds(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.entries(value).some(([key, value]) =>
      typeof value === 'string' ? key === '$id' || key === 'id' : hasIds(value),
    )
  )
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function similarFile($ref: string, location: string): string {
  try {
    const hint = didYouMean(basename(location), readdirSync(dirname(location)))
    const file = splitRef($ref)[0]
    return hint.replace(/"(.*)"/, (_, name) => `"${file.slice(0, file.length - basename(file).length)}${name}"`)
  } catch {
    return ''
  }
}

/** ` Did you mean "string"?`, or nothing if none is close to what was written */
export function didYouMean(written: unknown, names: Iterable<string>): string {
  if (typeof written !== 'string' || !written) {
    return ''
  }
  const name = written.toLowerCase()
  let best: string | undefined
  let bestDistance = Math.floor(name.length / 3) + 1
  for (const candidate of names) {
    const other = candidate.toLowerCase()
    // (`int`, `bool`, `str`)
    const distance = name.length >= 3 && other.startsWith(name) ? 0.5 : editDistance(name, other)
    if (distance < bestDistance && candidate !== written) {
      best = candidate
      bestDistance = distance
    }
  }
  return best === undefined ? '' : ` Did you mean ${JSON.stringify(best)}?`
}

/** How many letters to add, drop, replace or swap to get from one to the other */
function editDistance(a: string, b: string): number {
  const rows = [Array.from({length: b.length + 1}, (_, i) => i)]
  for (let i = 1; i <= a.length; i++) {
    rows.push([i])
    for (let j = 1; j <= b.length; j++) {
      const isSwap = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        isSwap ? rows[i - 2][j - 2] + 1 : Infinity,
      )
    }
  }
  return rows[a.length][b.length]
}

/** Whether an input says nothing in terms of JSON Schema, as sample data does */
export function hasNoKeywords(schema: unknown): boolean {
  return (
    isPlainObject(schema) &&
    Object.keys(schema as object).length > 0 &&
    !Object.keys(schema as object).some(_ => _.startsWith('$') || hasOwn(KEYWORDS, _))
  )
}
