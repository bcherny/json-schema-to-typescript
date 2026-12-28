import {JSONSchema4, JSONSchema6, JSONSchema7} from 'json-schema'
// The published .d.ts carries the `@ts-ignore` (as JSDoc, or tsc would drop it): under `module: node16`, importing this
// ES module from it is TS1541. The type resolves regardless, and the `resolution-mode` attribute that TypeScript asks for
// instead is a syntax error before 5.3, with `skipLibCheck` or without.
/** @ts-ignore */
import {findDeclarations, forgetGeneratedTypes, generate} from './generator'
import {Style, toFile} from './layout'
import {assignNames, typeName} from './names'
import {normalize} from './normalizer'
import {cwd, fs, isVerbose, path} from './node'
import {optimize} from './optimizer'
import type {RefOptions} from './files'
import {isDeepEqual} from './objects'
import {
  definitionNames,
  nameAnonymousRecursiveTypes,
  parseFiles,
  parseRoot,
  parseUnreachableDefinitions,
  Processed,
} from './parser'
import {dereference, describeValue, CompiledFiles, ExternalDocuments, fileKey, SchemaSet} from './resolver'
import {
  cloneDeepPlain,
  error,
  isOpaque,
  log,
  parseFileAsJSONSchema,
  readVerbose,
  stripExtension,
  stripSchemaExtension,
  UserError,
  UserReferenceError,
  ValidationError,
  isPlainObject,
} from './utils'
import {MalformedKeywordError, validate} from './validator'
import {validateOptions} from './optionValidator'
import {isDeclaredInOrigin, nameEntry, originsOf, rootTargetPointers} from './externalTypes'
import {isBoolean, JSONSchema as LinkedJSONSchema} from './types/JSONSchema'
import {AST, TUnion} from './types/AST'
import {toLocation} from './references'
import {generateModules, Module} from './modules'
import {allOrMistakes, explain, throwInFile} from './mistakes'

// These are all interfaces, so re-export them as types -- transpilers that
// compile a file at a time (bun, esbuild) can't tell on their own, and fail to
// resolve the re-export at runtime.
export type {EnumJSONSchema, JSONSchema, NamedEnumJSONSchema, CustomTypeJSONSchema} from './types/JSONSchema'

export interface Options {
  /**
   * How to resolve `$ref`s: how files and URLs are read and parsed, and what `$ref`s are relative to.
   */
  $refOptions: RefOptions
  /**
   * Default value for additionalProperties, when it is not explicitly set.
   */
  additionalProperties: boolean
  /**
   * Disclaimer comment prepended to the top of each generated file.
   */
  bannerComment: string
  /**
   * Custom function to provide a type name for a given schema
   */
  customName?: (schema: LinkedJSONSchema, keyNameFromDefinition: string | undefined) => string | undefined
  /**
   * Root directory for resolving [`$ref`](https://tools.ietf.org/id/draft-pbryan-zyp-json-ref-03.html)s.
   */
  cwd: string
  /**
   * Declare object types as `interface`s (`export interface A {...}`, supertypes in an
   * `extends` clause) or as `type` aliases (`export type A = {...}`, supertypes intersected:
   * `export type B = A & {...}`).
   */
  declarationStyle: 'interface' | 'type'
  /**
   * Declare the types that come from other files, through a `$ref`? If not, the output refers to
   * them all the same, and you provide them.
   */
  declareExternallyReferenced: boolean
  /**
   * Prepend enums with [`const`](https://www.typescriptlang.org/docs/handbook/enums.html#computed-and-constant-members)?
   */
  enableConstEnums: boolean
  /**
   * Create enums from JSON enums with eponymous keys
   */
  inferStringEnumKeysFromValues: boolean
  /**
   * Map from a string schema's [`format`](https://json-schema.org/understanding-json-schema/reference/string#format)
   * to the TypeScript type to emit for it, eg. `{'date-time': 'Date'}`. Like `tsType`, the type is
   * emitted verbatim (and `tsType`, `enum` and `const` take precedence). Formats not listed here
   * stay `string`.
   */
  formatTypes: Record<string, string>
  /**
   * Ignore maxItems and minItems for `array` types, preventing tuples being generated.
   * A schema that is already a tuple (`items: [A, B]`) keeps its minItems.
   */
  ignoreMinAndMaxItems: boolean
  /**
   * Maximum number of unioned tuples to emit when representing bounded-size array types,
   * before falling back to emitting unbounded arrays. Increase this to improve precision
   * of emitted types, decrease it to improve performance, or set it to `-1` to ignore
   * `maxItems`.
   */
  maxItems: number
  /**
   * Mark every property and index signature `readonly`, and every array and tuple type `readonly T[]`.
   */
  readonly: boolean
  /**
   * Map the schema's `readOnly: true` [annotation](https://json-schema.org/draft-07/json-schema-validation#rfc.section.10.3)
   * to TypeScript's `readonly`: an annotated property gets the `readonly` modifier, an annotated array or tuple becomes `readonly T[]`.
   */
  readonlyKeyword: boolean
  /**
   * Remove the optional modifier when a property has a default value.
   */
  removeOptionalIfDefaultExists: boolean
  /**
   * Append all index signatures with `| undefined` so that they are strictly typed.
   *
   * This is required to be compatible with `strictNullChecks`.
   */
  strictIndexSignatures: boolean
  /**
   * How to lay out the generated code. The settings have the names and values that
   * [Prettier](https://prettier.io/docs/options) gives them, and give the same result.
   */
  style: Partial<Style>
  /**
   * Generate code for `definitions` that aren't referenced by the schema?
   */
  unreachableDefinitions: boolean
  /**
   * Append `| undefined` to the type of every optional property, for consumers that compile with
   * TypeScript's [`exactOptionalPropertyTypes`](https://www.typescriptlang.org/tsconfig#exactOptionalPropertyTypes).
   */
  undefinedOptionalProperties: boolean
  /**
   * Generate unknown type instead of any
   */
  unknownAny: boolean
}

