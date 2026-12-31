import type {IncomingMessage} from 'http'
import type {Transform} from 'stream'
import {builtin} from './node'
import {toShown} from './pointer'
import {hasOwn} from './utils'

/*
 * Downloads files in Node. A browser has no `builtin`, and doesn't get here: see `fetchText`. The modules are loaded
 * when they are needed, as most schemas download nothing.
 */

export interface DownloadOptions {
  /** Sent along, but not to another site that the first one redirects to */
  headers?: ConstructorParameters<typeof Headers>[0] | null
  /** In bytes, once unpacked. 50 MB by default */
  maxContentLength?: number
  /** How many to follow. 5 by default */
  redirects?: number
  /** Whether to refuse addresses in private networks. A schema can come from anywhere, and should not get to read those */
  safeUrlResolver?: boolean
  /** In milliseconds, for all of it. 60,000 by default; 0 for none */
  timeout?: number
}

/**
 * The contents of a URL
 *
 * @param typed given if it is what the user asked for, and not what a schema leads to. It can then be in a private
 * network, though what it redirects to can't. Gets the URL that it redirected to
 */
export async function download(
  url: string,
  {headers, maxContentLength = 50 * 2 ** 20, redirects = 5, safeUrlResolver = true, timeout = 60_000}: DownloadOptions,
  typed?: {location: string},
): Promise<Uint8Array> {
  const signal = timeout ? AbortSignal.timeout(timeout) : undefined
  try {
    return await follow(url, new Headers(headers ?? undefined), {
      typed,
      maxContentLength,
      redirects,
      safeUrlResolver,
      signal,
    })
  } catch (error) {
    throw signal?.aborted
      ? new Error(`it took longer than ${timeout} ms (see $refOptions.resolve.http.timeout)`)
      : error
  }
}

