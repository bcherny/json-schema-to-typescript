import {compile} from '../../dist/src/index.js'
import {isOpenAPI} from '../../dist/src/openapi.js'
import {parseFileAsJSONSchema, parseYAML} from '../../dist/src/utils.js'
import {isYAML} from './language'
import {toLibraryOptions} from './options'
import type {FromWorker, Problem, Request, Response, ToWorker} from './protocol'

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
    const {typescript, isOpenAPI} = await toTypeScript(data)
    response = {id: data.id, typescript, isOpenAPI, ms: performance.now() - start}
  } catch (error) {
    response = {id: data.id, problem: toProblem(error, data)}
  }
  send(response)
})
send('ready')

/** Why a `$ref` wasn't followed: it leads to a site that the person hasn't allowed */
let refused: Problem | undefined
/** Or to a file */
let missing: Problem | undefined

async function toTypeScript({text, options, hosts}: Request): Promise<{typescript: string; isOpenAPI: boolean}> {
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

/** A link can hold any schema, so opening one mustn't be enough to send a request to a site of its choice */
async function download(url: string, hosts: string[]): Promise<string | undefined> {
  if (!/^https?:/i.test(url)) {
    const file = url.replace(/^\//, '')
    const message = `A $ref leads to another file, ${file}, but there is only one here. Move what it needs into $defs.`
    missing ??= {message, $ref: file}
    return undefined // (then it may be relative to the URL of an `$id`)
  }
  missing = undefined
  const {host} = new URL(url)
  if (!hosts.includes(host)) {
    refused ??= {message: `A $ref leads to ${url}, which has to be downloaded.`, $ref: url, host}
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

function toProblem(error: unknown, {text}: Request): Problem {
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