export const DEFAULT_OPTIONS: Options = {
  $refOptions: {},
  additionalProperties: true, // TODO: default to empty schema (as per spec) instead
  bannerComment: `/* eslint-disable */
/**
 * This file was automatically generated by json-schema-to-typescript.
 * DO NOT MODIFY IT BY HAND. Instead, modify the source JSONSchema file,
 * and run json-schema-to-typescript to regenerate this file.
 */`,
  cwd: cwd(),
  declarationStyle: 'interface',
  declareExternallyReferenced: true,
  enableConstEnums: true,
  inferStringEnumKeysFromValues: false,
  formatTypes: {},
  ignoreMinAndMaxItems: false,
  maxItems: 20,
  readonly: false,
  readonlyKeyword: false,
  removeOptionalIfDefaultExists: false,
  strictIndexSignatures: false,
  style: {
    bracketSpacing: false,
    endOfLine: 'lf',
    objectWrap: 'preserve',
    printWidth: 120,
    quoteProps: 'as-needed',
    semi: true,
    singleQuote: false,
    tabWidth: 2,
    trailingComma: 'none',
    useTabs: false,
  },
  unreachableDefinitions: false,
  undefinedOptionalProperties: false,
  unknownAny: true,
}

export async function compileFromFile(filename: string, options: Partial<Options> = {}): Promise<string> {
  return compileText(readSchemaFile(filename), filename, options)
}

/**
 * Compiles what was read from a file, or from standard input if `filename` is null
 *
 * @internal
 */
export async function compileText(text: string, filename: string | null, options: Partial<Options>): Promise<string> {
  // $refs are relative to the directory of the file, unless the user passed a `cwd` (see #324)
  const cwd = filename === null ? DEFAULT_OPTIONS.cwd : path.dirname(path.resolve(filename))
  const allOptions = {cwd, ...options}
  try {
    const schema = parseFileAsJSONSchema(filename, text)
    // (standard input has no name, so it gets the one that other schemas without one get)
    const name = filename === null ? 'NoName' : stripExtension(filename)
    return await compileDocument(schema, name, allOptions, filename ?? undefined)
  } catch (e) {
    throw explain(e, filename && path.resolve(filename), text, allOptions)
  }
}

