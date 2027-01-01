import type {Options} from './'
import {OnlyListens, Resolver} from './files'
import {KEYWORDS, SchemaHolds, SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {findJSONError, Range, SourceText} from './locate'
import {fs, path as paths} from './node'
import {isPlainObject} from './objects'
import {type ApiKind, isOpenAPI, kindIn} from './openapi'
import {decodeSegment, isWebAddress, splitRef} from './pointer'
import {describeValue} from './resolver'
import {JSONSchema, LinkedJSONSchema} from './types/JSONSchema'
import {
  hasOwn,
  isUserError,
  parseFileAsJSONSchema,
  parseYAML,
  RefError,
  SyntaxMistake,
  throwNamed,
  TYPE_NAMES,
  ValidationError,
} from './utils'
import {brokenRules, checkKeywords, MalformedKeywordError} from './validator'

/*
 * Once a file fails to compile, looks for everything that is wrong with it, to point at each mistake in the text.
 * The phases of the compiler stop at the first one, and only know the key that it is at.
 */

interface File {
  /** Absolute; empty for standard input */
  path: string
  /** Relative to the working directory if it is in there. The same whichever schema leads to it */
  name: string
  source: SourceText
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
  /** Where in the schema */
  path: string[]
  /** Where in the text, if that isn't known by its `path` */
  range?: Range
  /** Whether this is what the compiler stopped at */
  isCauseOf(e: unknown): boolean
  /** It is a mistake for certain, whether or not it is the cause. Not so for a `$ref` that an `$id` may lead elsewhere */
  isSure: boolean
  /** A broken rule of the validator's, or a `$ref` that leads nowhere: errors in an unused definition too */
  kind?: 'rule' | '$ref'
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

/** Throws `e`, and says which of several files it is about if it doesn't already */
export function throwInFile(e: unknown, file: string): never {
  if (e instanceof Error && mistakes.has(e)) {
    throw e
  }
  throwNamed(e, file)
}

/** Adds the same to each mistake */
export function addToMistakes(e: Error, text: string): Error {
  return withMistakes(
    e,
    mistakesOf(e).map(_ => _ + text),
  )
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
 * @param path the file that didn't compile, as an absolute path; null for standard input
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

function toMessage(mistake: Mistake): string {
  const {message, file} = mistake
  const range = rangeOf(mistake)
  if (range) {
    return `${message}\n\n${file.source.show(file.name, range)}`
  }
  return message.includes(paths.basename(file.path)) ? message : `${message} (in ${file.name})`
}

function rangeOf({file, path, range}: Mistake): Range | undefined {
  return range ?? (path.length ? file.source.locate(path) : undefined)
}

function toFile(path: string, text: string, directory = paths.dirname(path)): File {
  const name = isWebAddress(path) ? path : paths.relative('', path)
  return {
    path,
    name: path === '' ? '<stdin>' : name.startsWith('..') ? path : name,
    source: new SourceText(text.replace(/^\uFEFF/, '')),
    schema: undefined,
    directory,
    hasIds: false,
    hasInnerIds: false,
  }
}

function findMistakes(e: Error, path: string | null, text: string, options: Partial<Options>): Mistake[] {
  const {cwd, $refOptions = {}} = options
  const main = toFile(path ?? '', text, cwd)
  if (e instanceof SyntaxMistake) {
    return [syntaxMistake(e, main)]
  }
  setSchema(main, parseFileAsJSONSchema(path, text))

  // Any option here can say that a `$ref` is something else than a path, or that files are not to be read
  const resolvers = Object.values($refOptions.resolve ?? {}).filter(
    _ => !(typeof _ === 'object' && (_ as Resolver)[OnlyListens]),
  )
  const isDefault = !resolvers.length && !$refOptions.parse && !$refOptions.dereference?.externalReferenceResolution
  const finder = new Finder(main, isDefault && !/^[a-z][a-z\d+.-]+:/i.test(cwd ?? ''))
  if (isOpenAPI(main.schema)) {
    finder.visitApi('openapi:document', {node: main.schema, path: [], file: main})
  } else {
    finder.visit(main.schema, [], main)
  }
  const used = new Set(finder.found)
  finder.visitDefinitions()

  // Not all that is wrong with a definition that nothing uses is an error
  const errors = finder.found.filter(
    _ => used.has(_) || _.kind === 'rule' || (_.kind === '$ref' && _.file === main) || options.unreachableDefinitions,
  )
  if (!errors.some(_ => _.isCauseOf(e))) {
    // The compiler also reads what is beside the part of a file that a `$ref` leads to
    const known = finder.found.length
    finder.visitOtherFiles()
    errors.push(...finder.found.slice(known).filter(_ => _.isCauseOf(e)))
  }
  const found = errors.filter(_ => _.isSure || _.isCauseOf(e))
  if (!errors.some(_ => _.isCauseOf(e))) {
    // What the compiler stopped at is something else
    const cause = {file: main, path: [], message: e.message, isCauseOf: () => true, isSure: true}
    const [, $ref] = /\$ref (?:pointer )?"((?:[^"\\]|\\.)*)"/.exec(e.message) ?? []
    const ref = finder.refs.find(_ => _.$ref === $ref) ?? finder.refs.find(_ => `#${splitRef(_.$ref)[1]}` === $ref)
    if (ref) {
      found.push({...cause, file: ref.file, path: [...ref.path, '$ref']})
    } else if (found.length) {
      found.push(cause)
    }
  }
  return inReadingOrder(found, main)
}

