/**
 * Memoizes a function on its first argument, which must be an object.
 *
 * Later arguments don't take part in the cache key. The cache is a `WeakMap`, since the keys
 * are schema and AST nodes and it should die with them.
 */
export function memoize<A extends object, B extends unknown[], C>(
  fn: (a: A, ...rest: B) => C,
): (a: A, ...rest: B) => C {
  const cache = new WeakMap<A, C>()
  return (a, ...rest) => {
    const cached = cache.get(a)
    if (cached !== undefined || cache.has(a)) {
      return cached as C
    }
    const result = fn(a, ...rest)
    cache.set(a, result)
    return result
  }
}
