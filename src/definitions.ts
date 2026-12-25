import {isDeepStrictEqual} from 'util'
import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import type {DereferencedPaths} from './resolver'
import {JSONSchema} from './types/JSONSchema'
import {hasOwn, isPlainObject, justName, setOwn} from './utils'

type Definitions = Record<string, unknown>

/**
 * Draft 2019-09 renamed `definitions` to `$defs`, but no draft forbids having both, and a schema
 * moving from one to the other does (https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.4).
 * Merges the two into `$defs`, in every schema that has both:
 *
 * - A name they define alike is one definition, also for whatever refers to the other.
 * - Of a name they define differently, `$defs` keeps it, as the current keyword, and the one in
 *   `definitions` gets a number.
 *
 * Runs on the dereferenced schema: until then `$ref`s lead into both maps, and `{$ref: "#/$defs/a"}` can't
 * be seen to mean the same as `{$ref: "#/definitions/a"}`.
 */
export function mergeDefinitions(root: JSONSchema, dereferencedPaths: DereferencedPaths): void {
  const schemas = schemasWithBoth(root).map(schema => ({
    schema,
    definitions: schema.definitions as Definitions,
    $defs: schema.$defs as Definitions,
  }))
  // All compared before any is changed: a definition can have both maps itself
  const isSame = compare(
    schemas.flatMap(({definitions, $defs}) =>
      Object.keys(definitions).flatMap(key => (hasOwn($defs, key) ? [[definitions[key], $defs[key]] as Pair] : [])),
    ),
  )
  const replacements = new Map<object, object>()
  for (const {schema, definitions, $defs} of schemas) {
    // (`$defs` first: a definition held under several names is named after the first)
    const merged: Definitions = {}
    for (const [key, definition] of Object.entries($defs)) {
      setOwn(merged, key, definition)
    }
    for (const [key, definition] of Object.entries(definitions)) {
      if (!hasOwn($defs, key)) {
        setOwn(merged, key, definition)
        continue
      }
      const current = $defs[key]
      if (isSame(definition, current)) {
        if (isObject(definition) && definition !== current && definition !== root) {
          replacements.set(definition, current as object)
        }
        continue
      }
      let n = 1
      while ([definitions, merged].some(_ => hasOwn(_, key + n))) {
        n++
      }
      setOwn(merged, key + n, definition)
      // An object or array is named after the path it was referenced by, not after its key
      const path = isObject(definition) ? dereferencedPaths.get(definition as JSONSchema) : undefined
      if (path !== undefined && justName(path) === key) {
        const alias = Object.keys($defs).find(_ => $defs[_] === definition)
        dereferencedPaths.set(definition as JSONSchema, alias === undefined ? path + n : `#/$defs/${alias}`)
      }
    }
    schema.$defs = merged as JSONSchema['$defs']
    delete schema.definitions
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

type Pair = [unknown, unknown]
interface Comparison {
  differs: boolean
  /** The comparisons that come out different if this one does */
  neededBy: Comparison[]
}

/**
 * Compares pairs of dereferenced schemas, which can lead back to themselves and to each other along any
 * number of paths. So each pair of nodes is compared once, whichever way it is reached; two nodes differ if
 * something they lead to does, and are the same otherwise.
 */
function compare(pairs: Pair[]): (a: unknown, b: unknown) => boolean {
  const comparisons = new Map<unknown, Map<unknown, Comparison>>()
  const pending: Array<{pair: Pair; neededBy?: Comparison}> = pairs.map(pair => ({pair}))
  const different: Comparison[] = []
  while (pending.length) {
    const {
      pair: [a, b],
      neededBy,
    } = pending.pop()!
    if (Object.is(a, b)) {
      continue
    }
    const ofA = comparisons.get(a) ?? new Map<unknown, Comparison>()
    comparisons.set(a, ofA)
    const known = ofA.get(b)
    const comparison: Comparison = known ?? {differs: false, neededBy: []}
    if (neededBy) {
      comparison.neededBy.push(neededBy)
    }
    if (known) {
      continue
    }
    ofA.set(b, comparison)
    if ((isPlainObject(a) && isPlainObject(b)) || (Array.isArray(a) && Array.isArray(b))) {
      const keys = Object.keys(a as object)
      if (keys.length === Object.keys(b as object).length && keys.every(key => hasOwn(b, key))) {
        for (const key of keys) {
          pending.push({pair: [(a as Definitions)[key], (b as Definitions)[key]], neededBy: comparison})
        }
        continue
      }
    } else if (isDeepStrictEqual(a, b)) {
      continue // not JSON: a date in a YAML file, say
    }
    different.push(comparison)
  }
  while (different.length) {
    const comparison = different.pop()!
    if (!comparison.differs) {
      comparison.differs = true
      different.push(...comparison.neededBy)
    }
  }
  return (a, b) => Object.is(a, b) || comparisons.get(a)?.get(b)?.differs === false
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
