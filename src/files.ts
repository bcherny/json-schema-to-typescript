import {download, DownloadOptions, HTTPError} from './download'
import {builtin, fileURLToPath, fs, nodeTooOld, path, whyNoFiles} from './node'
import {toShown} from './pointer'
import {hasOwn, parseYAML, RefError, UserReferenceError} from './utils'

/*
 * Reads and parses the files and URLs that `$ref`s lead to. Users can add their own ways to do either, or change
 * or switch off the ones here.
 */

/** Options for `$ref`s */
export interface RefOptions {
  resolve?: {
    /** Whether to follow `$ref`s to other files and URLs at all; `false` makes them an error */
    external?: boolean
    /** Reads files */
    file?: boolean | Partial<Resolver>
    /** Downloads HTTP and HTTPS URLs */
    http?: boolean | (Partial<Resolver> & DownloadOptions)
    /** Your own, by any name */
    [name: string]: boolean | (Partial<Resolver> & DownloadOptions) | undefined
  }
  parse?: {
    json?: boolean | Partial<Parser>
    yaml?: boolean | Partial<Parser>
    /** For a `description`, say: a schema can't be one */
    text?: boolean | Partial<Parser>
    /** Your own, by any name */
    [name: string]: boolean | Partial<Parser> | undefined
  }
  dereference?: {
    /** Whether a schema may lead back to itself; `false` makes that an error */
    circular?: boolean
    /** What `$ref`s to files are relative to: the file that they are in, or the working directory (`root`) */
    externalReferenceResolution?: 'relative' | 'root'
    /** How deep schemas may nest once `$ref`s are resolved. 500 by default */
    maxDepth?: number
  }
}

export interface FileInfo {
  /** A URL, or the path of a file with special characters encoded as in a URL */
  url: string
  /** In lower case, with its dot; empty if there is none */
  extension: string
}

/** The files that it is for: those with one of some extensions, those whose `url` matches, or what a function says */
type Matcher<File> = boolean | string | string[] | RegExp | ((file: File) => boolean)

/** Marks a resolver that reads nothing, and only wants to know what is read */
export const OnlyListens = Symbol('OnlyListens')

/** A way to read files. Of those that can read one, the lowest `order` goes first, and the next if it fails */
export interface Resolver {
  order?: number
  canRead: Matcher<FileInfo>
  /** Returns the text of the file, its bytes, or what is in it as an object */
  read: string | object | ((file: FileInfo) => unknown)
  /** @internal */
  [OnlyListens]?: true
}

/** A way to parse files, chosen like a `Resolver` (among all of them if none says that it can) */
export interface Parser {
  order?: number
  canParse: Matcher<FileInfo & {data: unknown}>
  /** Returns what is in the file */
  parse: object | ((file: FileInfo & {data: unknown}) => unknown)
}

/** A file's path as people write it, with forward slashes on Windows too, or a URL */
export function toPath(location: string): string {
  try {
    if (!location.startsWith('file:')) {
      return location
    }
    return fileURLToPath
      ? fileURLToPath(location).split(path.sep).join('/')
      : decodeURIComponent(new URL(location).pathname)
  } catch {
    return location // (`file://server/a.json` has no path on Linux)
  }
}

const RESOLVERS: Record<string, Resolver> = {
  file: {
    order: 100,
    canRead: ({url}) => !/^[a-z][a-z\d+.-]+:/i.test(url),
    read({url}) {
      if (!fs || !fileURLToPath) {
        throw new NoSuchFile(whyNoFiles)
      }
      const file = fileURLToPath(`file://${url.replace(/^(?!\/)/, '/')}`)
      // (much faster for hundreds of small files. But a pipe, or one of `/proc`, which has no size, may never end)
      const stats = fs.statSync(file, {throwIfNoEntry: false})
      return stats?.isFile() && stats.size > 0 ? fs.readFileSync(file) : fs.promises.readFile(file)
    },
  },
  http: {
    order: 200,
    canRead: /^https?:/i,
    read(this: DownloadOptions, {url}: FileInfo) {
      return downloadOrFetch(url, this)
    },
  },
}

/** @param typed see `download` */
function downloadOrFetch(url: string, options: DownloadOptions, typed?: {location: string}): Promise<unknown> {
  if (nodeTooOld) {
    // (`fetchText` doesn't keep a schema out of private networks)
    return Promise.reject(new Error(nodeTooOld))
  }
  return builtin ? download(url, options, typed) : fetchText(url, options, typed)
}

