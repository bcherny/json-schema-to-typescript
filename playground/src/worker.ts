import {setFiles} from './memoryFiles' // (first: the library looks for files as it loads)
import * as library from '../../dist/src/index.js'
import {isOpenAPI} from '../../dist/src/openapi.js'
import {parseFileAsJSONSchema, parseYAML} from '../../dist/src/utils.js'
import {isYAML} from './language'
import {toLibraryOptions} from './options'
import type {Check, ExampleRequest, FromWorker, Problem, Response, SchemaRequest, ToWorker} from './protocol'

const {compile, compileFiles, compileFromFile} = library
/** What the command line does if the output is a file. (Internal, so the types of the package don't have it) */
const {compileToOneFile} = library as unknown as {
  compileToOneFile(filenames: string[], options: Partial<library.Options>): Promise<string>
}

/*
 * Compiles schemas away from the page's own thread, so that typing never waits for it.
 */

const send = (message: FromWorker) => postMessage(message)

addEventListener('message', async ({data}: MessageEvent<ToWorker>) => {
  if (data === 'are you alive?') {
    return send('alive')
  }
  const start = performance.now()
  let response: Response
  try {
    if ('files' in data) {
      response = {id: data.id, ...(await runExample(data))}
    } else {
      const {typescript, isOpenAPI} = await toTypeScript(data)
      response = {id: data.id, typescript, isOpenAPI, ms: performance.now() - start}
    }
  } catch (error) {
    response = {id: data.id, problem: 'files' in data ? toProblemInFile(error, data) : toProblem(error, data)}
  }
  send(response)
})
send('ready')

/** Why a `$ref` wasn't followed: it leads to a site that the person hasn't allowed */
let refused: Problem | undefined
/** Or to a file */
let missing: Problem | undefined

async function toTypeScript({text, options, hosts}: SchemaRequest): Promise<{typescript: string; isOpenAPI: boolean}> {
  refused = missing = undefined
  if (!text.trim()) {
    return {typescript: '', isOpenAPI: false}
  }
  const schema = parseFileAsJSONSchema(isYAML(text) ? 'schema.yaml' : 'schema.json', text)
  const typescript = await compile(schema, 'Schema', {
    ...toLibraryOptions(options),
    bannerComment: '',
    cwd: '/',
    $refOptions: {
      // (only this one: when a resolver refuses a file, the library asks the next)
      resolve: {file: false, http: false, page: {canRead: true, read: ({url}) => download(url, hosts)}},
    },
  })
  return {typescript, isOpenAPI: isOpenAPI(schema)}
}

/** Does what the command line does with these files */
async function runExample({files, outputs, mode, options, data}: ExampleRequest) {
  setFiles(files)
  const names = Object.keys(files)
  // (only where it matters: with a resolver, the library doesn't look for what is wrong with a `$ref` to a file)
  const hasURL = Object.values(files).some(_ => /(\$ref|\bid)\W+https?:/i.test(_))
  const allOptions = {bannerComment: '', ...options, ...(hasURL && {$refOptions: {resolve: {http: refuseURLs}}})}
  const compiled =
    mode === 'one'
      ? [await compileToOneFile(names, allOptions)]
      : mode === 'imports'
        ? await compileFiles(
            names.map((filename, i) => ({filename, outputPath: outputs[i]!})),
            allOptions,
          )
        : await Promise.all(names.map(_ => compileFromFile(_, allOptions)))
  let checked: Check | undefined
  if (data !== undefined) {
    const {check} = await import('./check')
    const type = /^export const (\w+): Validator</m.exec(compiled[0]!)?.[1]
    checked = type === undefined ? {type: '', error: 'This schema has no validator.'} : check(compiled[0]!, type, data)
  }
  return {outputs: Object.fromEntries(outputs.map((_, i) => [_, compiled[i]!])), check: checked}
}

const refuseURLs = {
  read({url}: {url: string}): never {
    throw new Error(`examples here can’t download ${url}. The playground can`)
  },
}

/** The library's message says where it is, such as `schemas/person.json:4:22` */
function toProblemInFile(error: unknown, {files}: ExampleRequest): Problem {
  const message = error instanceof Error ? error.message : String(error)
  const [, file, line, column] = /^ *(\S+):(\d+):(\d+)$/m.exec(message) ?? []
  if (file === undefined || files[file] === undefined) {
    return {message}
  }
  const length = /^ +\| *(\^+)/m.exec(message)?.[1]?.length
  const before = files[file].split('\n').slice(0, Number(line) - 1)
  return {message, file, offset: before.join('\n').length + (before.length && 1) + Number(column) - 1, length}
}

/** A link can hold any schema, so opening one mustn't be enough to send a request to a site of its choice */
async function download(url: string, hosts: string[]): Promise<string | undefined> {
  if (!/^https?:/i.test(url)) {
    const file = url.replace(/^\//, '')
    const message = `This schema refers to another file, ${file}, but the playground has only one. Copy what it needs into $defs.`
    missing ??= {message, $ref: file}
    return undefined // (then it may be relative to the URL of an `$id`)
  }
  missing = undefined
  const {host} = new URL(url)
  if (!hosts.includes(host)) {
    refused ??= {message: `This schema refers to ${url}, which has to be downloaded.`, $ref: url, host}
    throw new Error(refused.message)
  }
  let text = downloads.get(url)
  if (!text) {
    text = fetchText(url)
    downloads.set(url, text)
    text.catch(() => setTimeout(() => downloads.delete(url), 10_000)) // (then it may work again)
  }
  return text
}

/** By URL, so that not each edit downloads them again. A new worker still finds them in the browser's cache */
const downloads = new Map<string, Promise<string>>()

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    cache: 'force-cache',
    credentials: 'omit',
    redirect: 'manual', // (it may lead to a site that the person hasn't allowed)
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(15_000),
  })
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw new Error('it redirects to another address. Use that one in the $ref')
  }
  if (!response.ok) {
    throw new Error(`HTTP status ${response.status}`)
  }
  return response.text()
}

function toProblem(error: unknown, {text}: SchemaRequest): Problem {
  if (refused) {
    return refused
  }
  const message = error instanceof Error ? error.message : String(error)
  if (missing && /^Unable to read/.test(message)) {
    return missing
  }
  if (/^Error parsing/.test(message)) {
    return isYAML(text)
      ? yamlProblem(text, message)
      : {message: `This isn’t valid JSON: ${jsonReason(message)}`, offset: -1}
  }
  const lines = message
    .split('\n')
    .map(_ => _.replace(/^Error at key "(.*?)" in file "Schema": /, 'In "$1": ').replace(/ in file "Schema"/, ''))
  return {
    message: lines.join('\n'),
    key: /at key "(.*?)"/.exec(message)?.[1],
    $ref: /\$ref (?:pointer )?"(.*?)"/.exec(message)?.[1],
  }
}

/** What browsers say, without the position and the excerpt that some add: the page shows the place itself */
function jsonReason(message: string): string {
  return message
    .replace(/^Error parsing JSON.*?: (JSON\.parse: |JSON Parse error: )?/, '')
    .replace(/( in JSON)? at (position|line) \d+.*$/, '')
    .replace(/, (\.\.\.)?".*is not valid JSON$/, '')
}

function yamlProblem(text: string, message: string): Problem {
  try {
    parseYAML(text)
  } catch (error) {
    const {reason, mark} = error as {reason?: string; mark?: {position?: number}}
    return {message: `This isn’t valid YAML: ${reason ?? message}`, offset: mark?.position}
  }
  return {message}
}
