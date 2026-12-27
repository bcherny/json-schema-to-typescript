import {createHash} from 'crypto'
import {readFileSync, statSync} from 'fs'
import {basename, dirname, isAbsolute, relative, resolve, sep} from 'path'
import {glob} from 'tinyglobby'
import {fileURLToPath} from 'url'
import {compile, DEFAULT_OPTIONS, Options} from './index'
import {FileInfo, messageOf} from './files'
import {validateOptions} from './optionValidator'
import {locationOf, splitRef} from './pointer'
import {hasOwn, isPlainObject, parseFileAsJSONSchema, parseYAML, stripExtension, toSafeString, UserError} from './utils'

/*
 * Types for `import type {Config} from './config.jsonschema'`, with no generated files. TypeScript 7.1 and later runs
 * this program, sends it each schema that is imported, and type-checks what it answers in place of the schema:
 * https://www.typescriptlang.org/docs/handbook/content-mappers/implementation.html
 *
 * A schema can come from anywhere, and is read as soon as an editor opens a project. So it gets to download nothing,
 * unless the project's own options say so.
 */

/** From TypeScript's `SpanMapKind`: the two texts are names of the same thing */
const ALIAS = 2

const projects = new Map<string, {folder: string; options: Partial<Options>}>()

type Params = Record<string, any>

const METHODS: Record<string, (params: Params) => unknown> = {
  initialize: () => ({positionEncoding: 'utf-16', diagnosticSource: 'json2ts'}),
  async openProject({configFileName, projectHandle, options = {}}) {
    const problem = problemWith(options)
    const folder = configFileName ? dirname(configFileName) : process.cwd()
    projects.set(projectHandle, {folder, options: withSafeRefs(problem ? {} : options)})
    return {...(await readSchemas(folder)), optionDiagnostics: problem && [{...problem, code: 1}]}
  },
  closeProject({projectHandle}) {
    projects.delete(projectHandle)
    return null
  },
  async transform({content, fileName, projectHandle}) {
    const {folder, options} = projects.get(projectHandle)!
    try {
      const schema = parseFileAsJSONSchema(fileName, content)
      const path = relative(folder, fileName)
      if (/^\.\.|(^|[\\/])node_modules[\\/]/.test(path) || isAbsolute(path)) {
        const [file] = filesOf(schema, fileName)
        if (file) {
          throw new UserError(
            `This schema refers to "${basename(file)}", and TypeScript would miss changes to that, as this is not in the ` +
              `folder of tsconfig.json. Instead, import a .jsonschema file in that folder, with a $ref to this one.`,
          )
        }
      }
      const code = await compile(schema, stripExtension(fileName), {
        bannerComment: '',
        unreachableDefinitions: true, // since they can be imported
        ...options,
        cwd: dirname(fileName),
      })
      // (this isn't a .d.ts file, so `erasableSyntaxOnly` allows no other enums)
      const text = code.replace(/^export (?=(const )?enum )/gm, 'export declare ')
      return {text, extension: '.ts', mappings: mapNames(text, content)}
    } catch (e) {
      const messageText = messageOf(e)
      return {
        text: 'export {}',
        extension: '.ts',
        diagnostics: [{messageText, ...locate(messageText, content), code: 2}],
      }
    }
  },
}

function problemWith(options: unknown): {path: string[]; messageText: string} | undefined {
  if (!isPlainObject(options)) {
    return {path: [], messageText: 'Expected options to be an object.'}
  }
  for (const key in options as object) {
    // (tsconfig.json can't hold a function, and each schema has its own `cwd`)
    if (!(key in DEFAULT_OPTIONS) || key === 'cwd') {
      return {path: [key], messageText: `There is no option "${key}" here.`}
    }
  }
  const {$refOptions} = options as Partial<Options>
  if ($refOptions?.dereference?.externalReferenceResolution) {
    return {path: ['$refOptions'], messageText: 'dereference.externalReferenceResolution has no effect here.'}
  }
  try {
    validateOptions(options as Partial<Options>)
  } catch (e) {
    return {path: [], messageText: messageOf(e)}
  }
}

function withSafeRefs(options: Partial<Options>): Partial<Options> {
  const {http = false, file, ...others} = options.$refOptions?.resolve ?? {}
  const safeFile = file !== false && {canRead: ({url}: FileInfo) => pathOf(locationOf(url)) !== undefined}
  return {...options, $refOptions: {...options.$refOptions, resolve: {...others, http, file: safeFile}}}
}

/**
 * The path of a file, if that is safe to open. Not on another computer: Windows would log in there with the user's
 * password hash. Nor a device or a pipe, which may never end.
 */
function pathOf(location: string): string | undefined {
  try {
    const {host, pathname, protocol} = new URL(location)
    if (protocol === 'file:' && !host && !pathname.startsWith('//')) {
      const path = fileURLToPath(location)
      return (statSync(path, {throwIfNoEntry: false})?.isFile() ?? true) ? path : undefined
    }
  } catch {}
}

