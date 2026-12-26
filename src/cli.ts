#!/usr/bin/env node

import minimist from 'minimist'
import {readFileSync, writeFileSync, existsSync, lstatSync, readdirSync, realpathSync, mkdirSync} from 'fs'
import {isPlainObject, omit} from 'lodash'
import {glob, isDynamicPattern} from 'tinyglobby'
import {basename, join, resolve, dirname, relative, posix} from 'path'
import {resolveConfig} from 'prettier'
import {JSONParserError, JSONParserErrorGroup} from '@apidevtools/json-schema-ref-parser'
import {compile, compileFiles, DEFAULT_OPTIONS, Options, ValidationError} from './index'
import {pathTransform, error, hasSchemaExtension, parseFileAsJSONSchema, stripExtension, UserError} from './utils'

// cwd and style are deliberately left out of the CLI defaults: processFile()
// computes a per-file cwd and loads the closest Prettier config. Explicit CLI
// flags are applied afterwards, so they still take precedence.
const defaultOptions = omit(DEFAULT_OPTIONS, ['cwd', 'style'])

// A mistake in how the CLI was called. main() prints its message alone: the stack says nothing the user can act on.
class UsageError extends UserError {}

// What is wrong with the `$ref`s of one of several schemas, a line for each
class RefErrors extends Error {
  constructor(readonly lines: string[]) {
    super(lines.join('\n'))
  }
}

// Every flag there is, and which of them take dotted keys of their own (`--style.semi`)
const FLAGS = new Set([...Object.keys(DEFAULT_OPTIONS), 'help', 'imports', 'input', 'output'])
const DOTTED_FLAGS = new Set(['$refOptions', 'formatTypes', 'style'])
const unknownFlags = new Set<string>()

main(
  minimist(joinNegativeNumberValues(process.argv.slice(2)), {
    alias: {
      help: ['h'],
      input: ['i'],
      output: ['o'],
    },
    boolean: [
      'additionalProperties',
      'declareExternallyReferenced',
      'enableConstEnums',
      'format',
      'ignoreMinAndMaxItems',
      'imports',
      'inferStringEnumKeysFromValues',
      'readonly',
      'readonlyKeyword',
      'removeOptionalIfDefaultExists',
      'strictIndexSignatures',
      'undefinedOptionalProperties',
      'unknownAny',
      'unreachableDefinitions',
    ],
    default: defaultOptions,
    // Paths stay strings: minimist would otherwise turn `-o 123` (or a positional `123`) into a number
    string: ['_', 'bannerComment', 'cwd', 'declarationStyle', 'input', 'output'],
    // minimist calls this with each argument that is none of the flags named above, and leaves it out on `false`
    unknown(arg) {
      if (!isUnknownFlag(arg)) {
        return true
      }
      unknownFlags.add(arg.split('=')[0]) // not the value, which may be a secret
      return false
    },
  }),
)

function isUnknownFlag(arg: string): boolean {
  if (!arg.startsWith('-') || arg === '-') {
    return false // a path
  }
  // `--no-style.semi` is `style`; `--no-format=true` is nothing, as minimist negates no flag that has a value.
  // The short flags are all named above, so any other `-x` is unknown.
  const [, name, key] = /^--(?:no-(?![^]*=))?([^.=]*)(\.)?/.exec(arg) ?? []
  return !(key ? DOTTED_FLAGS : FLAGS).has(name)
}

// minimist reads any token that starts with `-` as the next flag, so `--maxItems -1` (the spelling
// --help suggests) parsed as `maxItems: true` followed by a short flag `-1` that took the *next*
// argument as its value: the input path went missing and the limit was silently 1. A negative
// number after a long flag is that flag's value, so spell it as `--flag=-N`, which minimist reads
// correctly. No option here has a digit for a short flag, and `--` still ends the flags.
function joinNegativeNumberValues(args: string[]): string[] {
  const joined: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      joined.push(...args.slice(i))
      break
    }
    const next = args[i + 1]
    if (/^--[^=]+$/.test(arg) && next !== undefined && /^-\d+(\.\d+)?$/.test(next)) {
      joined.push(`${arg}=${next}`)
      i++
    } else {
      joined.push(arg)
    }
  }
  return joined
}

