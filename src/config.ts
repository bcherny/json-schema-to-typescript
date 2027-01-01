import {existsSync, readFileSync, writeFileSync} from 'fs'
import * as nodeModule from 'module'
import {extname, isAbsolute, join, resolve, sep} from 'path'
import {fileURLToPath, pathToFileURL} from 'url'
import {CONFIG_NAMES, type Config} from './defineConfig'
import {DEFAULT_OPTIONS} from './index'
import {didYouMean} from './mistakes'
import {neededNode} from './node'
import {isPlainObject} from './objects'
import {validateOptions} from './optionValidator'
import {UserError} from './utils'

/*
 * `json2ts.config.ts`: what plain `json2ts` compiles.
 *
 * Running it runs the code in it. So it is only looked for in the working directory, where `npm run` would run code
 * too, and never in the directories above it, or next to a schema.
 */

const HELP = 'https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/cli.md#config-file'

const KEYS = new Set([...Object.keys(DEFAULT_OPTIONS), 'customName', 'imports', 'input', 'name', 'output', 'schemas'])

/** The config file of the working directory, if it has one */
export function findConfig(): string | undefined {
  const [name, other] = CONFIG_NAMES.filter(_ => existsSync(_))
  if (other) {
    throw new UserError(`There are two config files, ${name} and ${other}. Delete one of them.`)
  }
  return name
}

/** Ends the URL of the config, and of each file that it imports. A new one has Node load them all again */
const TAG = /\?json2ts=\d+$/

const PACKAGE = 'json-schema-to-typescript'

/** Whether a file isn't a package's. (Nor this one's, which can be linked to from another place) */
function isOfProject(file: string): boolean {
  return isAbsolute(file) && !/[\\/]node_modules[\\/]/.test(file) && !file.startsWith(__dirname + sep)
}

let hasHooks = false

export class ConfigFile {
  /** What was in the config and the files that it imports when they were loaded, by absolute path */
  private readonly texts = new Map<string, string | undefined>()
  private static loads = 0
  /** Counts up each time that it runs the config */
  version = 0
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
      delete require.cache[file] // (CommonJS modules are kept by path. So are all in Bun)
    }
    this.texts.clear()
    const file = resolve(this.name)
    const onFile = (file: string) => {
      if (!this.texts.has(file)) {
        this.texts.set(file, textOf(file))
      }
    }
    onFile(file)
    this.version = ++ConfigFile.loads
    const tag = `?json2ts=${this.version}`
    onLoad.clear()
    onLoad.set(tag, onFile)
    isLoaded = file => this.texts.has(file)
    addHooks()
    const others = new Set(Object.keys(require.cache))
    try {
      const {default: config} = (await import(pathToFileURL(file).href + tag)) as {default?: unknown}
      return validateConfig(config, this.name)
    } catch (error) {
      throw isForNewerNode(error) ? new UserError(`Unable to run ${this.name}: ${neededNode}`) : asUserError(error)
    } finally {
      // (without the hooks, in Bun)
      const added = Object.keys(require.cache).filter(_ => !others.has(_) && isOfProject(_))
      added.forEach(_ => onFile(_.replace(TAG, '')))
    }
  }
}

/** Whether the config has loaded a file, so far */
let isLoaded: (file: string) => boolean = () => false