/** Those in the file being compiled first, each file from top to bottom */
function inReadingOrder(mistakes: Mistake[], main: File): Mistake[] {
  return mistakes
    .map(mistake => ({mistake, file: mistake.file, start: rangeOf(mistake)?.[0] ?? 0}))
    .sort(
      (a, b) =>
        Number(b.file === main) - Number(a.file === main) ||
        (a.file === b.file ? a.start - b.start : a.file.path < b.file.path ? -1 : 1),
    )
    .map(_ => _.mistake)
}

function syntaxMistake(e: SyntaxMistake, file: File): Mistake {
  // (js-yaml's message says where it is itself)
  const range = e.language === 'JSON' ? findJSONError(file.source.text) : undefined
  return {file, path: [], range, message: e.message, isCauseOf: () => true, isSure: true}
}

/** Where a `$ref` leads */
interface Target {
  node: unknown
  path: string[]
  file: File
}

/** Whether a `$ref` stands in for a value */
function isRef(value: unknown): value is {$ref: string} {
  return isPlainObject(value) && typeof (value as JSONSchema).$ref === 'string'
}

const MAX_NAMES_COMPARED = 100_000

/** Goes through the schemas in a file, and those that `$ref`s lead to, as they were written */
class Finder {
  readonly found: Mistake[] = []
  readonly refs: {$ref: string; file: File; path: string[]}[] = []
  private readonly definitions: Target[] = []
  private namesCompared = 0
  private readonly visited = new Set<object>()
  private readonly files = new Map<string, File | undefined>()