/**
 * Compiles a set of schema files together, into modules that import the types they share from
 * one another (`import type {…} from "./other.js"`) instead of each declaring its own copy of
 * them. What a file declares under `definitions`/`$defs`, and whatever its root type reaches, is
 * what the others can import from it; a type from a file outside the set is declared inline, as
 * `compileFromFile` would. The files of the set are read from disk once, up front; relative
 * `$ref`s resolve against the file they appear in.
 *
 * @param files each schema file to compile and the path its module will be written to (import
 * paths are computed between output paths); both relative to `options.cwd` (by default the
 * working directory), if not absolute. An `outputPath` should end in `.d.ts`/`.ts`,
 * `.d.mts`/`.mts` or `.d.cts`/`.cts`, which the other modules import as `.js`, `.mjs` or `.cjs`;
 * any other ending is imported with `.js` appended
 * @returns the TypeScript for each file, in order. Writes nothing.
 */
export async function compileFiles(
  files: {filename: string; outputPath: string}[],
  options: Partial<Options> = {},
): Promise<string[]> {
  validateOptions(options)
  const cwd = options.cwd ?? DEFAULT_OPTIONS.cwd
  const members = files.map(_ => ({
    name: _.filename,
    file: path.resolve(cwd, _.filename),
    outputPath: path.resolve(cwd, _.outputPath),
  }))
  assertDistinct(members, 'file', 'are the same schema file')
  assertDistinct(members, 'outputPath', 'would both be written to the same file')

  const contents = new Map(members.map(_ => [_.file, readSchemaFile(_.file)]))
  const modules = await allOrMistakes(
    members.map(async ({name, file, outputPath}): Promise<Module> => {
      // A file's definitions are what the others import from it, so they are always declared
      const all = {...options, unreachableDefinitions: true}
      const {ast, unreachableDefinitions, options: full} = await compileInSet(name, file, contents, all)
      return {file, outputPath, ast, unreachableDefinitions, options: full}
    }),
  )
  return generateModules(modules)
}

/** @param contents of all files of the set, by their absolute path */
async function compileInSet(
  name: string,
  file: string,
  contents: ReadonlyMap<string, string>,
  options: Partial<Options>,
): Promise<Compiled> {
  const text = contents.get(file)!
  const allOptions = {...options, cwd: path.dirname(file)}
  try {
    return await compileToAST(
      parseFileAsJSONSchema(file, text),
      stripExtension(name),
      allOptions,
      {paths: [...contents.keys()], areKnown: true},
      {file, files: contents},
    )
  } catch (e) {
    throwInFile(explain(e, file, text, allOptions), name)
  }
}

/**
 * Compiles schema files into the text of one: each type is there once, whichever files refer to it, and different
 * types that ask for the same name get names of their own, as within one schema.
 *
 * It compiles a schema that has a definition for each file, with a `$ref` to it.
 *
 * @param filenames relative to the working directory, if not absolute
 * @internal
 */
export async function compileToOneFile(filenames: string[], options: Partial<Options> = {}): Promise<string> {
  validateOptions(options)
  const files = filenames.map(_ => path.resolve(_))
  const contents = new Map(files.map((file, i) => [file, readSchemaFile(filenames[i])]))
  const allOptions = {...options, cwd: path.dirname(files[0])}
  const keys = definitionKeysFor(files)
  const schema = {$defs: Object.fromEntries(files.map((file, i) => [keys[i], {$ref: toLocation(file)}]))}
  try {
    const parsed = await parseDocument(
      schema as JSONSchema4,
      '',
      allOptions,
      {paths: files, areKnown: true},
      // (it is no file, so its path is one that no file can have)
      {file: path.resolve(files[0], 'all'), files: contents, isOneFile: true},
    )
    const compiled = await nameTypes(parsed, {file: '', files: contents, isOneFile: true})
    return toText(compiled)
  } catch (e) {
    // The error may be about any of them. Each by itself tells what is wrong with it, and where
    await allOrMistakes(files.map((file, i) => compileInSet(filenames[i], file, contents, options)))
    throw e
  }
}

/**
 * What a schema without a title is named after: its file's name. Files that are called the same have as many of their
 * folders before it as it takes to tell them apart, so that a file elsewhere makes no difference.
 */
