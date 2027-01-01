import {JSONSchema4, JSONSchema6, JSONSchema7} from 'json-schema'
// The published .d.ts carries the `@ts-ignore` (as JSDoc, or tsc would drop it): under `module: node16`, importing this
// ES module from it is TS1541. The type resolves regardless, and the `resolution-mode` attribute that TypeScript asks for
// instead is a syntax error before 5.3, with `skipLibCheck` or without.
/** @ts-ignore */
import {findDeclarations, forgetGeneratedTypes, generate} from './generator'
import type {Style} from './layout'
import {assignNames, nameAfterFile, rootNameFor} from './names'
import {normalize} from './normalizer'
import {cwd, fs, isVerbose, path, whyNoFiles} from './node'
import {optimize} from './optimizer'
import {type Input, ParsedContent, readAddress, type RefOptions} from './files'
import {isDeepEqual} from './objects'
import {definitionNames, nameAnonymousRecursiveTypes, parseRoot, parseUnreachableDefinitions, Processed} from './parser'
import {
  CompiledFiles,
  dereference,
  DereferencedDocuments,
  describeValue,
  ExternalDocuments,
  keyOfPath,
  linkSet,
  NamedSchemas,
  SchemaSet,
} from './resolver'
import {isOpenAPI} from './openapi'
import {decodePercent, isWebAddress, splitRef, withoutSecrets} from './pointer'
import {isUrl, toLocation} from './references'
import {
  cloneDeepPlain,
  error,
  isOpaque,
  isStackOverflow,
  log,
  parseFileAsJSONSchema,
  readVerbose,
  RefError,
  stripExtension,
  stripSchemaExtension,
  UserError,
  UserReferenceError,
  ValidationError,
  isPlainObject,
} from './utils'
import {MalformedKeywordError, validate} from './validator'
import {assertCanHoldCode, ForApi, LeftOut, validateOptions} from './optionValidator'
import {leaveOutInvalid, leftOutIn, newLeftOut, report} from './unused'
import {isDeclaredInOrigin, nameEntry, originsOf, rootTargetPointers} from './externalTypes'
import {GivenName, InferredSchema, JSONSchema as LinkedJSONSchema} from './types/JSONSchema'
import {AST} from './types/AST'
import {generateModules, Module, toModule} from './modules'
import {generateOneFile} from './oneFile'
import {allOrMistakes, explain, throwInFile} from './mistakes'
import {printValidators} from './validatorFile'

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
   * `false` leaves objects that say nothing about their keys open, such as a plain `{type: 'object'}`.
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
   * Export the schema too, as a constant that is called after its type: `PersonSchema` for `Person`. It includes what
   * `$ref`s to other files lead to. With `'ajv'`, its type tells [Ajv](https://ajv.js.org) which type it checks for.
   * With `validators`, `Person` also hands the schema over to libraries that need it, such as for the tools of an AI model.
   *
   * The output is then more than types, so it belongs in a `.ts` file, not in a `.d.ts` one.
   */
  exportSchema: boolean | 'ajv'
  /**
   * Does nothing: the output is always laid out. Code that was written for version 17 or older may still set this.
   * @deprecated Remove it
   */
  format?: boolean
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
  unreachableDefinitions?: boolean
  /**
   * Append `| undefined` to the type of every optional property, for consumers that compile with
   * TypeScript's [`exactOptionalPropertyTypes`](https://www.typescriptlang.org/tsconfig#exactOptionalPropertyTypes).
   */
  undefinedOptionalProperties: boolean
  /**
   * Generate unknown type instead of any
   */
  unknownAny: boolean
  /**
   * Also generate code that checks whether a value has a type, as a value with the same name:
   * `Person.is(value)`, `Person.parse(value)` and `Person.errors(value)`. The output is then a `.ts` file.
   */
  validators: boolean
  /**
   * With `validators`: whether they check a string's `format`, such as `date`. By default, that is up to the JSON Schema
   * draft in `$schema`: they do, unless it is 2019-09 or later.
   */
  validateFormats?: boolean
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
  exportSchema: false,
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
  unreachableDefinitions: undefined, // (`true`, but for those with a mistake)
  undefinedOptionalProperties: false,
  unknownAny: true,
  validators: false,
  validateFormats: undefined,
}

/**
 * @param filename the path of a schema, or its URL. That can be on your own machine, such as
 * `http://localhost:3000/openapi.json`
 */