/**
 * The schemas of a project, and the files that their `$ref`s lead to. TypeScript only asks for a schema again if its
 * own text has changed, or else one of these files.
 */
async function readSchemas(folder: string): Promise<{configIdentity: string; watchedFiles: string[]}> {
  const schemas = await glob('**/*.jsonschema', {absolute: true, cwd: folder, dot: true, ignore: '**/node_modules/**'})
  const files = new Set(schemas.sort().map(_ => resolve(_)))
  const hash = createHash('sha256')
  // (a set also goes over what is added to it meanwhile)
  for (const file of files) {
    let text = ''
    try {
      text = readFileSync(file, 'utf8')
      filesOf(parse(text), file).forEach(_ => files.add(_))
    } catch {} // (it may be made or fixed later)
    hash.update(JSON.stringify([relative(folder, file), text]))
  }
  return {configIdentity: hash.digest('hex'), watchedFiles: [...files]}
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return parseYAML(text)
  }
}

/** The other files that the `$ref`s of a schema lead to */
function filesOf(schema: unknown, file: string): string[] {
  const own = locationOf(file.split(sep).join('/'))
  const files = new Set<string>()
  const seen = new Set<unknown>() // (YAML can have cycles)
  const visit = (node: unknown, base: string): void => {
    if (typeof node !== 'object' || node === null || seen.has(node)) {
      return
    }
    seen.add(node)
    const {$id, $ref} = node as {$id?: unknown; $ref?: unknown}
    base = typeof $id === 'string' ? locationOf($id, base) : base
    if (typeof $ref === 'string') {
      // (an `$id` often isn't where the file is)
      for (const from of [own, base]) {
        const path = pathOf(locationOf(splitRef($ref)[0], from))
        if (path !== undefined && path !== file) {
          files.add(path)
        }
      }
    }
    Object.values(node).forEach(_ => visit(_, base))
  }
  visit(schema, own)
  return [...files]
}

/** Where in the schema a mistake is: at the last thing that the message quotes from it */
function locate(message: string, content: string): {start: number; length: number} {
  const position = /at position (\d+)/.exec(message)
  if (position) {
    return {start: Math.min(Number(position[1]), content.length), length: 0}
  }
  for (const [, quoted] of [...message.matchAll(/"([^"]+)"/g)].reverse()) {
    // (a `$ref`'s file is quoted with its whole path)
    for (const name of [quoted, basename(quoted)]) {
      const escaped = name.replace(/[^\w\s]/g, '\\$&')
      const start = content.search(new RegExp(`(?<![\\w$-])${escaped}(?![\\w$-])`))
      if (start >= 0) {
        return {start, length: name.length}
      }
    }
  }
  return {start: 0, length: 0}
}

/**
 * Leads "go to definition" from a type or a property to its key or `title` in the schema, if that is there just once:
 * the compiler doesn't keep where things were in the file. Any other leads to the start of the file.
 */
function mapNames(text: string, content: string): number[][] {
  const START = {start: 0, length: 0}
  const places = new Map<string, typeof START>()
  for (const {0: match, 1: title, 2: key, index} of content.matchAll(
    /"title"\s*:\s*"([^"\\]+)"|"([^"\\]+)"(?=\s*:)/g,
  )) {
    const name = title ?? key
    const place = {start: index + match.lastIndexOf(name), length: name.length}
    for (const _ of new Set([name, toSafeString(name)])) {
      places.set(_, places.has(_) ? START : place)
    }
  }
  return [
    ...text.matchAll(
      /^(?:export (?:declare (?:const )?enum|interface|type) | +(?:readonly )?(?=[\w$]+\??: ))([\w$]+)/gm,
    ),
  ].map(({0: match, 1: name, index}) => {
    const {start, length} = places.get(name) ?? START
    return [index + match.length - name.length, name.length, start, length, ALIAS]
  })
}

async function answer({id, method, params}: {id: number | string; method: string; params: Params}): Promise<void> {
  let response: object
  try {
    if (!hasOwn(METHODS, method)) {
      throw new UserError(`There is no method "${method}"`)
    }
    response = {result: (await METHODS[method](params)) ?? null}
  } catch (e) {
    response = {error: {code: -32603, message: messageOf(e)}}
  }
  const body = JSON.stringify({jsonrpc: '2.0', id, ...response})
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

// Only answers may go to standard output, and not what `VERBOSE` logs
console.info = console.dir = console.error

let received: Buffer = Buffer.alloc(0)
process.stdin.on('data', (data: Buffer) => {
  received = Buffer.concat([received, data])
  for (;;) {
    const start = received.indexOf('\r\n\r\n') + 4
    const length = /Content-Length: *(\d+)/i.exec(received.toString('latin1', 0, start))
    const end = start + Number(length?.[1])
    if (start < 4 || !(received.length >= end)) {
      return
    }
    const message = JSON.parse(received.toString('utf8', start, end))
    received = received.subarray(end)
    if (message.id !== undefined) {
      void answer(message)
    }
  }
})