export class HTTPError extends Error {
  readonly code?: string
  constructor(status: number) {
    super(`HTTP status ${status}`)
    this.code = status === 404 || status === 410 ? 'ENOENT' : undefined
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const PUBLIC_HEADERS = new Set(['accept', 'accept-language', 'user-agent'])

async function follow(
  url: string,
  headers: Headers,
  {
    typed,
    maxContentLength,
    redirects,
    safeUrlResolver,
    signal,
  }: {
    typed?: {location: string}
    maxContentLength: number
    redirects: number
    safeUrlResolver: boolean
    signal?: AbortSignal
  },
): Promise<Buffer> {
  let from = new URL(url)
  let sent: Record<string, string> = Object.fromEntries(headers)
  for (let hops = 0; ; hops++) {
    const response = await get(from, sent, safeUrlResolver && !(typed && hops === 0), signal).catch(error => {
      throw hops ? new Error(`it redirects, and ${messageOf(error)}`) : error
    })
    const {statusCode: status = 0} = response
    if (status >= 200 && status < 300) {
      if (typed) {
        typed.location = from.href
      }
      return unpack(response, maxContentLength, signal)
    }
    // (read, not destroyed at once: Bun can crash on Windows if a response that has arrived is destroyed)
    unpack(response, maxContentLength, AbortSignal.timeout(1000)).catch(() => undefined)
    const {location} = response.headers
    if (status < 300 || status >= 400 || !location) {
      throw new HTTPError(status)
    }
    if (hops >= redirects) {
      throw new Error(`more than ${redirects} redirects`)
    }
    const to = new URL(location, from)
    if (to.origin !== from.origin) {
      // the others may hold a token
      sent = Object.fromEntries(Object.entries(sent).filter(([name]) => PUBLIC_HEADERS.has(name)))
    } else if (!to.username && !to.password) {
      to.username = from.username
      to.password = from.password
    }
    from = to
  }
}

async function get(
  url: URL,
  headers: Record<string, string>,
  isSafe: boolean,
  signal?: AbortSignal,
): Promise<IncomingMessage> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${toShown(url.href)} is not an HTTP URL`)
  }
  const addresses = isSafe ? await publicAddressesOf(url) : undefined
  return new Promise((resolve, reject) => {
    const {request} = url.protocol === 'https:' ? builtin!('https') : builtin!('http')
    request(
      url,
      {
        agent: addresses && false, // (the usual one can go through a proxy, which looks the name up itself)
        headers: {accept: '*/*', 'user-agent': 'json-schema-to-typescript', ...headers, 'accept-encoding': 'gzip, br'},
        // Connects to the addresses that were checked. The name could stand for others by now
        lookup:
          addresses &&
          ((_, {all}, callback) =>
            all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family)),
        signal,
      },
      resolve,
    )
      .on('error', (error: NodeJS.ErrnoException) => {
        error.message ||= error.code ?? 'the connection failed' // (Node says nothing if a name has several addresses)
        reject(error)
      })
      .on('close', () => reject(new Error('the connection was closed'))) // (no matter if there was a response)
      .end()
  })
}

const UNPACKERS: Record<string, () => Transform> = {
  br: () => builtin!('zlib').createBrotliDecompress(),
  deflate: () => builtin!('zlib').createInflate(),
  gzip: () => builtin!('zlib').createGunzip(),
  'x-gzip': () => builtin!('zlib').createGunzip(),
}

async function unpack(response: IncomingMessage, maxLength: number, signal?: AbortSignal): Promise<Buffer> {
  // Several are listed in the order that they were applied in
  const encodings = (response.headers['content-encoding'] ?? '')
    .split(',')
    .map(_ => _.trim().toLowerCase())
    .filter(_ => _ && _ !== 'identity')
  const unknown = encodings.find(_ => !hasOwn(UNPACKERS, _))
  if (unknown !== undefined || encodings.length > 5) {
    response.destroy()
    throw new Error(unknown === undefined ? 'too many content-encodings' : `unknown content-encoding "${unknown}"`)
  }
  const chunks: Buffer[] = []
  let tooLarge: Error | undefined
  // (after each step, as what is small in the end can be large on the way)
  async function* limit(source: AsyncIterable<Buffer>) {
    let length = 0
    for await (const chunk of source) {
      length += chunk.length
      if (length > maxLength) {
        throw (tooLarge = new Error(`larger than ${maxLength} bytes (see $refOptions.resolve.http.maxContentLength)`))
      }
      yield chunk
    }
  }
  async function collect(source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      chunks.push(chunk)
    }
  }
  const steps = encodings.reverse().flatMap(_ => [UNPACKERS[_](), limit])
  await builtin!('stream/promises')
    .pipeline([response, limit, ...steps, collect], {signal})
    .catch(error => {
      throw tooLarge ?? error // (Node's may only say that it was aborted)
    })
  return Buffer.concat(chunks)
}

////////////////////////////////////////////     what is public

/** The names that private networks use */
const PRIVATE_NAME = /(^|\.)(localhost|local|internal|intranet|corp|home|lan)$/

/** Of databases, remote shells and the like, and those that internal sites use */
const PRIVATE_PORTS = new Set(
  '22 23 25 53 135 139 445 993 995 1433 1521 3306 3389 5432 5900 6379 8080 8443 9200 27017'.split(' '),
)

/** https://www.iana.org/assignments/iana-ipv4-special-registry and iana-ipv6-special-registry */
function privateAddresses() {
  const addresses = new (builtin!('net').BlockList)()
  for (const [address, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['224.0.0.0', 3],
  ] as const) {
    addresses.addSubnet(address, prefix) // (and `::ffff:127.0.0.1`)
    addresses.addSubnet(`64:ff9b::${address}`, 96 + prefix, 'ipv6') // as IPv6-only networks write it
  }
  for (const [address, prefix] of [
    ['::', 96],
    ['64:ff9b:1::', 48],
    ['2002::', 16],
    ['fc00::', 7],
    ['fe80::', 9],
    ['ff00::', 8],
  ] as const) {
    addresses.addSubnet(address, prefix, 'ipv6')
  }
  return addresses
}

async function publicAddressesOf(url: URL): Promise<Array<{address: string; family: number}>> {
  const name = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!PRIVATE_NAME.test(name) && !PRIVATE_PORTS.has(url.port)) {
    const addresses = await builtin!('dns/promises').lookup(name, {all: true})
    const privates = privateAddresses()
    if (addresses.length && !addresses.some(_ => privates.check(_.address, _.family === 6 ? 'ipv6' : 'ipv4'))) {
      return addresses
    }
  }
  throw new Error(
    `${url.host} is in a private network. If you trust your schemas, set $refOptions.resolve.http.safeUrlResolver to false`,
  )
}