/** For browsers, which don't have the modules of Node that `download` needs. They guard private networks themselves */
async function fetchText(
  url: string,
  {headers, timeout = 60_000}: DownloadOptions,
  typed?: {location: string},
): Promise<string> {
  const address = new URL(url)
  const sent = new Headers(headers ?? undefined)
  if (address.username || address.password) {
    // (`fetch` takes no address with a password)
    const login = new TextEncoder().encode(decodeURIComponent(`${address.username}:${address.password}`))
    sent.set('authorization', `Basic ${btoa(String.fromCharCode(...login))}`)
    address.username = address.password = ''
  }
  const response = await fetch(address, {
    headers: sent,
    signal: timeout ? AbortSignal.timeout(timeout) : undefined,
  })
  if (!response.ok) {
    throw new HTTPError(response.status)
  }
  if (typed && response.url) {
    typed.location = response.url
  }
  return response.text()
}

const PARSERS: Record<string, Parser> = {
  json: {
    order: 100,
    canParse: '.json',
    parse: ({data}) => parseText(data, text => JSON.parse(text)),
  },
  yaml: {
    order: 200,
    canParse: ['.yaml', '.yml', '.json'], // (JSON with a comma too many is still YAML)
    parse: ({data}) => parseText(data, parseYAML),
  },
  text: {
    order: 300,
    canParse: ['.txt', '.md', '.html', '.htm', '.xml', '.js', '.css', '.svg'],
    parse: ({data}) => textOf(data),
  },
}

/** What a resolver gives if there is nothing left to parse */
export class ParsedContent {
  constructor(readonly document: unknown) {}
}

function textOf(data: unknown): unknown {
  return ArrayBuffer.isView(data) || data instanceof ArrayBuffer ? new TextDecoder().decode(data) : data
}

/** An empty file is `undefined`; data that isn't text is what a resolver parsed itself */
function parseText(data: unknown, parse: (text: string) => unknown): unknown {
  const text = textOf(data)
  return typeof text !== 'string' ? text : text.trim() ? parse(text.replace(/^\uFEFF/, '')) : undefined
}

/** For one schema. A server could answer each URL with a schema that leads to the next one, forever. (Azure's needs 2,800) */
export const MAX_DOWNLOADS = 10_000

/**
 * @param location a URL
 * @param downloads how many more there can be for the schema
 */
export async function readDocument(
  location: string,
  {resolve, parse}: RefOptions,
  downloads = {left: MAX_DOWNLOADS},
): Promise<{url: string; data: unknown; document: unknown}> {
  // (on Windows, `C:/x` or `//server/x`)
  const url = location.replace(/^file:(?:\/\/\/(?=[a-z]:)|\/\/(?=\/))?/i, '')
  const file: FileInfo = {url, extension: extensionOf(url)}
  const path = toShown(toPath(location))

  const resolvers = inUse(RESOLVERS, resolve).filter(_ => matches(_, _.canRead, file))
  if (!resolvers.length) {
    const message = `Unable to read "${path}", which a $ref leads to: no resolver in $refOptions.resolve is for it`
    throw new RefError(message, path, undefined, true)
  }
  const failures: unknown[] = []
  const data = await firstOf(
    resolvers,
    async _ => {
      const isDownload = _.read === RESOLVERS.http.read
      if (isDownload && downloads.left-- <= 0) {
        throw new TooManyDownloads(`the schema needs more than ${MAX_DOWNLOADS} downloads`)
      }
      const data = await call(_, _.read, file)
      if (data === undefined) {
        throw new NoSuchFile('there is nothing')
      }
      return data
    },
    failures,
  ).catch(error => {
    const message = `Unable to read "${path}", which a $ref leads to: ${messageOf(error)}`
    throw new RefError(message, path, error, isMissing(failures))
  })

  if (data instanceof ParsedContent) {
    return {url, data, document: data.document}
  }
  const parsers = inUse(PARSERS, parse)
  const suitable = parsers.filter(_ => matches(_, _.canParse, {...file, data}))
  const document = await firstOf(suitable.length ? suitable : parsers, _ => call(_, _.parse, {...file, data})).catch(
    error => {
      throw new RefError(`Unable to parse "${path}", which a $ref leads to: ${messageOf(error)}`, path, error)
    },
  )
  return {url, data, document}
}

