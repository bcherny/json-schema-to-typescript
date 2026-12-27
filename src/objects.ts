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
export function isDeepEqual(a: unknown, b: unknown, comparing = new Map<unknown, unknown>()): boolean {
  if (Object.is(a, b)) {
    return true
  }
  if (!isObjectLike(a) || !isObjectLike(b) || tagOf(a) !== tagOf(b)) {
    return false
  }
  if (comparing.get(a) === b) {
    return true // (they lead back to themselves in the same way)
  }
  comparing.set(a, b)
  // Not JSON, but YAML has dates, sets and maps
  if (a instanceof Date || b instanceof Date) {
    return Object.is(Number(a), Number(b))
  }
  if (isIterable(a) && isIterable(b) && !Array.isArray(a)) {
    return isDeepEqual([...a], [...b], comparing)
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

function tagOf(value: unknown): string {
  return Object.prototype.toString.call(value)
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function'
}