async function main(argv: minimist.ParsedArgs) {
  if (argv.help) {
    printHelp()
    process.exit(0)
  }

  parseBooleans(argv.style)
  parseBooleans(argv.$refOptions)

  const argIn: string = argv._[0] || argv.input
  const argOut: string | undefined = argv._[1] || argv.output // the output can be omitted so this can be undefined

  try {
    // Checked first: an unknown flag takes the argument after it as its value, which may be the input path
    if (unknownFlags.size) {
      throw new UsageError(
        `Unknown option: ${[...unknownFlags].join(', ')}. Run json2ts --help for the list of options.`,
      )
    }
    for (const flag of ['input', 'output'] as const) {
      const values: unknown[] = ([] as unknown[]).concat(argv[flag]) // the same flag twice parses as an array
      // A path flag with nothing after it (`json2ts schema.json -o`, `--output=`) parses as ''
      if (values.includes('')) {
        throw new UsageError(
          `--${flag} (-${flag[0]}) needs a path after it, e.g. -${flag[0]} ${flag === 'input' ? 'schema.json' : 'schema.d.ts'}`,
        )
      }
      if (values.length > 1) {
        throw new UsageError(
          `--${flag} (-${flag[0]}) was given more than once (${values.join(', ')}); it takes one path (a directory${flag === 'input' ? ' or quoted glob' : ''} for several schemas)`,
        )
      }
    }
    const ISGLOB = argIn && isDynamicPattern(argIn)
    const ISDIR = !!argIn && isDir(argIn)

    // Defend against unquoted glob expansion (or other shell mistakes) silently supplying extra
    // positional arguments. A positional that competes with an explicitly-passed --input/--output
    // flag for the same slot, or overflows past the two positional slots (input, output) this CLI
    // supports, risks a source file being misread as an output path and overwritten.
    // `in.json -o out.d.ts` (positional input, flagged output) stays valid.
    if (
      argv._.length > 2 ||
      (argv.input !== undefined && argv._.length > 0) ||
      (argv.output !== undefined && argv._.length > 1)
    ) {
      throw new UsageError(
        `Unexpected extra argument(s): ${argv._.join(', ')}. json-schema-to-typescript accepts at most one input path and one output path. If you passed a glob to --input, quote it (e.g. -i "schemas/**/*.json") so your shell doesn't expand it first.`,
      )
    }
    if ((ISGLOB || ISDIR) && argOut && argOut.includes('.d.ts')) {
      throw new UsageError(
        `You have specified a single file ${argOut} output for a multi file input ${argIn}. This feature is not yet supported, refer to issue #272 (https://github.com/bcherny/json-schema-to-typescript/issues/272)`,
      )
    }

    if (argv.imports) {
      if (!ISGLOB && !ISDIR) {
        throw new UsageError(
          '--imports compiles a directory or glob of schemas together, importing shared types between the output files; a single input file has no other file to import from.',
        )
      }
      if (!argOut) {
        throw new UsageError(
          '--imports needs an output directory (--output): import paths are computed between the output files.',
        )
      }
      if (argv.cwd !== undefined) {
        throw new UsageError(
          "--cwd cannot be combined with --imports: each file's $refs are resolved against that file's own location.",
        )
      }
    }
    // Process input as either glob, directory, or single file
    if (ISGLOB) {
      await processGlob(argIn, argOut, argv as Partial<Options>)
    } else if (ISDIR) {
      await processDir(argIn, argOut, argv as Partial<Options>)
    } else {
      outputResult(await processFile(argIn, argOut, argv as Partial<Options>), argOut)
    }
  } catch (e) {
    // The user's mistake, not the program's: print what to fix, without the stack.
    // - UsageError: how the CLI was called
    // - ValidationError: compile() already printed one line per rule the schema breaks
    // - json-schema-ref-parser's errors: a $ref it could not resolve (a missing or
    //   unparsable file, a pointer to nothing), one line each
    if (e instanceof UserError) {
      error(e.message)
    } else if (e instanceof RefErrors) {
      e.lines.forEach(line => error(line))
    } else if (isRefError(e)) {
      refErrorLines(e).forEach(line => error(line))
    } else if (!(e instanceof ValidationError)) {
      error(e)
    }
    process.exit(1)
  }
}

