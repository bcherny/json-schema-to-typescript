/** An object literal, or anything else made with no class: `JSON.parse`d, `Object.create(null)`, from another realm */
export function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return (
    prototype === Object.prototype ||
    prototype === null ||
    // another realm's `Object.prototype` (a test runner or a sandbox has objects from several)
    Object.getPrototypeOf(prototype) === null
  )
}

/** Anything but a primitive or a function */
export function isObjectLike(value: unknown): boolean {
  return typeof value === 'object' && value !== null
}

/**
 * Whether two values hold the same. (Not Node's `isDeepStrictEqual`, which bundlers' stand-ins for `util` in browsers
 * don't have)
 */
export function isDeepEqual(a: unknown, b: unknown, comparing = new Map<unknown, Set<unknown>>()): boolean {
  if (Object.is(a, b)) {
    return true
  }
  const tag = Object.prototype.toString.call(a)
  if (!isObjectLike(a) || !isObjectLike(b) || tag !== Object.prototype.toString.call(b)) {
    return false
  }
  const compared = comparing.get(a) ?? new Set()
  if (compared.has(b)) {
    return true // (they lead back to themselves in the same way)
  }
  comparing.set(a, compared.add(b))
  if (tag !== '[object Object]' && tag !== '[object Array]') {
    // Not JSON, but YAML has dates, sets, maps and bytes, and code can hold anything. These have no keys that tell them apart
    if (tag === '[object Date]') {
      return Object.is(Number(a), Number(b))
    }
    if (isIterable(a) && isIterable(b)) {
      return isDeepEqual([...a], [...b], comparing)
    }
    return String(a) === String(b) && String(a) !== tag
  }
  const keys = Object.keys(a as object)
  return (
    keys.length === Object.keys(b as object).length &&
    keys.every(
      key =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        isDeepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], comparing),
    )
  )
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function'
}