function definitionKeysFor(files: string[]): string[] {
  const parts = files.map(_ => stripExtension(_).split(path.sep))
  const groups = new Map<string, number[]>()
  parts.forEach((_, i) => {
    const name = typeName(_[_.length - 1])
    groups.set(name, [...(groups.get(name) ?? []), i])
  })
  const keys: string[] = []
  for (const group of groups.values()) {
    const last = (count: number) => group.map(_ => parts[_].slice(-count).join('/'))
    const paths = last(Infinity).map(typeName)
    const isTwice = new Set(paths.filter((_, i) => paths.indexOf(_) !== i))
    let count = 1
    while (new Set(last(count).map(typeName)).size < new Set(paths).size) {
      count++
    }
    const names = last(count)
    group.forEach((file, i) => {
      keys[file] = isTwice.has(paths[i]) ? `${names[i]}${path.extname(files[file])}` : names[i] // (`a.json` and `a.yaml`)
    })
  }
  const taken = new Set<string>()
  return keys.map(key => {
    let free = key
    for (let i = 1; taken.has(free); i++) {
      free = `${key}${i}`
    }
    taken.add(free)
    return free
  })
}

/** @param what is wrong with two of them having the same `key` */
function assertDistinct<K extends string>(members: ({name: string} & Record<K, string>)[], key: K, what: string) {
  const seen = new Map<string, string>()
  for (const member of members) {
    if (seen.has(member[key])) {
      throw new UserReferenceError(
        `compileFiles: ${JSON.stringify(seen.get(member[key]))} and ${JSON.stringify(member.name)} ${what}`,
      )
    }
    seen.set(member[key], member.name)
  }
}

/** @internal */
export function readSchemaFile(filename: string): string {
  try {
    if (!fs) {
      throw new Error('there are no files in a browser')
    }
    return fs.readFileSync(filename, 'utf8')
  } catch (error) {
    throw new UserReferenceError(`Unable to read file "${filename}" (${(error as Error).message})`)
  }
}

export function compile(
  schema: JSONSchema4 | JSONSchema6 | JSONSchema7 | boolean,
  name: string,
  options: Partial<Options> = {},
): Promise<string> {
  return compileDocument(schema, name, options).catch(e => {
    if (e instanceof ValidationError) {
      e.message.split('\n').forEach(_ => error(_))
    }
    throw e
  })
}

/** Where a schema called `name` may have been read from: that path, or without an extension one of the usual ones */
function pathsFor(name: string | undefined, cwd = ''): string[] {
  if (name === undefined) {
    return [] // (JavaScript callers can leave the name out)
  }
  const names = stripSchemaExtension(name) !== name ? [name] : ['', '.json', '.yaml', '.yml'].map(_ => name + _)
  return names.flatMap(_ => [path.resolve(_), path.resolve(cwd, _)])
}

/** @param file the path that `schema` was read from, if that is known */
async function compileDocument(
  schema: JSONSchema4 | JSONSchema6 | JSONSchema7 | boolean,
  name: string,
  options: Partial<Options>,
  file?: string,
): Promise<string> {
  validateOptions(options)

  // Initial clone to avoid mutating the input. Downstream code reads schema
  // keys generically rather than validating them against a specific draft's
  // shape (e.g. `exclusiveMaximum` is never interpreted as a boolean vs. a
  // number), so this cast doesn't change runtime behavior -- see #359.
  // (not kept here, as it is no longer needed once it is parsed: see `compileToAST`)
  const clone = () => cloneDeepPlain(schema) as JSONSchema4
  const compiledFiles =
    file === undefined
      ? {paths: pathsFor(name, options.cwd), areKnown: false}
      : {paths: [path.resolve(file)], areKnown: true}
  return compileToAST(
    clone(),
    file === undefined ? stripSchemaExtension(name ?? '') : name,
    options,
    compiledFiles,
  ).then(toText)
}

function toText({ast, unreachableDefinitions, options, time}: Compiled): string {
  const generated = toFile([options.bannerComment, ...generate(ast, options, unreachableDefinitions)], options.style)
  log('magenta', 'generator', time(), '✅ Result:', generated)
  return generated
}