/**
 * `--style.X=false` and `--style.X false` reach us as the string 'false' (#199), which is truthy.
 * Dotted flags are not registered as minimist booleans, because a registered boolean defaults
 * to false and would override the project's Prettier config.
 */
function parseBooleans(options: Record<string, unknown>): void {
  for (const key in options) {
    const value = options[key]
    if (value === 'true' || value === 'false') {
      options[key] = value === 'true'
    } else if (isPlainObject(value)) {
      parseBooleans(value as Record<string, unknown>)
    }
  }
}

/**
 * The message of each `$ref` error, naming the file it was found in when the message
 * itself does not (a missing pointer says which pointer, not which file it is in). For
 * the schema being compiled itself, `source` is its directory (a trailing slash), which
 * says nothing: the user knows which schema they passed, or, if they passed several,
 * it is `file`.
 */
function refErrorLines(e: JSONParserError | JSONParserErrorGroup, file?: string): string[] {
  const errors = e instanceof JSONParserErrorGroup ? e.errors : [e]
  return errors.map(_ => {
    const source = _.source && !_.source.endsWith('/') ? _.source : file
    return source && !_.message.includes(source) ? `${_.message} (in ${source})` : _.message
  })
}

function isRefError(e: unknown): e is JSONParserError | JSONParserErrorGroup {
  return e instanceof JSONParserError || e instanceof JSONParserErrorGroup
}

// check if path is an existing directory
function isDir(path: string): boolean {
  return existsSync(path) && lstatSync(path).isDirectory()
}

async function processGlob(argIn: string, argOut: string | undefined, argv: Partial<Options>) {
  const files = await glob(argIn, {expandDirectories: false}) // execute glob pattern match

  if (files.length === 0) {
    throw new UsageError(
      `You passed a glob pattern "${argIn}", but there are no files that match that pattern in ${process.cwd()}`,
    )
  }

  const base = globBase(argIn)
  await processFiles(
    files.map(file => [
      file,
      argOut && join(argOut, relative(base, dirname(file)), `${stripExtension(basename(file))}.d.ts`),
    ]),
    argv,
  )
}

/**
 * The directory that a glob starts from: its leading path segments with nothing to expand in
 * them (`schemas` for `schemas/**\/*.json`). What it matches keeps its folders below there.
 */