  /** @param readsPaths whether a `$ref` to another file is its path, and that file may be read */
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
    if (isString(node.$ref)) {
      const target = this.follow(node.$ref, path, file)
      if (target) {
        this.visit(target.node, target.path, target.file, isUnused)
      }
    }
    if (node.tsType) {
      return // whatever else it says
    }
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      if (keyword === 'definitions' || keyword === '$defs') {
        this.definitions.push({node: node[keyword], path: [...path, keyword], file})
      } else if (node[keyword] !== undefined) {
        this.visitHeld(keyword, holds, {node: node[keyword], path: [...path, keyword], file}, isUnused)
      }
    }
  }

  /** Visits the schemas in a part of an OpenAPI document */
  visitApi(kind: ApiKind, {node, path, file}: Target): void {
    if (typeof node !== 'object' || node === null || this.visited.has(node)) {
      return
    }
    this.visited.add(node)
    if (isRef(node)) {
      const target = this.follow(node.$ref, path, file)
      if (target) {
        this.visitApi(kind, target)
      }
    }
    for (const [key, value] of Object.entries(node)) {
      const [held, at] = [kindIn(kind, key), [...path, key]]
      if (held === 'schema') {
        this.visit(value, at, file)
      } else if (held === 'map') {
        this.visitHeld(key, 'schemaMap', {node: value, path: at, file}, false)
      } else if (held) {
        this.visitApi(held, {node: value, path: at, file})
      }
    }
  }

  /** Visits the schemas in what a keyword holds */
  private visitHeld(keyword: string, holds: SchemaHolds, {node, path, file}: Target, isUnused: boolean): void {
    if (isRef(node) && (holds === 'schemaMap' || holds === 'schemaArray')) {
      // It stands in for the whole map or list. (One that leads to another such `$ref` is left at that)
      const target = this.follow(node.$ref, path, file)
      if (target && !isRef(target.node) && (holds === 'schemaMap' || Array.isArray(target.node))) {
        this.visitHeld(keyword, holds, target, isUnused)
      }
    } else if (holds === 'schemaArray' && !Array.isArray(node)) {
      this.found.push({
        file,
        path,
        message: `${keyword} must be a list of schemas, but it is ${describeValue(node)}`,
        isCauseOf: e =>
          (e instanceof Error && e.message.startsWith(`${keyword} at `) && /must be a list/.test(e.message)) ||
          (e instanceof MalformedKeywordError && e.keyword === keyword),
        isSure: true,
      })
    } else if (Array.isArray(node)) {
      node.forEach((_, i) => this.visit(_, [...path, String(i)], file, isUnused))
    } else if (holds === 'schemaMap' && isPlainObject(node)) {
      const map = node as Record<string, unknown>
      Object.keys(map).forEach(key => this.visit(map[key], [...path, key], file, isUnused))
    } else {
      this.visit(node, path, file, isUnused)
    }
  }

  /** Visits those in the schemas visited so far that no `$ref` led to */
  visitDefinitions(): void {
    for (let next = this.definitions.pop(); next; next = this.definitions.pop()) {
      const {node, path, file} = next
      if (isPlainObject(node) && !isRef(node)) {
        const map = node as Record<string, unknown>
        Object.keys(map).forEach(key => this.visit(map[key], [...path, key], file, true))
      }
    }
  }

  /** Visits all of the files that `$ref`s led to */
  visitOtherFiles(): void {
    // (which can lead to more of them)
    for (const file of this.files.values()) {
      if (file) {
        this.visit(file.schema, [], file, true)
        this.visitDefinitions()
      }
    }
  }

  /** Stops at some point: with thousands of definitions and as many mistakes it would take minutes */
  private suggest(written: string, names: string[]): string {
    this.namesCompared += names.length
    return this.namesCompared > MAX_NAMES_COMPARED ? '' : didYouMean(written, names)
  }

  private checkRules(schema: JSONSchema, path: string[], file: File): void {
    for (const {rule, keyword} of brokenRules(schema)) {
      const isCauseOf = (e: unknown) => e instanceof ValidationError && e.message.includes(rule)
      this.found.push({file, path: [...path, keyword], message: rule, isCauseOf, isSure: true, kind: 'rule'})
    }
  }

  private checkKeywords(schema: JSONSchema, path: string[], file: File, isUnused: boolean): void {
    // (the compiler checks what a `$ref` in place of an `enum`, say, leads to)
    const written: JSONSchema = {}
    for (const keyword of Object.keys(schema)) {
      if (hasOwn(KEYWORDS, keyword) && !isRef(schema[keyword])) {
        written[keyword] = schema[keyword]
      }
    }
    try {
      checkKeywords(written as LinkedJSONSchema, undefined, isUnused)
    } catch (e) {
      if (!(e instanceof MalformedKeywordError)) {
        throw e
      }
      const {problem, keyword, index} = e
      const value: unknown = index === undefined ? schema[keyword] : (schema[keyword] as unknown[])[index]
      const names = [...TYPE_NAMES].filter(isString)
      this.found.push({
        file,
        path: [...path, keyword, ...(index === undefined ? [] : [String(index)])],
        message:
          keyword === 'type' && isString(value)
            ? `${JSON.stringify(value)} is not a type.${didYouMean(value, names) || ` The types are ${names.join(', ')}.`}`
            : problem,
        isCauseOf: e => e instanceof MalformedKeywordError && e.problem === problem,
        isSure: true,
      })
    }
  }

  /**
   * @param path of the schema that has the `$ref`
   * @param depth how many others led here: they can go round in circles
   */
  private follow($ref: string, path: string[], from: File, depth = 0): Target | undefined {
    this.refs.push({$ref, file: from, path})
    const [target, fragment] = splitRef($ref)
    const at = [...path, '$ref']
    let file: File | undefined = from
    if (target) {
      const isPath = !/^[a-z][a-z\d+.-]*:/i.test(target) && !target.startsWith('//') && !target.includes('?')
      if (!isPath || !this.readsPaths) {
        return undefined
      }
      file = this.read(paths.resolve(from.directory, decodeURIComponent(target)), $ref, at, from)
    }
    if (!file || (fragment && !fragment.startsWith('/'))) {
      return undefined
    }
    if (fragment === '/' && !hasOwn(file.schema, '')) {
      return {node: file.schema, path: [], file} // (as good as `#`)
    }
    const keys = fragment.split('/').slice(1).map(decodeSegment)
    let place: Target = {node: file.schema, path: [], file}
    let isSure = target ? !from.hasIds : !from.hasInnerIds
    for (let i = 0; i < keys.length; i++) {
      const {node} = place
      const isContainer = typeof node === 'object' && node !== null
      // (a key with a `/` that isn't escaped takes several: `/paths//users/get`)
      let end = keys.length
      while (isContainer && end > i + 1 && !hasOwn(node, keys.slice(i, end).join('/'))) {
        end--
      }
      const key = isContainer && hasOwn(node, keys[i]) ? keys[i] : keys.slice(i, end).join('/')
      if (isContainer && hasOwn(node, key)) {
        i += key === keys[i] ? 0 : end - i - 1
        place = {...place, node: (node as Record<string, unknown>)[key], path: [...place.path, key]}
        continue
      }
      if (isRef(node)) {
        // It goes on where that one leads
        const next = depth < 100 ? this.follow(node.$ref, place.path, place.file, depth + 1) : undefined
        if (!next) {
          return undefined
        }
        place = next
        isSure = false
        i--
        depth++
        continue
      }
      const hint = isPlainObject(node) ? this.suggest(keys[i], Object.keys(node as object)) : ''
      const parent = place.path[place.path.length - 1] ?? target
      this.found.push({
        file: from,
        path: at,
        message: `$ref "${$ref}" leads nowhere: there is no "${keys[i]}" in ${parent ? `"${parent}"` : 'the schema'}.${hint}`,
        isCauseOf: e => e instanceof RefError && e.message.includes(`"#${fragment}"`),
        isSure,
        kind: '$ref',
      })
      return undefined
    }
    return place
  }

  /** The file that a `$ref` leads to, unless it can't be read */
  private read(location: string, $ref: string, at: string[], from: File): File | undefined {
    const isCauseOf = (e: unknown) =>
      e instanceof RefError &&
      e.file !== undefined &&
      paths.resolve(e.file) === location &&
      /^Unable to (read|parse) /.test(e.message)
    const known = this.files.get(location)
    if (known) {
      return known
    }
    let text: string
    try {
      text = fs!.readFileSync(location, 'utf8')
    } catch (e) {
      const {code, message} = e as NodeJS.ErrnoException
      const reason = code === 'ENOENT' ? `there is no file "${location}".${similarFile($ref, location)}` : `${message}.`
      const isSure = !from.hasIds
      const problem = `Unable to read $ref "${$ref}": ${reason}`
      this.found.push({file: from, path: at, message: problem, isCauseOf, isSure, kind: '$ref'})
      return undefined
    }
    const file = toFile(location, text)
    const isFirst = !this.files.has(location)
    this.files.set(location, undefined)
    try {
      setSchema(file, parseFileAsJSONSchema(file.name, text))
    } catch (e) {
      try {
        // (behind a `$ref`, JSON may have the liberties that YAML takes)
        setSchema(file, parseYAML(file.source.text))
      } catch {
        if (e instanceof SyntaxMistake && isFirst) {
          this.found.push({...syntaxMistake(e, file), isCauseOf, kind: '$ref'})
        }
        return undefined
      }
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
  const seen = new Set<object>() // (YAML can have one object in many places, or in itself)
  const has = (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null || seen.has(value)) {
      return false
    }
    seen.add(value)
    return Object.entries(value).some(([key, _]) => (isString(_) ? key === '$id' || key === 'id' : has(_)))
  }
  return has(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function similarFile($ref: string, location: string): string {
  try {
    const hint = didYouMean(paths.basename(location), fs!.readdirSync(paths.dirname(location)))
    const file = splitRef($ref)[0]
    return hint.replace(/"(.*)"/, (_, name) => `"${file.slice(0, file.length - paths.basename(file).length)}${name}"`)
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
  let bestDistance = Math.min(5, Math.floor(name.length / 3) + 1)
  for (const candidate of names) {
    const other = candidate.toLowerCase()
    // (`int`, `bool`, `str`)
    const distance = name.length >= 3 && other.startsWith(name) ? 0.5 : editDistance(name, other, bestDistance)
    if (distance < bestDistance && candidate !== written) {
      best = candidate
      bestDistance = distance
    }
  }
  return best === undefined ? '' : ` Did you mean ${JSON.stringify(best)}?`
}

/** How many letters to add, drop, replace or swap to get from one to the other, if that is less than `limit` */
function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) >= limit) {
    return limit
  }
  // Long names in one schema often differ in a few letters only
  let start = 0
  while (start < a.length && a[start] === b[start]) {
    start++
  }
  let end = 0
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) {
    end++
  }
  a = a.slice(start, a.length - end)
  b = b.slice(start, b.length - end)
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
    if (Math.min(...rows[i], ...rows[i - 1]) >= limit) {
      return limit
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

/**
 * Whether an input is an OpenAPI document of which nothing is typed. OpenAPI 2 (Swagger) keeps its schemas in
 * `definitions`, so the option `unreachableDefinitions` declares them.
 */
export function isUntypedOpenAPI(input: unknown, unreachableDefinitions = false): boolean {
  if (!isPlainObject(input)) {
    return false
  }
  const {definitions: _, ...rest} = input as Record<string, unknown>
  const {info, openapi, swagger} = rest
  if (!isPlainObject(info)) {
    return false
  }
  if (typeof openapi === 'string') {
    return hasNoKeywords(input)
  }
  // YAML reads an unquoted `swagger: 2.0` as a number
  return ['string', 'number'].includes(typeof swagger) && !unreachableDefinitions && hasNoKeywords(rest)
}
