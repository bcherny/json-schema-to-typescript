import {existsSync, readFileSync, writeFileSync} from 'fs'
import * as nodeModule from 'module'
import {extname, resolve} from 'path'
import {fileURLToPath, pathToFileURL} from 'url'
import type {Config} from './defineConfig'
import {DEFAULT_OPTIONS} from './index'
import {didYouMean} from './mistakes'
import {isPlainObject} from './objects'
import {validateOptions} from './optionValidator'
import {UserError} from './utils'

/*
 * `json2ts.config.ts`: what plain `json2ts` compiles.
 *
 * Running it runs the code in it. So it is only looked for in the working directory, where `npm run` would run code
 * too, and never in the directories above it, or next to a schema.
 */

const NAMES = ['ts', 'mts', 'js', 'mjs'].map(_ => `json2ts.config.${_}`)

const HELP = 'https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#config-file'

const KEYS = new Set([...Object.keys(DEFAULT_OPTIONS), 'customName', 'imports', 'input', 'name', 'output'])

/** The config file of the working directory, if it has one */
export function findConfig(): string | undefined {
  const [name, other] = NAMES.filter(_ => existsSync(_))
  if (other) {
    throw new UserError(`There are two config files, ${name} and ${other}. Delete one of them.`)
  }
  return name
}

/** Ends the URL of the config, and of each file that it imports. A new one has Node load them all again */
const TAG = /\?json2ts=\d+$/

let hasHooks = false

export class ConfigFile {
  /** What was in the config and the files that it imports when they were loaded, by absolute path */
  private readonly texts = new Map<string, string | undefined>()
  private static loads = 0
  private loaded: Promise<Config[]> | undefined

  constructor(readonly name: string) {}

  /** The config, and the files that it imports, except for packages */
  get files(): string[] {
    return [resolve(this.name), ...this.texts.keys()]
  }

  /** What the config exports. Only runs it again if one of its files has changed */
  load(): Promise<Config[]> {
    if (!this.loaded || !this.isCurrent()) {
      this.loaded = this.loadAgain()
    }
    return this.loaded
  }

  /** Whether its files are as they were when they were loaded */
  isCurrent(): boolean {
    return [...this.texts].every(([file, text]) => textOf(file) === text)
  }

  private async loadAgain(): Promise<Config[]> {
    for (const file of this.texts.keys()) {
      delete require.cache[file] // (CommonJS modules are kept by path)
    }
    this.texts.clear()
    const file = resolve(this.name)
    this.texts.set(file, textOf(file))
    const tag = `?json2ts=${++ConfigFile.loads}`
    onLoad.set(tag, file => this.texts.set(file, textOf(file)))
    addHooks()
    try {
      const {default: config} = (await import(pathToFileURL(file).href + tag)) as {default?: unknown}
      return validateConfig(config, this.name)
    } catch (error) {
      throw asUserError(error)
    }
  }
}

/** By tag */
const onLoad = new Map<string, (file: string) => void>()

/**
 * Node runs TypeScript by itself, but not as projects write it. For the config, and what it imports from the project:
 * - `.ts` files are ES modules, whatever `type` the package.json has. Node would warn, or fail
 * - `.json` files need no `with {type: 'json'}`
 * - `./schemas` and `./schemas.js` can be `./schemas.ts`, as they can for TypeScript and Bun
 */