/** An option that is `undefined` counts as not given, one of `style`'s included */
function withDefaults(options: Partial<Options>): Options {
  return {
    ...DEFAULT_OPTIONS,
    ...withoutUndefined(options),
    // copied, since they are read after an `await`, when the caller may have changed them
    $refOptions: copyRefOptions(options.$refOptions),
    formatTypes: {...(options.formatTypes ?? DEFAULT_OPTIONS.formatTypes)},
    style: {...DEFAULT_OPTIONS.style, ...withoutUndefined(options.style ?? {})},
  }
}

/** (each part, such as `dereference`, is copied too) */
function copyRefOptions($refOptions: RefOptions = {}): RefOptions {
  const copy: Record<string, unknown> = withoutUndefined($refOptions)
  for (const key in copy) {
    copy[key] = isPlainObject(copy[key]) ? withoutUndefined(copy[key] as object) : copy[key]
  }
  return copy as RefOptions
}

function withoutUndefined<T extends object>(options: T): Partial<T> {
  const given: Partial<T> = {}
  // (inherited options count: a caller may derive one set from another with `Object.create`)
  for (const key in options) {
    if (options[key] !== undefined) {
      given[key] = options[key]
    }
  }
  return given
}

interface Compiled {
  ast: AST
  unreachableDefinitions: AST[]
  options: Options
  /** The files that were loaded for it, only with `declareExternallyReferenced: false` */
  externalDocuments?: ExternalDocuments
  time(): string
}

/**
 * Every phase up to the generator, on `schema` itself (the caller passes a copy it owns). `set`
 * is passed only when compiling a set of files together: see `compileFiles`. `compiledFiles` are
 * those that a type can be in without being external.
 *
 * The schema takes as much memory as the types made from it, so nothing may hold on to it once they are there: an
 * `async` function would, until it is done, which is why this one isn't.
 */
function compileToAST(
  schema: JSONSchema4,
  name: string,
  options: Partial<Options>,
  compiledFiles: CompiledFiles,
  set?: SchemaSet,
): Promise<Compiled> {
  return parseDocument(schema, name, options, compiledFiles, set).then(_ => nameTypes(_, set))
}

/** What `parseDocument` made of a schema: types that have yet to get their names */
interface Parsed extends Compiled {
  reservedNames: ReturnType<typeof definitionNames>
  documentsById: SchemaSet['documentsById']
}

/** The first phases: from the schema to types */
async function parseDocument(
  schema: JSONSchema4,
  name: string,
  options: Partial<Options>,
  compiledFiles: CompiledFiles,
  set?: SchemaSet,
): Promise<Parsed> {
  if (!isBoolean(schema) && (!schema || typeof schema !== 'object' || Array.isArray(schema) || isOpaque(schema))) {
    throw new UserError(
      `${name ? `"${name}"` : 'The input'} is not a JSON Schema: a schema is an object or a boolean, and this is ${describeValue(schema)}.`,
    )
  }

  const _options = withDefaults(options)

  readVerbose()
  const start = Date.now()
  function time() {
    return `(${Date.now() - start}ms)`
  }

  // normalize options
  if (!_options.cwd.endsWith('/')) {
    _options.cwd += '/'
  }

  const {dereferencedPaths, dereferencedSchema, externalDocuments, documentsById} = await dereference(
    schema,
    _options,
    set,
    _options.declareExternallyReferenced ? undefined : compiledFiles,
  )
  if (isVerbose()) {
    if (isDeepEqual(schema, dereferencedSchema)) {
      log('green', 'dereferencer', time(), '✅ No change')
    } else {
      log('green', 'dereferencer', time(), '✅ Result:', dereferencedSchema)
    }
  }

  const errors = validate(dereferencedSchema, name)
  if (errors.length) {
    throw new ValidationError(errors.join('\n'))
  }
  log('green', 'validator', time(), '✅ No change')

  const normalized = normalize(dereferencedSchema, dereferencedPaths, name, _options)
  log('yellow', 'normalizer', time(), '✅ Result:', normalized)

  const processed: Processed = new Map()
  let parsed: AST
  let parsedDefinitions: AST[]
  try {
    if (set?.isOneFile) {
      const {files, definitions} = parseFiles(normalized, _options, processed)
      parsed = {type: 'UNION', params: files} // (only to name them together)
      parsedDefinitions = definitions
    } else {
      parsed = parseRoot(normalized, name, _options, processed)
      // Definitions that aren't referenced anywhere in the schema still need to be
      // declared. An object root declares them while its interface is parsed; for
      // any other kind of root they are parsed here and handed to the generator.
      parsedDefinitions = parseUnreachableDefinitions(normalized, _options, processed)
    }
  } catch (e) {
    throw e instanceof MalformedKeywordError ? e.within({file: name}) : e
  }
  nameAnonymousRecursiveTypes([parsed, ...parsedDefinitions], processed, dereferencedPaths)
  return {
    ast: parsed,
    unreachableDefinitions: parsedDefinitions,
    reservedNames: definitionNames(normalized, _options),
    documentsById,
    options: _options,
    externalDocuments,
    time,
  }
}