function globBase(pattern: string): string {
  // Normalized as tinyglobby does it, or `a/*/../../b/*.json` would match files that are not below its own start
  const segments = posix.normalize(pattern).split('/').slice(0, -1)
  const firstDynamic = segments.findIndex(_ => /[*?[{(]|^!/.test(_.replace(/\\./g, '')))
  const base = (firstDynamic === -1 ? segments : segments.slice(0, firstDynamic)).join('/')
  return base.replace(/\\(.?)/g, '$1') || (pattern.startsWith('/') ? '/' : '.')
}

async function processDir(argIn: string, argOut: string | undefined, argv: Partial<Options>) {
  await processFiles(
    getPaths(argIn).map(file => [
      file,
      argOut && `${pathTransform(argOut, argIn, file)}/${stripExtension(basename(file))}.d.ts`,
    ]),
    argv,
  )
}

/**
 * Compiles each file to its output path (or stdout) -- one file at a time, or, with
 * `--imports`, as one set of modules that import shared types from each other.
 */
async function processFiles(files: [string, string | undefined][], argv: Partial<Options> & {imports?: boolean}) {
  files = withoutLinkedDuplicates(files.filter(([file]) => isSchemaFile(file)))
  let results: (readonly [string, string | undefined])[]
  if (argv.imports) {
    // Modules need one path each, even when two would come out the same
    files.forEach(([file, out], i) => {
      const other = files.slice(0, i).find(([, otherOut]) => otherOut === out)
      if (other) {
        throw sameOutputError(other[0], file, out!)
      }
    })
    // main() has checked there is an output directory
    const compiled = await compileFiles(
      files.map(([file, out]) => ({filename: file, outputPath: out!})),
      {...argv, style: await styleFor(files[0]?.[1] ?? '.', argv)},
    )
    results = files.map(([, out], i) => [compiled[i], out] as const)
  } else {
    // we can do this concurrently for perf
    results = await Promise.all(
      files.map(
        async ([file, out]) =>
          [
            await processFile(file, out, argv).catch(e => {
              throw isRefError(e) ? new RefErrors(refErrorLines(e, file)) : e
            }),
            out,
          ] as const,
      ),
    )
  }
  // Two schemas with one output path are an error if they differ: only the types of the one
  // written last would be left. Copies of one schema lose nothing.
  const written = new Map<string, number>()
  results.forEach(([result, out], i) => {
    if (!out) {
      return
    }
    const other = written.get(out)
    if (other === undefined) {
      written.set(out, i)
    } else if (results[other][0] !== result) {
      throw sameOutputError(files[other][0], files[i][0], out)
    }
  })
  // careful to do this serially
  results.forEach(([result, outputPath]) => outputResult(result, outputPath))
}

/** One schema matched twice, through a symlink next to it, is compiled once. */
function withoutLinkedDuplicates(files: [string, string | undefined][]): [string, string | undefined][] {
  const seen = new Set<string>()
  return files.filter(([file, outputPath]) => {
    if (!outputPath) {
      return true
    }
    const key = JSON.stringify([outputPath, realpathSync(file)])
    return !seen.has(key) && seen.add(key)
  })
}

function sameOutputError(file: string, otherFile: string, outputPath: string): UsageError {
  return new UsageError(`"${file}" and "${otherFile}" would both be written to "${outputPath}". Rename one of them.`)
}

/**
 * A directory of schemas may also have lists in it, for the schemas to refer to (`enum: {$ref:
 * "colors.json"}`). There is no type to declare for one, so it is passed over, and said to be.
 */
function isSchemaFile(file: string): boolean {
  const schema: unknown = parseFileAsJSONSchema(file, readFileSync(resolve(process.cwd(), file), 'utf-8'))
  if (!Array.isArray(schema)) {
    return true
  }
  console.error(`warning: skipped "${file}", which is a list and not a JSON Schema`)
  return false
}

function outputResult(result: string, outputPath: string | undefined): void {
  if (!outputPath) {
    process.stdout.write(result)
  } else {
    if (!isDir(dirname(outputPath))) {
      mkdirSync(dirname(outputPath), {recursive: true})
    }
    writeFileSync(outputPath, result)
  }
}

async function processFile(argIn: string, outputPath: string | undefined, argv: Partial<Options>): Promise<string> {
  const {filename, contents} = await readInput(argIn)
  const schema = parseFileAsJSONSchema(filename, contents)
  // When writing to stdout, the Prettier config is the one for the .d.ts next to
  // the input (stdin: <cwd>/stdin.d.ts).
  const configPath = outputPath || `${filename ? stripExtension(filename) : 'stdin'}.d.ts`
  // Resolve $refs relative to the directory of the file being compiled, not
  // process.cwd(), unless the user explicitly passed --cwd (see #324).
  const cwd = filename ? dirname(resolve(process.cwd(), filename)) : undefined
  // filename is null when input comes from stdin (no file to derive a name from), so fall
  // back to the same placeholder name used elsewhere for schemas without a derivable name.
  // An extension that a schema's name may as well end in (`person.shape`) isn't part of the name here
  const name = filename && !hasSchemaExtension(filename) ? stripExtension(filename) : filename
  return compile(schema, name ?? 'NoName', {
    ...(cwd ? {cwd} : {}),
    ...argv,
    style: await styleFor(configPath, argv),
  })
}

/**
 * The Prettier config that applies to the file being written (so `overrides` keyed to *.ts /
 * *.d.ts apply and ones keyed to *.json do not), under any explicit --style flags. The output is
 * always TypeScript, so a configured `parser` is not taken over.
 */
async function styleFor(outputPath: string, argv: Partial<Options>): Promise<Options['style']> {
  const prettierConfig = omit((await resolveConfig(resolve(process.cwd(), outputPath))) || {}, 'parser')
  return {...prettierConfig, ...argv.style}
}

function getPaths(path: string, paths: string[] = []) {
  if (isDir(path)) {
    readdirSync(resolve(path)).forEach(item => getPaths(join(path, item), paths))
  } else {
    paths.push(path)
  }

  return paths
}

async function readInput(argIn?: string): Promise<{filename: string | null; contents: string}> {
  if (!argIn) {
    return {
      filename: null,
      contents: await readStream(process.stdin),
    }
  }
  return {
    filename: argIn,
    contents: readFileSync(resolve(process.cwd(), argIn), 'utf-8'),
  }
}

async function readStream(stream: NodeJS.ReadStream): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function printHelp() {
  const pkg = require('../../package.json')

  process.stdout.write(
    `
${pkg.name} ${pkg.version}
Usage: json2ts [--input, -i] [IN_FILE] [--output, -o] [OUT_FILE] [OPTIONS]

With no IN_FILE, read standard input.
With no OUT_FILE, write to standard output.
When IN_FILE is a directory or a quoted glob, every matching schema is compiled:
with --output DIR, one .d.ts file per schema is written under DIR, in the same
folders as the schemas (below the part of the glob before its first wildcard);
without --output, every result is written to standard output, one after another.

You can use any of the following options by adding them at the end.
Boolean values can be set to false using the 'no-' prefix.

  --additionalProperties
      Default value for additionalProperties, when it is not explicitly set
  --cwd=XXX
      Root directory for resolving $ref
  --declarationStyle=interface|type
      Declare object types as interfaces (default) or as type aliases
  --declareExternallyReferenced
      Declare types that come from other files, through a '$ref'?
  --enableConstEnums
      Prepend enums with 'const'?
  --inferStringEnumKeysFromValues
      Create enums from JSON enums instead of union types
  --format
      Format the output with Prettier? --no-format is two to three times
      faster and lighter on large schemas, and still readable.
  --formatTypes.FORMAT=TYPE
      Emit TYPE for strings with the given format (eg.
      --formatTypes.date-time=Date). Repeat for each format.
  --imports
      When IN_FILE is a directory or glob: import types that live in another of the
      compiled files from that file's module, instead of declaring a copy in each.
      (Experimental; off by default.)
  --maxItems=N
      Maximum number of unioned tuples to emit when representing bounded-size
      array types, before falling back to emitting unbounded arrays. Increase
      this to improve precision of emitted types, decrease it to improve
      performance, or set it to -1 to ignore maxItems.
  --readonly
      Mark every property and index signature readonly, and every array type readonly T[]
  --readonlyKeyword
      Mark properties annotated readOnly: true as readonly, and emit readOnly
      arrays and tuples as readonly T[]
  --removeOptionalIfDefaultExists
      Remove the optional modifier when a property has a default value
  --style.XXX=YYY
      Prettier configuration
  --$refOptions.XXX=YYY
      Options for the $ref resolver (json-schema-ref-parser), eg.
      '--$refOptions.dereference.externalReferenceResolution=root'. Quote it for your shell.
  --undefinedOptionalProperties
      Append '| undefined' to the type of optional properties, for consumers
      that compile with TypeScript's exactOptionalPropertyTypes
  --unknownAny
      Output unknown type instead of any type
  --unreachableDefinitions
      Generates code for definitions that aren't referenced by the schema
`,
  )
}