export async function compileFromFile(filename: string, options: Partial<Options> = {}): Promise<string> {
  if (!isWebAddress(filename)) {
    return compileText(readSchemaFile(filename), filename, options)
  }
  const copy = copyOptions(options) // (the caller may change them during the download)
  return compileText(await readAddress(filename, copy.$refOptions), filename, copy)
}

/**
 * Compiles what was read from a file or URL, or from standard input if `filename` is null
 *
 * @internal
 */
export async function compileText(
  input: string | Input,
  filename: string | null,
  options: Partial<Options>,
): Promise<string> {
  const {data, location} = typeof input === 'string' ? {data: input, location: undefined} : input
  // $refs are relative to the directory of the file, unless the user passed a `cwd` (see #324)
  let allOptions = {cwd: filename === null ? DEFAULT_OPTIONS.cwd : path.dirname(path.resolve(filename)), ...options}
  let file = filename && path.resolve(filename)
  if (filename !== null && location !== undefined) {
    if (options.cwd !== undefined && !isWebAddress(options.cwd)) {
      // (it could then read the files in there)
      throw new UserError(
        "The option cwd can't be a directory if the schema is at a URL: its $refs lead to other URLs.",
      )
    }
    // (from here on, nothing gets to know the password)
    filename = file = withoutSecrets(filename)
    allOptions = {...options, cwd: options.cwd ?? new URL('.', location).href}
  }
  // (one that a user's own resolver gave as an object has no text)
  const text = typeof data === 'string' ? data : undefined
  try {
    const schema = text === undefined ? (cloneDeepPlain(data) as JSONSchema4) : parseFileAsJSONSchema(filename, text)
    // (standard input has no name, so it gets the one that other schemas without one get)
    const name = filename === null ? 'NoName' : stripExtension(location === undefined ? filename : decodeName(filename))
    const source = {file: file ?? undefined, location: options.cwd === undefined ? location : undefined}
    return await compileDocument(schema, name, allOptions, source)
  } catch (e) {
    throw text === undefined ? e : explain(e, file, text, allOptions)
  }
}