/** The phases that work on types alone */
async function nameTypes(
  {ast: parsed, unreachableDefinitions: parsedDefinitions, reservedNames, documentsById, ...rest}: Parsed,
  set?: SchemaSet,
): Promise<Compiled> {
  const {externalDocuments, options, time} = rest
  const unreachableDefinitions = assignNames(
    parsed,
    parsedDefinitions,
    reservedNames,
    set !== undefined && set.externalKey === undefined && !set.isOneFile,
  )
  log('blue', 'parser', time(), '✅ Result:', parsed)

  const roots = set?.isOneFile ? (parsed as TUnion).params : [parsed]
  const optimizerMemo = new Map<AST, AST | undefined>()
  const [optimized, ...optimizedUnreachableDefinitions] = [...new Set([...roots, ...unreachableDefinitions])].map(ast =>
    optimize(ast, options, optimizerMemo),
  )
  // The optimizer compares types by their text, some of them before it is done with the types within
  forgetGeneratedTypes()
  log('cyan', 'optimizer', time(), '✅ Result:', optimized)

  if (externalDocuments?.size && set?.externalKey === undefined) {
    await findExternalNames(
      optimized,
      optimizedUnreachableDefinitions,
      externalDocuments,
      documentsById,
      options,
      set?.files,
    )
  }

  return {...rest, ast: optimized, unreachableDefinitions: optimizedUnreachableDefinitions}
}

/** Compiles the other files that named types are from, to find out under which names they declare those */
async function findExternalNames(
  ast: AST,
  unreachableDefinitions: AST[],
  documents: ExternalDocuments,
  documentsById: SchemaSet['documentsById'],
  options: Options,
  set: SchemaSet['files'] = new Map(),
): Promise<void> {
  const contents = new Map([
    ...[...set].map(([file, contents]) => [fileKey(file), contents] as const),
    ...[...documents].map(([key, {contents}]) => [key, contents] as const),
  ])
  const textOf = textReader(contents)
  const forOptions = optionsKey(options)
  const declaredBy = new Map<string, Declared>()
  const toCompile = new Set<string>()
  // One level at a time, since what is only in a type that is left out doesn't matter
  do {
    // (one after another, as each may load many files)
    for (const key of toCompile) {
      const {path, document} = documents.get(key)!
      const file: SchemaSet = {
        file: /^https?:/i.test(path) ? path : key,
        files: contents,
        externalKey: key,
        documentsById,
      }
      declaredBy.set(key, await declaredTypes(document, file, options, forOptions, textOf))
    }
    toCompile.clear()
    findDeclarations(ast, unreachableDefinitions, {
      imports(ast) {
        const origins = originsOf(ast)
        // (this file is to declare a type if it has it too)
        if (!origins.every(_ => _ !== undefined)) {
          return false
        }
        const unknown = origins.filter(_ => !declaredBy.has(_.file))
        if (unknown.length) {
          unknown.forEach(_ => toCompile.add(_.file))
          return true
        }
        origins.forEach(({file, names, pointer}) =>
          declaredBy
            .get(file)!
            .get(pointer)
            ?.forEach(_ => names.add(_)),
        )
        return isDeclaredInOrigin(ast)
      },
    })
  } while (toCompile.size)
}

type Declared = ReadonlyMap<string, ReadonlySet<string>>

