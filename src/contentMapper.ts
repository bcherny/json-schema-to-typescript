import {createHash} from 'crypto'
import {readFileSync, statSync} from 'fs'
import {basename, dirname, resolve} from 'path'
import {glob} from 'tinyglobby'
import {compile, DEFAULT_OPTIONS, Options} from './index'
import {FileInfo, messageOf} from './files'
import {validateOptions} from './optionValidator'
import {hasOwn, isPlainObject, parseFileAsJSONSchema, stripExtension, toSafeString, UserError} from './utils'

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

const projects = new Map<string, Partial<Options>>()

type Params = Record<string, any>

const METHODS: Record<string, (params: Params) => unknown> = {
  initialize: () => ({positionEncoding: 'utf-16', diagnosticSource: 'json2ts'}),
  async openProject({configFileName, projectHandle, options = {}}) {
    const problem = problemWith(options)
    projects.set(projectHandle, problem ? {} : withSafeRefs(options))
    return {
      ...(await readSchemas(configFileName ? dirname(configFileName) : process.cwd())),
      optionDiagnostics: problem && [{...problem, code: 1}],
    }
  },
  closeProject({projectHandle}) {
    projects.delete(projectHandle)
    return null
  },
  async transform({content, fileName, projectHandle}) {
    try {
      const text = await compile(parseFileAsJSONSchema(fileName, content), stripExtension(fileName), {
        bannerComment: '',
        unreachableDefinitions: true, // since they can be imported
        ...projects.get(projectHandle),
        cwd: dirname(fileName),
      })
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
  try {
    validateOptions(options as Partial<Options>)
  } catch (e) {
    return {path: [], messageText: messageOf(e)}
  }
}

function withSafeRefs(options: Partial<Options>): Partial<Options> {
  const {$refOptions} = options
  const file = {canRead: ({url}: FileInfo) => !/^[a-z][a-z\d+.-]+:/i.test(url) && !isEndless(decode(url))}
  return {...options, $refOptions: {...$refOptions, resolve: {http: false, file, ...$refOptions?.resolve}}}
}

/** Such as a device or a pipe, which would keep the editor waiting */
function isEndless(path: string): boolean {
  const stats = statSync(path, {throwIfNoEntry: false})
  return stats !== undefined && !stats.isFile()
}

/**
 * The schemas of a project, and the files that their `$ref`s lead to. TypeScript only asks for a schema again if its
 * own text has changed, or else one of these files.
 */
async function readSchemas(cwd: string): Promise<{configIdentity: string; watchedFiles: string[]}> {
  const files = new Set(await glob('**/*.jsonschema', {absolute: true, cwd, ignore: '**/node_modules/**'}))
  const hash = createHash('sha256')
  // (a set also goes over what is added to it meanwhile)
  for (const file of files) {
    let text = ''
    try {
      text = isEndless(file) ? '' : readFileSync(file, 'utf8')
    } catch {} // (it may be made later)
    hash.update(JSON.stringify([file, text]))
    for (const [, ref] of text.matchAll(/\$ref["']?\s*:\s*["']?([^"'#\s]+)/g)) {
      if (!/^[a-z][a-z\d+.-]+:/i.test(ref)) {
        files.add(resolve(dirname(file), decode(ref)))
      }
    }
  }
  return {configIdentity: hash.digest('hex'), watchedFiles: [...files]}
}

function decode(ref: string): string {
  try {
    return decodeURI(ref)
  } catch {
    return ref
  }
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
    ...text.matchAll(/^(?:export (?:const enum|enum|interface|type) | +(?:readonly )?(?=[\w$]+\??: ))([\w$]+)/gm),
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