function extensionOf(url: string): string {
  return /\.[^./\\]*$/.exec(url.replace(/[?#].*/, ''))?.[0].toLowerCase() ?? ''
}

/** What is at an address: its text, or an object that a user's own resolver gave */
export interface Input {
  data: unknown
  /** The address, or what it redirected to, without a password */
  location: string
}

/**
 * Reads an address that the user gave as the input, and that can be on their own machine. In the same way as what a
 * `$ref` leads to, or else a token for one would have to be passed in another way.
 */
export async function readAddress(address: string, {resolve}: RefOptions = {}): Promise<Input> {
  const fail = (reason: string): never => {
    throw new UserReferenceError(`Unable to read "${toShown(address)}": ${reason}`)
  }
  if (!URL.canParse(address)) {
    throw new UserReferenceError('Unable to read the input: it starts like a URL, but it is not a valid one.')
  }
  const {href} = new URL(address)
  const url = href.replace(/#.*/, '')
  const file: FileInfo = {url, extension: extensionOf(url)}
  const resolvers = inUse(RESOLVERS, resolve || {}).filter(_ => !_[OnlyListens] && matches(_, _.canRead, file))
  if ((resolve as unknown) === false || resolve?.http === false) {
    resolvers.push(RESOLVERS.http) // (that is about what schemas lead to)
  }
  const typed = {location: url}
  const found = await firstOf(resolvers, async _ => {
    const isDownload = _.read === RESOLVERS.http.read
    const data = await (isDownload ? downloadOrFetch(url, _ as DownloadOptions, typed) : call(_, _.read, file))
    if (data === undefined) {
      throw new NoSuchFile('there is nothing')
    }
    return data
  }).catch(error => fail(whyUnread(error, new URL(url))))
  const data = textOf(found)
  if (typeof data === 'string' && /^\uFEFF?\s*</.test(data)) {
    fail('it is a web page or XML, and not a schema.')
  }
  const location = new URL(typed.location)
  location.username = location.password = ''
  return {data, location: location.href}
}

/** (without the error itself, which can have the whole address in it) */
function whyUnread(error: unknown, {href, username, password, search}: URL): string {
  const {code} = (error ?? {}) as NodeJS.ErrnoException
  if (code === 'ECONNREFUSED') {
    return 'nothing answers there (ECONNREFUSED). Is the server running?'
  }
  if (code === 'ENOTFOUND') {
    return 'there is no site with that name (ENOTFOUND).'
  }
  // (`fetch` says which address it was)
  const secrets = [
    [href, toShown(href)],
    [username || password ? `${username}:${password}@` : '', ''],
    [search, '?…'],
  ]
  return secrets.reduce((text, [secret, shown]) => (secret ? text.split(secret).join(shown) : text), messageOf(error))
}

/** The built-in plugins as the options have them, and the user's own */
function inUse<T extends {order?: number}>(
  builtIn: Record<string, T>,
  options: Record<string, boolean | Partial<T> | undefined> = {},
): T[] {
  const plugins: T[] = []
  for (const name of new Set([...Object.keys(builtIn), ...Object.keys(options)])) {
    const option = options[name]
    const given = typeof option === 'object' ? (option as T) : undefined
    if (option !== false && hasOwn(builtIn, name)) {
      plugins.push({...builtIn[name], ...given})
    } else if (given) {
      plugins.push(given)
    }
  }
  return plugins.sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || 0)
}

function matches<F extends FileInfo>(plugin: unknown, matcher: Matcher<F> | undefined, file: F): boolean {
  return typeof matcher === 'function'
    ? matcher.call(plugin, file)
    : matcher instanceof RegExp
      ? file.url.search(matcher) >= 0
      : typeof matcher === 'boolean' || matcher === undefined
        ? matcher === true
        : matcher.includes(file.extension) && (typeof matcher !== 'string' || matcher === file.extension)
}

function call<F>(plugin: unknown, action: unknown, file: F): unknown {
  return typeof action === 'function' ? action.call(plugin, file) : action
}

/** What the first of `plugins` that doesn't fail gives */
async function firstOf<T>(
  plugins: T[],
  run: (plugin: T) => unknown,
  /** Gets why the others failed */
  failures: unknown[] = [],
): Promise<unknown> {
  for (const plugin of plugins) {
    try {
      return await run(plugin)
    } catch (error) {
      failures.push(error)
      if (error instanceof TooManyDownloads) {
        break
      }
    }
  }
  throw failures.length ? failures[failures.length - 1] : new Error('nothing can')
}

/** (another resolver can't help) */
class TooManyDownloads extends Error {}

class NoSuchFile extends Error {
  readonly code = 'ENOENT'
}

/** (a path with an encoded slash can't be one) */
const NO_SUCH_FILE = ['ENOENT', 'ENOTDIR', 'EISDIR', 'ERR_INVALID_FILE_URL_PATH']

/** Whether all resolvers say that there is no file. Any other error may be an outage, say, of the user's own */
function isMissing(failures: unknown[]): boolean {
  return failures.every(_ => NO_SUCH_FILE.includes((_ as NodeJS.ErrnoException | undefined)?.code ?? ''))
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