/**
 * What `declaredTypes` found, by file and options, and the text of each file that it depends on. Without
 * it, compiling a folder of schemas that refer to each other would compile each of them for each other one.
 */
const declaredCache = new Map<string, {texts: Map<string, string>; declared: Declared}>()
const MAX_CACHED = 1000

/** The types that compiling `file` on its own declares, as `nameEntry` gives them, by the `pointer` of their schemas */
async function declaredTypes(
  document: unknown,
  file: SchemaSet,
  options: Options,
  forOptions: string | undefined,
  textOf: (key: string) => string | undefined,
): Promise<Declared> {
  const key = file.externalKey!
  const cacheKey = [key, forOptions, ...(file.documentsById ?? [])].join('\0')
  const cached = declaredCache.get(cacheKey)
  if (cached && [...cached.texts].every(([key, text]) => textOf(key) === text)) {
    return cached.declared
  }
  const rootTargets = rootTargetPointers(document)
  // An unused definition that is malformed only gets in the way if all have to be declared
  for (const unreachableDefinitions of [true, false]) {
    const declared = new Map<string, Set<string>>()
    try {
      const copy = cloneDeepPlain(document) as JSONSchema4
      const compiled = await compileToAST(
        copy,
        stripExtension(key.replace(/\?.*$/, '')), // (as `justName` has it, for a `$ref` to the file)
        {...options, unreachableDefinitions},
        {paths: [], areKnown: true},
        file,
      )
      findDeclarations(compiled.ast, compiled.unreachableDefinitions, {
        // (what is only in a type of a third file is not in this one's output, with this option)
        imports: ast => originsOf(ast).every(_ => _ !== undefined && _.file !== key),
        declared(ast) {
          // (a `$ref` can be merged into a copy of what it leads to, and the first of those gets the name)
          for (const origin of originsOf(ast).flatMap(_ => [_, _?.copyOf])) {
            if (origin?.file === key) {
              const {pointer} = origin
              const pointers = pointer === '[]' ? [pointer, ...rootTargets] : [pointer]
              pointers.forEach(_ => declared.set(_, (declared.get(_) ?? new Set()).add(nameEntry(ast))))
            }
          }
        },
      })
      if (forOptions !== undefined) {
        const texts = [key, ...compiled.externalDocuments!.keys()].map(_ => [_, textOf(_)] as const)
        if (texts.every((_): _ is [string, string] => _[1] !== undefined)) {
          if (declaredCache.size >= MAX_CACHED) {
            declaredCache.clear()
          }
          declaredCache.set(cacheKey, {texts: new Map(texts), declared})
        }
      }
      return declared
    } catch (e) {
      log('yellow', 'dereferencer', "Can't compile", key, 'on its own', e)
    }
  }
  return new Map() // (such as a list of schemas)
}

/** Each file's text as last seen, so that comparing it to the same one again is instant */
const lastTexts = new Map<string, string>()

/** Reads the text of files, by `fileKey`; undefined for a file that isn't there, or isn't text */
function textReader(contents: ReadonlyMap<string, unknown>): (key: string) => string | undefined {
  const texts = new Map<string, string | undefined>()
  return key => {
    if (!texts.has(key)) {
      const data = contents.get(key)
      const text = data instanceof Uint8Array ? new TextDecoder().decode(data) : data
      if (typeof text === 'string' && lastTexts.get(key) !== text) {
        if (lastTexts.size >= MAX_CACHED) {
          lastTexts.clear()
        }
        lastTexts.set(key, text)
      }
      texts.set(key, typeof text === 'string' ? lastTexts.get(key) : undefined)
    }
    return texts.get(key)
  }
}

/**
 * The same for options that give the same types (so not `cwd`, or how those are printed). Undefined if it can't
 * tell: a function may return something else next time.
 */
function optionsKey(options: Options): string | undefined {
  try {
    return JSON.stringify({...options, bannerComment: '', cwd: '', style: {}}, (_, value: unknown) => {
      if (typeof value === 'function') {
        throw new TypeError("Can't compare functions")
      }
      return value instanceof RegExp ? String(value) : value
    })
  } catch {
    return undefined
  }
}

export {UserError, ValidationError} from './utils'
export type {FileInfo, Parser, RefOptions, Resolver} from './files'
