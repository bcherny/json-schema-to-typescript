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
