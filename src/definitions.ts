import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import type {DereferencedPaths} from './resolver'
import {JSONSchema} from './types/JSONSchema'
import {hasOwn, isPlainObject, justName, setOwn} from './utils'

type Definitions = Record<string, unknown>

/**
 * Draft 2019-09 renamed `definitions` to `$defs`, but no draft forbids having both, and a schema
 * moving from one to the other does (https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.4).
 * Merges the two into `definitions`, in every schema that has both:
 *
 * - A name they define alike is one definition, also for whatever refers to the other.
 * - Of a name they define differently, `$defs` keeps it, as the current keyword, and the one in
 *   `definitions` gets a number.
 *
 * Runs on the dereferenced schema: until then `$ref`s lead into both maps, and `{$ref: "#/$defs/a"}` can't
 * be seen to mean the same as `{$ref: "#/definitions/a"}`.
 */
export function mergeDefinitions(root: JSONSchema, dereferencedPaths: DereferencedPaths): void {
  const isSame = sameness()
  const replacements = new Map<object, object>()
  for (const schema of schemasWithBoth(root)) {
    const definitions = schema.definitions as Definitions
    const $defs = schema.$defs as Definitions
    const merged: Definitions = {}
    const clashing = new Set<string>()
    for (const [key, definition] of Object.entries(definitions)) {
      if (!hasOwn($defs, key) || isSame(definition, $defs[key])) {
        setOwn(merged, key, definition)
        const duplicate = $defs[key]
        if (hasOwn($defs, key) && isObject(duplicate) && duplicate !== definition && duplicate !== root) {
          replacements.set(duplicate, definition as object)
        }
        continue
      }
      clashing.add(key)
      let n = 1
      while ([definitions, $defs, merged].some(_ => hasOwn(_, key + n))) {
        n++
      }
      setOwn(merged, key + n, definition)
      // An object or array is named after the path it was referenced by, not after its key
      const path = isPlainObject(definition) ? dereferencedPaths.get(definition as JSONSchema) : undefined
      if (path !== undefined && justName(path) === key) {
        dereferencedPaths.set(definition as JSONSchema, path + n)
      }
    }
    for (const [key, definition] of Object.entries($defs)) {
      if (clashing.has(key) || !hasOwn(definitions, key)) {
        setOwn(merged, key, definition)
      }
    }
    schema.definitions = merged as JSONSchema['definitions']
    delete schema.$defs
  }
  if (replacements.size) {
    replaceAll(root, replacements, dereferencedPaths)
  }
}

/** Looks only where JSON Schema expects a schema: elsewhere, `definitions` may be a property or a piece of data */
function schemasWithBoth(root: JSONSchema): JSONSchema[] {
  const found: JSONSchema[] = []
  const seen = new Set<unknown>()
  const pending: unknown[] = [root]
  while (pending.length) {
    const node = pending.pop()
    if (!isPlainObject(node) || seen.has(node)) {
      continue
    }
    seen.add(node)
    const schema = node as JSONSchema
    if (isPlainObject(schema.definitions) && isPlainObject(schema.$defs)) {
      found.push(schema)
    }
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      const held: unknown = schema[keyword]
      if (Array.isArray(held) || (holds === 'schemaMap' && isPlainObject(held))) {
        pending.push(...Object.values(held as object))
      } else {
        pending.push(held)
      }
    }
  }
  return found
}

/**
 * Compares dereferenced schemas, which can lead back to themselves and to each other along any number of
 * paths: no two nodes are compared twice on the way to one answer, nor again once they are known to be alike.
 */
function sameness(): (a: unknown, b: unknown) => boolean {
  const alike = new Map<object, Set<object>>()
  return (first, second) => {
    const assumed: Array<[object, object]> = []
    const pending: Array<[unknown, unknown]> = [[first, second]]
    while (pending.length) {
      const [a, b] = pending.pop()!
      if (Object.is(a, b) || (isObject(a) && isObject(b) && alike.get(a)?.has(b))) {
        continue
      }
      const keys = isObject(a) ? Object.keys(a) : []
      if (
        !isObject(a) ||
        !isObject(b) ||
        Array.isArray(a) !== Array.isArray(b) ||
        keys.length !== Object.keys(b).length ||
        !keys.every(key => hasOwn(b, key))
      ) {
        assumed.forEach(([x, y]) => alike.get(x)!.delete(y))
        return false
      }
      alike.set(a, (alike.get(a) ?? new Set()).add(b))
      assumed.push([a, b])
      for (const key of keys) {
        pending.push([(a as Definitions)[key], (b as Definitions)[key]])
      }
    }
    return true
  }
}

/** Puts `replacements` in the place of the objects they are for, wherever those are held */
function replaceAll(root: object, replacements: Map<object, object>, dereferencedPaths: DereferencedPaths): void {
  const final = (node: object) => {
    const passed = new Set<object>()
    while (replacements.has(node) && !passed.has(node)) {
      passed.add(node)
      node = replacements.get(node)!
    }
    return node
  }
  for (const duplicate of replacements.keys()) {
    const path = dereferencedPaths.get(duplicate as JSONSchema)
    const kept = final(duplicate) as JSONSchema
    if (path !== undefined && !dereferencedPaths.has(kept)) {
      dereferencedPaths.set(kept, path)
    }
  }
  const seen = new Set<object>()
  const pending: object[] = [root]
  while (pending.length) {
    const node = pending.pop()!
    if (seen.has(node)) {
      continue
    }
    seen.add(node)
    for (const [key, held] of Object.entries(node)) {
      if (!isObject(held)) {
        continue
      }
      const kept = final(held)
      if (kept !== held) {
        setOwn(node, key, kept)
      }
      pending.push(kept)
    }
  }
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}