/** `/Order%20Item.json` is called like the file `Order Item.json` */
function decodeName(address: string): string {
  const start = address.lastIndexOf('/') + 1
  return address.slice(0, start) + decodePercent(address.slice(start)).replace(/\//g, '-')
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
  files.forEach(_ => assertCanHoldCode(_.outputPath, options))
  if (files.some(_ => isWebAddress(_.filename))) {
    throw new UserError('Only files can be compiled together. Compile a schema that is at a URL by itself.')
  }
  const cwd = options.cwd ?? DEFAULT_OPTIONS.cwd
  const members = files.map(_ => ({
    name: _.filename,
    file: path.resolve(cwd, _.filename),
    outputPath: path.resolve(cwd, _.outputPath),
  }))
  assertDistinct(members, 'file', 'are the same schema file')
  assertDistinct(members, 'outputPath', 'would both be written to the same file')

  // A file's definitions are what the others import from it, so they are always declared
  return generateModules(await compileSet(members, {...options, unreachableDefinitions: true}))
}

/**
 * Compiles schema files into the text of one: each type is there once, whichever files refer to it, and different
 * types with the same name get names of their own (see `generateOneFile`).
 *
 * @param filenames relative to the working directory, if not absolute
 * @internal
 */
export async function compileToOneFile(filenames: string[], options: Partial<Options> = {}): Promise<string> {
  validateOptions(options)
  const members = filenames.map(name => ({name, file: path.resolve(name), outputPath: ''}))
  return generateOneFile(await compileSet(members, options, true), options.unreachableDefinitions !== false)
}

/**
 * Compiles several schemas into the text of one file. Each type is there once, however many of the schemas have it, and
 * different types with the same name get names of their own.
 *
 * @param schemas by the names for their types, whatever `title` they have. A `$ref` in one can lead to another by that
 * name: `{$ref: 'Address'}`. For those to files, a schema counts as a file of that name in `options.cwd`, which is the
 * working directory by default
 */
export async function compileAll(
  schemas: Record<string, JSONSchema4 | JSONSchema6 | JSONSchema7 | InferredSchema | boolean>,
  options: Partial<Options> = {},
): Promise<string> {
  validateOptions(options)
  if (!isPlainObject(schemas)) {
    throw new UserError(
      `The schemas have to be an object with one for each name, such as {Person: {…}}, and this is ${describeValue(schemas)}.`,
    )
  }
  const copy = copyOptions(options)
  const cwd = copy.cwd ?? DEFAULT_OPTIONS.cwd
  const members = Object.entries(schemas).map(([name, schema]) => {
    const shown = isWebAddress(name) ? withoutSecrets(name) : name
    assertIsSchema(schema, shown)
    if (isOpenAPI(schema)) {
      throw new UserError(`"${shown}" is an OpenAPI document. Compile it by itself, with compile().`)
    }
    const file = locationIn(cwd, name)
    return {
      name: shown,
      key: name,
      file,
      fileKey: keyOfPath(file),
      outputPath: '',
      schema: new ParsedContent(cloneDeepPlain(schema)),
      place: placeOfName(name),
    }
  })
  assertDistinct(members, 'fileKey', 'are the same name')
  if (!members.length) {
    return toModule([], [], [], withDefaults(copy))
  }
  return generateOneFile(await compileSet(members, copy, true), copy.unreachableDefinitions !== false)
}

/** Where a schema called `name` would be if it was a file in `cwd`, which can be a URL. `name` can be one too */
function locationIn(cwd: string, name: string): string {
  if (isWebAddress(name)) {
    try {
      const url = new URL(name.replace(/#.*/, ''))
      url.username = url.password = '' // (or a `$ref` from there would have them)
      return url.href
    } catch {} // (it only looks like one)
  }
  const location = isUrl(cwd)
    ? new URL(`./${name.replace(/[%?#\\]/g, encodeURIComponent)}`, cwd.replace(/\/?$/, '/')).href
    : path.resolve(cwd, name)
  // (Windows has the drive in either case, and `$ref`s lead to one spelling)
  return location.replace(/^(file:\/\/\/)?[a-z]:(?=[\\/])/, _ => _.slice(0, -2) + _.slice(-2).toUpperCase())
}

/** See `Module`. The same on every system, so without `path` */
function placeOfName(name: string): string[] {
  const written = isWebAddress(name) ? decodePercent(withoutSecrets(name)) : name
  const parts = stripSchemaExtension(written).split('/').filter(Boolean)
  return parts.length ? parts : ['']
}

/** What a `$ref` can call the schemas: their names, and their `$id`s if those are URLs that no two have */
function nameSchemas(members: Member[]): NamedSchemas {
  const locations = new Map<string, string>()
  const ids = new Map<string, Set<string>>()
  for (const {key: name = '', file, schema} of members) {
    const location = toLocation(file)
    locations.set(isWebAddress(name) ? name.replace(/#.*/, '') : name, location)
    const {$id, id} = Object(schema!.document) as JSONSchema6 & JSONSchema4
    const ownId = $id ?? id
    if (typeof ownId === 'string' && isUrl(ownId)) {
      const [url] = splitRef(ownId)
      ids.set(url, (ids.get(url) ?? new Set()).add(location))
    }
  }
  for (const [id, [location, other]] of ids) {
    if (other === undefined && !locations.has(id)) {
      locations.set(id, location)
    }
  }
  const typeNames = new Map(members.map(_ => [keyOfPath(_.file), rootNameFor(_.place![_.place!.length - 1])]))
  return {locations, typeNames}
}

/**
 * Every phase up to the generator, for files that are compiled together
 *
 * @param isOneFile whether they are for one output. Another file may refer to a definition that its own file doesn't
 * use, so all of those are looked at then, but one that nothing refers to may be malformed.
 */
async function compileSet(members: Member[], options: Partial<Options>, isOneFile = false): Promise<Module[]> {
  const contents = new Map<string, unknown>(members.map(_ => [_.file, _.schema ?? readSchemaFile(_.file)]))
  const parse = (file: string) => {
    const content = contents.get(file)
    return content instanceof ParsedContent
      ? (cloneDeepPlain(content.document) as JSONSchema4)
      : parseFileAsJSONSchema(file, content as string)
  }
  const named = members.some(_ => _.schema) ? nameSchemas(members) : undefined
  const compiledFiles = {paths: [...contents.keys()], areKnown: true}
  const modules = await allOrMistakes(
    members.map(async (member): Promise<Module> => {
      const {name, file, outputPath} = member
      const isFile = !member.schema
      const withoutExtension = isFile ? stripExtension : stripSchemaExtension // (`user.created` is all name)
      const set: SchemaSet = {file, files: contents, isOneFile, named}
      const compileWith = async (options: Partial<Options>) => {
        const allOptions = {...options, cwd: path.dirname(file)}
        try {
          return await compileToAST(parse(file), withoutExtension(name), allOptions, compiledFiles, set)
        } catch (e) {
          if (!isFile && e instanceof RefError) {
            e.message += ` (in ${name})` // (that only says what the $ref leads to)
          }
          return throwInFile(isFile ? explain(e, file, contents.get(file) as string, allOptions) : e, name)
        }
      }
      const compiled =
        isOneFile && options.unreachableDefinitions === false
          ? compileWith({...options, unreachableDefinitions: true}).catch(() => compileWith(options))
          : compileWith(options)
      const {ast, unreachableDefinitions, exportedSchema, options: full, reservedNames, written} = await compiled
      return {
        name,
        file,
        place: member.place ?? stripExtension(file).split(path.sep),
        extension: name.slice(withoutExtension(name).length),
        outputPath,
        ast,
        unreachableDefinitions,
        exportedSchema,
        options: full,
        reservedNames: [...reservedNames.keys()],
        written: written && {...written, isAlone: true},
      }
    }),
  )
  // (an OpenAPI document has its own already, unless it is only a schema like the others)
  const others = modules.filter(_ => options.validators && !_.written)
  if (others.length) {
    const documents = members.map(_ => [_.file, parse(_.file)] as const)
    const isApi = ([, document]: (typeof documents)[number]) => isOpenAPI(document)
    // (what the first one is decides how the others are read)
    const sorted = [...documents.filter(_ => !isApi(_)), ...documents.filter(isApi)]
    const linked = await linkSet(
      new Map(sorted),
      others[0].options,
      file => others.some(_ => _.file === file),
      named?.locations,
    )
    others.forEach(_ => (_.written = {...linked(_.file), isAlone: false}))
  }
  return modules
}

function assertIsSchema(schema: unknown, name: string): void {
  if (
    typeof schema !== 'boolean' &&
    (!schema || typeof schema !== 'object' || Array.isArray(schema) || isOpaque(schema))
  ) {
    throw new UserError(
      `${name ? `"${name}"` : 'The input'} is not a JSON Schema: a schema is an object or a boolean, and this is ${describeValue(schema)}.`,
    )
  }
}

interface Member {
  name: string
  file: string
  outputPath: string
  /** If it isn't to be read from `file`. That only says then what `$ref`s are relative to, and what leads to it */
  schema?: ParsedContent
  /** What the caller called it then. (`name` is without a password in a URL) */
  key?: string
  /** What to name its types after then, as in `Module` */
  place?: string[]
}

/** @param what is wrong with two of them having the same `key` */
function assertDistinct<K extends string>(members: ({name: string} & Record<K, string>)[], key: K, what: string) {
  const seen = new Map<string, string>()
  for (const member of members) {
    if (seen.has(member[key])) {
      throw new UserReferenceError(
        `${JSON.stringify(seen.get(member[key]))} and ${JSON.stringify(member.name)} ${what}`,
      )
    }
    seen.set(member[key], member.name)
  }
}

/** @internal */
export function readSchemaFile(filename: string): string {
  try {
    if (!fs) {
      throw new Error(whyNoFiles)
    }
    return fs.readFileSync(filename, 'utf8')
  } catch (error) {
    throw new UserReferenceError(`Unable to read file "${filename}" (${(error as Error).message})`)
  }
}

export function compile(
  schema: JSONSchema4 | JSONSchema6 | JSONSchema7 | InferredSchema | boolean,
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

/**
 * @param source where `schema` was read from, if it was: it is changed then, and otherwise copied, as it is the caller's
 * @internal
 */
export async function compileDocument(
  schema: JSONSchema4 | JSONSchema6 | JSONSchema7 | InferredSchema | boolean,
  name: string,
  options: Partial<Options>,
  source?: {file: string | undefined; location?: string},
): Promise<string> {
  validateOptions(options)

  // Initial clone to avoid mutating the input. Downstream code reads schema
  // keys generically rather than validating them against a specific draft's
  // shape (e.g. `exclusiveMaximum` is never interpreted as a boolean vs. a
  // number), so this cast doesn't change runtime behavior -- see #359.
  // (not kept here, as it is no longer needed once it is parsed: see `compileToAST`)
  const clone = () => (source ? schema : cloneDeepPlain(schema)) as JSONSchema4
  const file = source?.file
  const compiledFiles =
    file === undefined
      ? {paths: pathsFor(name, options.cwd), areKnown: false}
      : {
          paths: [source?.location ?? (isWebAddress(file) ? file : path.resolve(file))],
          areKnown: true,
          location: source?.location,
        }
  return compileToAST(
    clone(),
    file === undefined ? stripSchemaExtension(name ?? '') : name,
    options,
    compiledFiles,
  ).then(({ast, unreachableDefinitions, exportedSchema, options, reservedNames, written, time}) => {
    const {enums, interfaces, types} = findDeclarations(ast, unreachableDefinitions)
    const declarations = generate(ast, options, unreachableDefinitions, undefined, reservedNames.keys())
    const validators = ([name]: string[]) =>
      written
        ? {
            code: printValidators(
              [...types, ...interfaces, ...enums.flat()],
              written,
              ast,
              options,
              [options.bannerComment, ...declarations].join('\n'),
              name === undefined ? undefined : {name, schema: exportedSchema},
            ),
          }
        : {code: []}
    const schemas = [{schema: exportedSchema, typeName: ast.standaloneName!}]
    const generated = toModule(declarations, [], schemas, options, validators)
    log('magenta', 'generator', time(), '✅ Result:', generated)
    return generated
  })
}

/** For what reads them after an `await`, when the caller may have changed them */
function copyOptions(options: Partial<Options>): Partial<Options> {
  const {$refOptions, formatTypes, style} = options
  return withoutUndefined({
    ...withoutUndefined(options),
    $refOptions: copyRefOptions($refOptions),
    formatTypes: formatTypes && {...formatTypes},
    style: style && {...style},
  })
}

/** An option that is `undefined` counts as not given, one of `style`'s included */
function withDefaults(options: Partial<Options>): Options {
  return {
    ...DEFAULT_OPTIONS,
    ...withoutUndefined(options),
    unreachableDefinitions: options.unreachableDefinitions ?? true,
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
  /** The names of all definitions, used or not */
  reservedNames: ReturnType<typeof definitionNames>
  /** The files that were loaded for it, only with `declareExternallyReferenced: false` */
  externalDocuments?: ExternalDocuments
  /** Only with the `validators` option */
  written?: DereferencedDocuments
  /** Only with `exportSchema` */
  exportedSchema?: unknown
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
  /** Whether it is only a `$ref`, to a schema that has a name of its own */
  isAlias: boolean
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
  assertIsSchema(schema, name)

  const _options = withDefaults(options)
  const isApi = !set?.isOneFile && isOpenAPI(schema)
  if (isApi) {
    // An API's objects seldom say whether they are closed, and `[k: string]: unknown` in each would hide every typo
    _options.additionalProperties = options.additionalProperties ?? false
    // Such an object fits a `Record<string, unknown>` only if it is a type, and not an interface
    _options.declarationStyle = options.declarationStyle ?? 'type'
    _options.unreachableDefinitions = true
    Object.assign(_options, {[ForApi]: true})
  }
  const leftOut = options.unreachableDefinitions === undefined && !isApi ? newLeftOut(name) : undefined
  Object.assign(_options, {[LeftOut]: leftOut})

  readVerbose()
  const start = Date.now()
  function time() {
    return `(${Date.now() - start}ms)`
  }

  // normalize options
  if (!_options.cwd.endsWith('/')) {
    _options.cwd += '/'
  }

  // (the resolver doesn't name what is at a URL after that either)
  if (!isUrl(set?.externalKey ?? '')) {
    nameAfterFile(schema, name, !compiledFiles.areKnown)
  }
  const {dereferencedPaths, dereferencedSchema, documentsById, exportedSchema, endless, externalDocuments, written} =
    await dereference(
      schema,
      {..._options, location: compiledFiles.location},
      set,
      _options.declareExternallyReferenced ? undefined : compiledFiles,
      _options.validators && (set === undefined || (isApi && set.externalKey === undefined)),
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

  let processed: Processed
  let normalized: ReturnType<typeof normalize>
  let parsed: AST
  let parsedDefinitions: AST[]
  try {
    normalized = normalize(dereferencedSchema, dereferencedPaths, name, _options)
    log('yellow', 'normalizer', time(), '✅ Result:', normalized)
    let countLeftOut = 0
    for (;;) {
      processed = new Map()
      parsed = parseRoot(normalized, name, _options, processed)
      // Definitions that aren't referenced anywhere in the schema still need to be
      // declared. An object root declares them while its interface is parsed; for
      // any other kind of root they are parsed here and handed to the generator.
      parsedDefinitions = parseUnreachableDefinitions(normalized, _options, processed)
      if (!leftOut || leftOut.definitions.size === countLeftOut) {
        break
      }
      countLeftOut = leftOut.definitions.size
    }
  } catch (e) {
    if (isStackOverflow(e) && endless.length) {
      // https://json-schema.org/draft/2020-12/json-schema-core#section-9.4.1
      const places = [...endless.slice(0, 5), ...(endless.length > 5 ? ['…'] : [])].join(', ')
      e.message = `${e.message.replace(/\.$/, '')}. The cause may be a schema that is in its own "anyOf" or "oneOf", which has no end: ${places}`
    }
    throw e instanceof MalformedKeywordError ? e.within({file: name}) : e
  }
  nameAnonymousRecursiveTypes([parsed, ...parsedDefinitions], processed, dereferencedPaths)
  return {
    ast: parsed,
    unreachableDefinitions: parsedDefinitions,
    reservedNames: definitionNames(normalized, _options),
    documentsById,
    isAlias: dereferencedSchema[GivenName] !== givenNameOf(set),
    exportedSchema,
    options: _options,
    externalDocuments,
    written,
    time,
  }
}

/** What the caller called the schema, if it is in memory */
function givenNameOf(set: SchemaSet | undefined): string | undefined {
  return set?.named?.typeNames.get(keyOfPath(set.file))
}

/** The phases that work on types alone */
async function nameTypes(
  {ast: parsed, unreachableDefinitions: parsedDefinitions, reservedNames, documentsById, isAlias, ...rest}: Parsed,
  set?: SchemaSet,
): Promise<Compiled> {
  const {externalDocuments, options, time} = rest
  const given = givenNameOf(set)
  if (given !== undefined && (isAlias || parsed.naming?.source !== 'customName')) {
    parsed.standaloneName = given
    parsed.naming = {...parsed.naming, source: 'given', fullName: undefined}
  }
  const unreachableDefinitions = assignNames(
    parsed,
    parsedDefinitions,
    reservedNames,
    set !== undefined && set.externalKey === undefined && !set.isOneFile,
    set !== undefined,
  )
  log('blue', 'parser', time(), '✅ Result:', parsed)

  const optimizerMemo = new Map<AST, AST | undefined>()
  const optimized = optimize(parsed, options, optimizerMemo)
  let optimizedUnreachableDefinitions = unreachableDefinitions.map(ast => optimize(ast, options, optimizerMemo))
  const leftOut = leftOutIn(options)
  if (leftOut) {
    const all = [optimized, optimizedUnreachableDefinitions, options] as const
    optimizedUnreachableDefinitions = leaveOutInvalid(...all, leftOut, set?.externalKey)
    if (set?.externalKey === undefined) {
      report(leftOut)
    }
  }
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

  return {...rest, reservedNames, ast: optimized, unreachableDefinitions: optimizedUnreachableDefinitions}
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
    ...[...set].map(([file, contents]) => [keyOfPath(file), contents] as const),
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
  // The file gets all of its definitions if this one was asked for all, unless one of them has a mistake
  const isStrict = options.unreachableDefinitions === true && !leftOutIn(options)
  const cacheKey = [key, forOptions, isStrict, ...(file.documentsById ?? [])].join('\0')
  const cached = declaredCache.get(cacheKey)
  if (cached && [...cached.texts].every(([key, text]) => textOf(key) === text)) {
    return cached.declared
  }
  const rootTargets = rootTargetPointers(document)
  const declared = new Map<string, Set<string>>()
  try {
    const compileAlone = (unreachableDefinitions: boolean | undefined) =>
      compileToAST(
        cloneDeepPlain(document) as JSONSchema4,
        stripExtension(key.replace(/\?.*$/, '')), // (as `justName` has it, for a `$ref` to the file)
        // (what this one's banner imports makes no difference to it)
        {...options, unreachableDefinitions, bannerComment: ''},
        {paths: [], areKnown: true},
        file,
      )
    const compiled = await (isStrict
      ? compileAlone(true).catch(() => compileAlone(undefined))
      : compileAlone(undefined))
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

export {defineConfig} from './defineConfig'
export type {Config, FileConfig, FunctionConfig, SchemasConfig} from './defineConfig'
export {vitePlugin} from './vite'
export type {VitePlugin} from './vite'
export {UserError, ValidationError} from './utils'
export type {FileInfo, Parser, RefOptions, Resolver} from './files'
