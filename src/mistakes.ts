import type {Options} from './'
import {KEYWORDS, SchemaHolds, SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {findJSONError, Range, SourceText} from './locate'
import {fs, path as paths} from './node'
import {isPlainObject} from './objects'
import {decodeSegment, splitRef} from './pointer'
import {describeValue} from './resolver'
import {JSONSchema, LinkedJSONSchema} from './types/JSONSchema'
import {
  hasOwn,
  isUserError,
  parseFileAsJSONSchema,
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

/** Throws `e`, and says which of several files it is about if it doesn't already */
export function throwInFile(e: unknown, file: string): never {
  if (e instanceof Error && mistakes.has(e)) {
    throw e
  }
  throwNamed(e, file)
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
  const name = paths.relative('', path)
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
  const isDefault = !$refOptions.resolve && !$refOptions.parse && !$refOptions.dereference?.externalReferenceResolution
  const finder = new Finder(main, isDefault && !/^[a-z][a-z\d+.-]+:/i.test(cwd ?? ''))
  finder.visit(main.schema, [], main)
  const used = finder.found.splice(0)
  finder.visitDefinitions(main)
  const all = [...used, ...finder.found]
  const causes = all.filter(_ => _.isCauseOf(e))
  if (causes.length) {
    // (not all that is wrong with a definition that nothing uses is an error)
    const wereUsed = new Set(used)
    const isError = (_: Mistake) => wereUsed.has(_) || _.isRule || options.unreachableDefinitions === true
    return inReadingOrder(
      all.filter(_ => _.isCauseOf(e) || (_.isSure && isError(_))),
      main,
    )
  }
  // An error about a `$ref` that is none of the usual ones
  const [, $ref] = /\$ref "((?:[^"\\]|\\.)*)"/.exec(e.message) ?? []
  const ref = finder.refs.find(_ => _.$ref === $ref)
  return ref
    ? [{file: ref.file, path: [...ref.path, '$ref'], message: e.message, isCauseOf: () => true, isSure: true}]
    : []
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

/** Goes through the schemas in a file, and those that `$ref`s lead to, as they were written */
class Finder {
  readonly found: Mistake[] = []
  readonly refs: {$ref: string; file: File; path: string[]}[] = []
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
      if (node[keyword] !== undefined && keyword !== 'definitions' && keyword !== '$defs') {
        this.visitHeld(keyword, holds, {node: node[keyword], path: [...path, keyword], file}, isUnused)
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
          e instanceof Error && e.message.startsWith(`${keyword} at `) && /must be a list/.test(e.message),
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
      const isCauseOf = (e: unknown) => e instanceof ValidationError && e.message.includes(rule)
      this.found.push({file, path: [...path, keyword], message: rule, isCauseOf, isSure: true, isRule: true})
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

  /** @param path of the schema that has the `$ref` */
  private follow($ref: string, path: string[], from: File): Target | undefined {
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
    const found: string[] = []
    let node: unknown = file.schema
    for (let i = 0; i < keys.length; i++) {
      const isContainer = typeof node === 'object' && node !== null
      // (a key with a `/` that isn't escaped takes several: `/paths//users/get`)
      let end = keys.length
      while (isContainer && end > i + 1 && !hasOwn(node, keys.slice(i, end).join('/'))) {
        end--
      }
      const key = isContainer && hasOwn(node, keys[i]) ? keys[i] : keys.slice(i, end).join('/')
      if (!isContainer || !hasOwn(node, key)) {
        if (!isRef(node)) {
          const hint = isPlainObject(node) ? didYouMean(keys[i], Object.keys(node as object)) : ''
          const place = found.length ? found[found.length - 1] : target
          this.found.push({
            file: from,
            path: at,
            message: `$ref "${$ref}" leads nowhere: there is no "${keys[i]}" in ${place ? `"${place}"` : 'the schema'}.${hint}`,
            isCauseOf: e => e instanceof RefError && e.message.includes(`"#${fragment}"`),
            isSure: target ? !from.hasIds : !from.hasInnerIds,
          })
        } // (else it goes on where that one leads)
        return undefined
      }
      i += key === keys[i] ? 0 : end - i - 1
      found.push(key)
      node = (node as Record<string, unknown>)[key]
    }
    return {node, path: found, file}
  }

  /** The file that a `$ref` leads to, unless it can't be read */
  private read(location: string, $ref: string, at: string[], from: File): File | undefined {
    const isCauseOf = (e: unknown) =>
      e instanceof RefError && e.file !== undefined && paths.resolve(e.file) === location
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
      this.found.push({file: from, path: at, message: `Unable to read $ref "${$ref}": ${reason}`, isCauseOf, isSure})
      return undefined
    }
    const file = toFile(location, text)
    const isFirst = !this.files.has(location)
    this.files.set(location, undefined)
    try {
      setSchema(file, parseFileAsJSONSchema(file.name, text))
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