/** By tag. Only the last load has one: what came before it is no longer used */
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
      const parent = context.parentURL ?? ''
      const [tag] = TAG.exec(parent) ?? []
      if (!tag) {
        const resolved = next(specifier, context)
        // What a CommonJS module requires. Its path is all that Node takes for that
        const [onFile] = onLoad.values()
        if (parent.startsWith('file:') && resolved.url.startsWith('file:') && isLoaded(fileURLToPath(parent))) {
          const file = fileURLToPath(resolved.url)
          if (isOfProject(file)) {
            onFile(file)
          }
        }
        return resolved
      }
      const resolved = resolveTypeScript(specifier, _ => next(_, context), parent, tag)
      const isTagged = resolved.url.startsWith('file:') && isOfProject(fileURLToPath(resolved.url))
      return isTagged ? {...resolved, url: resolved.url.replace(/[?#].*$/, '') + tag} : resolved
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
  if (specifier === PACKAGE) {
    // It may be installed globally, or not at all (`npx json-schema-to-typescript`)
    try {
      return next(specifier)
    } catch {
      return next(pathToFileURL(join(__dirname, 'index.js')).href)
    }
  }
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

/** Whether the config, or what it imports, needs the hooks or the support for TypeScript that an older Node doesn't have */
function isForNewerNode(error: unknown): boolean {
  const canHook = nodeModule.registerHooks !== undefined
  if (canHook || !(error instanceof Error)) {
    return false
  }
  const {code = '', message} = error as NodeJS.ErrnoException
  // (in some versions, the second is ERR_IMPORT_ASSERTION_TYPE_MISSING)
  const isOfOlder = /^Unknown file extension "\.[cm]?ts"/.test(message) || /^ERR_IMPORT_\w+_MISSING$/.test(code)
  // (no version runs TypeScript of a package, and the hooks leave packages alone)
  return isOfOlder && !/[\\/]node_modules[\\/]/.test(message)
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
      // (`format` does nothing, as in all other places that take options)
      if (!KEYS.has(key) && key !== 'format') {
        fail(`there is no option "${key}".${didYouMean(key, KEYS)}`)
      }
    }
    const {input, output, imports, name: typeName, schemas} = given
    const isFunction = typeof input === 'function'
    if (schemas !== undefined) {
      const other = ['input', 'imports', 'name'].find(_ => given[_] !== undefined)
      if (other) {
        fail(`"${other}" can't be combined with "schemas".`)
      }
      if (typeof schemas !== 'function' && !isPlainObject(schemas)) {
        fail('"schemas" has to be an object with a schema for each name, or a function that returns one.')
      }
    } else if (isPlainObject(input)) {
      fail(
        '"input" can\'t be an object. For a schema, use a function that returns it. For several by name, use "schemas".',
      )
    } else if (!isFunction && !(typeof input === 'string' && input)) {
      fail('"input" has to be the path of a schema, a directory, a glob or a URL, or a function that returns a schema.')
    }
    if (!(typeof output === 'string' && output)) {
      fail(
        `"output" has to be the path of a ${isFunction || schemas !== undefined ? 'file' : 'file or directory'} for the types.`,
      )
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

/** Writes a config file to start from. Returns what to tell the user */
export function createConfig(): string {
  const existing = findConfig()
  if (existing) {
    throw new UserError(`There is a ${existing} already.`)
  }
  const input = ['schemas', 'schema', 'src/schemas', 'src/schema'].find(_ => existsSync(_)) ?? 'schemas'
  const types = input.replace(/schemas?$/, 'types')
  // (there may be types in there that somebody wrote)
  const output = existsSync(types) ? `${types}/generated` : types
  // `npx json2ts` runs somebody else's package if this one isn't installed
  const command = `npx ${isInstalled() ? 'json2ts' : PACKAGE}`
  const name = CONFIG_NAMES[0]
  writeFileSync(
    name,
    `import {defineConfig} from '${PACKAGE}'

// Generate the types: ${command}
// Keep them up to date: ${command} --watch
// Check them in CI: ${command} --check
export default defineConfig({
  input: '${input}', // a schema, a directory, a glob, or a function that returns a schema
  output: '${output}', // a directory, or a .ts file
  additionalProperties: false, // leave out [k: string]: unknown, so that a typo in a property's name is an error
  // More options: https://github.com/bcherny/json-schema-to-typescript/blob/master/docs/options.md
})
`,
    {flag: 'wx'},
  )
  const next = existsSync(input) ? 'To generate your types, run' : 'Set its input to where your schemas are, and run'
  return `Wrote ${name}. ${next} ${command}`
}

/** Whether the project can import this package */
function isInstalled(): boolean {
  try {
    nodeModule.createRequire(resolve(CONFIG_NAMES[0])).resolve(PACKAGE)
    return true
  } catch {
    return false
  }
}

function textOf(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf-8')
  } catch {
    return undefined
  }
}