function addHooks(): void {
  // (Bun, which needs none of it, has no such function)
  if (hasHooks || !nodeModule.registerHooks) {
    return
  }
  hasHooks = true
  nodeModule.registerHooks({
    resolve(specifier, context, next) {
      const [tag] = TAG.exec(context.parentURL ?? '') ?? []
      if (!tag) {
        return next(specifier, context)
      }
      const resolved = resolveTypeScript(specifier, _ => next(_, context), context.parentURL!, tag)
      const isOfProject = resolved.url.startsWith('file:') && !resolved.url.includes('/node_modules/')
      return isOfProject ? {...resolved, url: resolved.url.replace(/[?#].*$/, '') + tag} : resolved
    },
    load(url, context, next) {
      const [tag] = TAG.exec(url) ?? []
      if (!tag) {
        return next(url, context)
      }
      onLoad.get(tag)?.(fileURLToPath(url))
      const extension = extname(fileURLToPath(url))
      if (extension === '.json') {
        return next(url, {...context, importAttributes: {type: 'json'}})
      }
      return next(url, extension === '.ts' ? {...context, format: 'module-typescript'} : context)
    },
  })
}

function resolveTypeScript<T>(specifier: string, next: (specifier: string) => T, parent: string, tag: string): T {
  const isPath = /^\.\.?\//.test(specifier)
  const others = isPath ? [specifier.replace(/\.([cm]?)js$/, '.$1ts'), `${specifier}.ts`, `${specifier}/index.ts`] : []
  let first: unknown
  for (const path of [specifier, ...others]) {
    try {
      return next(path)
    } catch (error) {
      first ??= error // (what was written, rather than what we tried)
    }
  }
  if (isPath) {
    // For `--watch` to see it once it is there
    for (const path of [specifier, ...others]) {
      onLoad.get(tag)?.(fileURLToPath(new URL(path, parent.replace(TAG, ''))))
    }
  }
  throw first
}

/** The tags say nothing to users */
export function withoutTags(error: unknown): unknown {
  if (error instanceof Error && error.stack && !(error instanceof UserError)) {
    error.stack = error.stack.replace(/\?json2ts=\d+/g, '')
  }
  return error
}

/** What Node says about a file that isn't there, or isn't code. The stack is Node's own then: it is of no use */
function asUserError(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof UserError) {
    return error
  }
  const isOfUsers = /\n    at .*\?json2ts=/.test(error.stack ?? '') // (such as a JSON.parse that failed)
  const isOfNode = error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND'
  withoutTags(error)
  return isOfNode && !isOfUsers ? new UserError((error.stack ?? error.message).replace(/\n    at [^]*/, '')) : error
}

function validateConfig(config: unknown, name: string): Config[] {
  const entries: unknown[] = Array.isArray(config) ? config : [config]
  if (config === undefined || !entries.length) {
    throw new UserError(
      `${name} has ${config === undefined ? 'no default export' : 'nothing to compile'}. See ${HELP} for an example.`,
    )
  }
  return entries.map(value => {
    if (!isPlainObject(value)) {
      throw new UserError(`${name}: expected an object with an input and an output, or a list of those. See ${HELP}`)
    }
    const entry = value as Record<string, unknown>
    // (which one, if there are several)
    const place = entries.length > 1 && typeof entry.output === 'string' ? ` (in the entry for "${entry.output}")` : ''
    const fail = (message: string): never => {
      throw new UserError(`${name}: ${message}${place}`)
    }
    // One that is undefined counts as not given
    const given = Object.fromEntries(Object.entries(entry).filter(([, _]) => _ !== undefined))
    for (const key in given) {
      if (!KEYS.has(key)) {
        fail(`there is no option "${key}".${didYouMean(key, KEYS)}`)
      }
    }
    const {input, output, imports, name: typeName} = given
    const isFunction = typeof input === 'function'
    if (!isFunction && !(typeof input === 'string' && input)) {
      fail('"input" has to be the path of a schema, a directory or a glob, or a function that returns a schema.')
    }
    if (!(typeof output === 'string' && output)) {
      fail(`"output" has to be the path of a ${isFunction ? 'file' : 'file or directory'} for the types.`)
    }
    if (isFunction && imports !== undefined) {
      fail('"imports" is for a directory or a glob: the schema of a function has no other file to import from.')
    }
    if (typeName !== undefined && !(isFunction && typeof typeName === 'string')) {
      fail(isFunction ? '"name" has to be a string.' : '"name" is for a function. Give the schema a "title" instead.')
    }
    try {
      validateOptions(given)
    } catch (error) {
      fail((error as Error).message)
    }
    return given as unknown as Config
  })
}

/** Writes a config file to start from. Returns its name, and what it compiles */
export function createConfig(): {name: string; input: string} {
  const existing = findConfig()
  if (existing) {
    throw new UserError(`There is a ${existing} already.`)
  }
  const input = ['schemas', 'schema', 'src/schemas', 'src/schema'].find(_ => existsSync(_)) ?? 'schemas'
  const output = input.replace(/schemas?$/, 'types')
  const name = NAMES[0]
  writeFileSync(
    name,
    `import {defineConfig} from 'json-schema-to-typescript'

// Generate the types: npx json2ts. Keep them up to date: npx json2ts --watch. Check them in CI: npx json2ts --check.
export default defineConfig({
  input: '${input}', // a schema, a directory, a glob, or a function that returns a schema
  output: '${output}', // a directory, or a .ts file
  // More options: https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/options.md
})
`,
    {flag: 'wx'},
  )
  return {name, input}
}

function textOf(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf-8')
  } catch {
    return undefined
  }
}
