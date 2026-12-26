import {isDeepStrictEqual} from 'util'
import {SCHEMA_HOLDING_KEYWORDS} from './keywords'
import type {DereferencedPaths} from './resolver'
import {unescapeSegment} from './pointer'
import {JSONSchema} from './types/JSONSchema'
import {hasOwn, isPlainObject, justName, setOwn} from './utils'

type Definitions = Record<string, unknown>

/**
 * Draft 2019-09 renamed `definitions` to `$defs`, but no draft forbids having both, and a schema
 * moving from one to the other does (https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.4).
 * Merges the two into `$defs`, in every schema that has both. Of a name they define differently, `$defs`
 * keeps it, as the current keyword, and the one in `definitions` gets a number.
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
  for (const {schema, definitions, $defs} of schemas) {
    const rest = Object.keys(definitions).filter(key => !hasOwn($defs, key) || !isSame(definitions[key], $defs[key]))
    delete schema.definitions
    if (!rest.length && Object.keys(definitions).length === Object.keys($defs).length) {
      schema.$defs = definitions as JSONSchema['$defs'] // the same map twice
      continue
    }
    const merged: Definitions = {}
    const names = new Map<unknown, string>()
    // (`$defs` first: a definition held under several names is named after the first)
    for (const [key, definition] of Object.entries($defs)) {
      setOwn(merged, key, definition)
      if (!names.has(definition)) {
        names.set(definition, key)
      }
    }
    for (const key of rest) {
      const definition = definitions[key]
      if (!hasOwn($defs, key)) {
        setOwn(merged, key, definition)
        continue
      }
      let n = 1
      while (hasOwn(definitions, key + n) || hasOwn(merged, key + n)) {
        n++
      }
      setOwn(merged, key + n, definition)
      // An object or array is named after the path it was referenced by, not after its key
      const path = isObject(definition) ? dereferencedPaths.get(definition as JSONSchema) : undefined
      if (path !== undefined && unescapeSegment(justName(path)) === key) {
        const name = names.get(definition) ?? key + n
        dereferencedPaths.set(definition as JSONSchema, `#/$defs/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`)
      }
    }
    schema.$defs = merged as JSONSchema['$defs']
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
    if (isPlainObject(schema.definitions) && schema.$defs !== undefined) {
      if (isPlainObject(schema.$defs)) {
        found.push(schema)
      } else {
        delete schema.$defs // `[]`, say, which is how PHP writes an empty object: it defines nothing
      }
    }
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      const held: unknown = schema[keyword]
      if (Array.isArray(held) || (holds === 'schemaMap' && isPlainObject(held))) {
        // (no spread: a schema can hold more than a call can have arguments)
        Object.values(held as object).forEach(_ => pending.push(_))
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
      comparison.neededBy.forEach(_ => different.push(_))
    }
  }
  return (a, b) => Object.is(a, b) || comparisons.get(a)?.get(b)?.differs === false
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}
