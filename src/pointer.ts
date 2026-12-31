import {isPlainObject} from './objects'

/**
 * The value a `#/...` pointer leads to in `document`: what `resolveRootRef` merges into the root
 * when it is a schema, and what `dereference` judges when it is not. Walks plain objects and
 * arrays by their own keys only -- otherwise a segment like `__proto__` would resolve via the
 * prototype chain instead of failing. Undefined where the pointer leads nowhere.
 */
export function inDocumentPointerValue(document: unknown, pointer: string): unknown {
  return pointer
    .slice(2)
    .split('/')
    .reduce<unknown>((node, segment) => {
      if (!isPlainObject(node) && !Array.isArray(node)) {
        return undefined
      }
      const key = decodeSegment(segment)
      return Object.prototype.hasOwnProperty.call(node, key) ? (node as Record<string, unknown>)[key] : undefined
    }, document)
}

/** The key that a segment of a JSON Pointer in a `$ref` stands for */
export function decodeSegment(segment: string): string {
  return decodePercent(segment).replace(/~1/g, '/').replace(/~0/g, '~')
}

export function encodeSegment(key: string): string {
  const segment = key.replace(/~/g, '~0').replace(/\//g, '~1')
  try {
    return encodeURIComponent(segment)
  } catch {
    return segment // (half a surrogate pair)
  }
}

// A JSON Pointer segment isn't guaranteed to be a valid percent-encoding (it may
// contain a literal, unescaped `%`), so fall back to the raw segment rather than
// letting decodeURIComponent throw.
export function decodePercent(segment: string): string {
  if (!segment.includes('%')) {
    return segment
  }
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** `file.json#/a/b` as `file.json` and `/a/b` */
export function splitRef($ref: string): [file: string, fragment: string] {
  const hash = $ref.indexOf('#')
  return hash < 0 ? [$ref, ''] : [$ref.slice(0, hash), $ref.slice(hash + 1)]
}

/** One spelling for a file or URL, given by a path or by a reference from there */
export function locationOf(reference: string, from?: string): string {
  try {
    const {href} = new URL(
      from === undefined ? toUrl(reference) : reference,
      from === undefined ? undefined : toUrl(from),
    )
    // (Windows has the drive in either case)
    const location = href.replace(/^(file:\/\/\/)([a-z]:)/, (_, scheme, drive) => scheme + drive.toUpperCase())
    // (a file can be called `100%.json`)
    return location.startsWith('file:') ? location.replace(/%(?![\da-f]{2})/gi, '%25') : location
  } catch {
    return reference
  }
}

function toUrl(path: string): string {
  return /^[a-z][a-z\d+.-]+:/i.test(path) ? path : `file://${path.replace(/^(?!\/)/, '/')}`
}

/** Whether an input is to be downloaded */
export function isWebAddress(path: string | null | undefined): boolean {
  return !!path && /^https?:\/\//i.test(path)
}

/** The address without what can hold a key: the name and password, and all that is after the path */
export function withoutSecrets(address: string): string {
  if (isWebAddress(address) && URL.canParse(address)) {
    const {origin, pathname} = new URL(address)
    return origin + pathname
  }
  return isWebAddress(address) ? address.replace(/\/\/[^]*/, '//…') : address
}

/** A path or an address as errors show it */
export function toShown(location: string): string {
  const shown = withoutSecrets(location)
  return URL.canParse(location) && isWebAddress(location) && location.includes('?') ? `${shown}?…` : shown
}
