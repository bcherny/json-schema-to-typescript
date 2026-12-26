import {JSON_DATA_KEYWORDS, REFERENCE, SCHEMA_HOLDING_KEYWORDS, SchemaHolds} from './keywords'
import {LoadedDocument, decodeSegment, locationOf, splitRef, writtenRef} from './pointer'
import type {References} from './references'
import {isPlainObject} from './utils'

/*
 * `$ref` is a keyword only where a schema is expected. In instance data (the value of a `const`, an
 * `enum`, a `default` or `examples`) it is an ordinary property name: `{const: {$ref: '#/$defs/a'}}`
 * allows one value, the object `{"$ref": "#/$defs/a"}`.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.3.1 (`$ref`)
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-9.4.2 (references into anything but a schema)
 * @see https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.3 (`const`)
 *
 * But whatever dereferences here, $RefParser included, takes any object with a string under `$ref` for a
 * reference. So literal ones go by another key while that goes on, and get their own back after.
 */

/** Stands in for the `$ref` key of a literal one. (Not a symbol, to be there in a `structuredClone` too) */
const HIDDEN = 'json-schema-to-typescript: literal $ref'

type JSONObject = Record<string, unknown>
type Ref = JSONObject & ({$ref: string} | {[REFERENCE]: string})

/** A place in one of the documents, and the path of that document */
interface Place {
  node: unknown
  path?: string
}

interface Loaded {
  /** Each document by its location */
  roots: ReadonlyMap<string, unknown>
  /** What references to other files are relative to, if not to the document they are in */
  base: string | undefined
  references: References
}

/**
 * What a value is, going by the keyword or the reference that led to it. A `list` is an `enum`: an array
 * of data. What is under a keyword that isn't known to hold either schemas or data is `unknown`.
 */
type Holds = SchemaHolds | 'json' | 'list' | 'unknown'

/**
 * Hides the literal `$ref`s of these documents, in place. The first is the one being compiled.
 *
 * Whether something is data depends on what refers to it (`#/components/schemas/default` is a schema if a
 * `$ref` says so), so this follows the references. It hides nothing if there is one that it can't follow:
 * to a document that isn't loaded yet, say.
 *
 * @param references those that references.ts has put an id in place of
 * @param isRelativeToCwd what `$refOptions.dereference.externalReferenceResolution: 'root'` asks for
 * @returns whether there is anything to `restore`
 */
export function hideLiteralRefs(documents: LoadedDocument[], references: References, isRelativeToCwd = false): boolean {
  if (!documents.some(({root}) => mayHaveLiteralRefs(root))) {
    return false
  }
  const loaded: Loaded = {
    roots: new Map(documents.map(({root, path}) => [path === undefined ? '' : locationOf(path), root])),
    base: isRelativeToCwd ? `${process.cwd()}/` : undefined,
    references,
  }
  const literals = new Set<Ref>()
  const actual = new Set<Ref>()
  const seen = new Map<Holds, Set<unknown>>()
  // (a queue rather than recursion, because references lead anywhere, and as deep as they like)
  const queue: Array<{node: JSONObject; holds: Holds; path: string | undefined}> = []
  const add = (node: unknown, holds: Holds, path: string | undefined) => {
    if (isContainer(node)) {
      queue.push({node, holds, path})
    }
  }

  add(documents[0].root, 'schema', documents[0].path)
  for (const {node, holds, path} of queue) {
    const seenAsThis = seen.get(holds) ?? new Set()
    if (seenAsThis.has(node)) {
      continue
    }
    seen.set(holds, seenAsThis.add(node))

    if (isRef(node)) {
      if (holds === 'json') {
        literals.add(node)
      } else {
        // (also in place of a map or a list, which isn't standard but has always worked here)
        actual.add(node)
        const targets =
          REFERENCE in node
            ? references.leadingTo(node[REFERENCE] as string)
            : isNamedAnchor(node.$ref as string)
              ? [] // (it has been looked for, and isn't there)
              : [follow(node.$ref as string, path, loaded, actual)]
        for (const target of targets) {
          if (!target) {
            return false
          }
          add(target.node, holds === 'unknown' ? 'schema' : holds, target.path)
        }
      }
    }
    for (const key of Object.keys(node)) {
      // Under an unknown keyword, `default` may be a keyword or the name of something. So nothing in there is
      // hidden, or taken for a reference that counts. If it's a schema that matters, a `$ref` leads to it.
      if (holds !== 'unknown' || !JSON_DATA_KEYWORDS.has(key)) {
        add(node[key], holdsUnder(key, node, holds), path)
      }
    }
  }

  let hasHidden = false
  for (const node of literals) {
    // (one object can be in both places: a YAML alias)
    if (!actual.has(node)) {
      hasHidden = true
      if (!(REFERENCE in node)) {
        renameKey(node, '$ref', HIDDEN, writtenRef(node as {$ref: string}))
        continue
      }
      const {$ref, ...others} = references.written(node[REFERENCE] as string)
      if ($ref === undefined) {
        delete node[REFERENCE]
        Object.assign(node, others) // (nothing takes a `$dynamicRef` for a reference from here on)
      } else {
        renameKey(node, REFERENCE, HIDDEN, $ref)
      }
    }
  }
  return hasHidden
}

const HOLDS = new Map<string, Holds>([
  ...SCHEMA_HOLDING_KEYWORDS,
  ...[...JSON_DATA_KEYWORDS].map(keyword => [keyword, keyword === 'enum' ? 'list' : 'json'] as const),
])

/** What is under a key of a value, given what that value is */
function holdsUnder(key: string, node: JSONObject, holds: Holds): Holds {
  switch (holds) {
    case 'json':
    case 'list':
      return 'json'
    case 'unknown':
      return 'unknown'
    case 'schemaMap':
      return 'schema'
    default:
      return Array.isArray(node) ? 'schema' : (HOLDS.get(key) ?? 'unknown')
  }
}

/** Puts back what `hideLiteralRefs` hid, wherever in these it is by now, and in copies that were made of it */
export function restoreLiteralRefs(schemas: unknown[]): void {
  const seen = new Set<unknown>()
  const queue = [...schemas]
  for (const node of queue) {
    if (!isContainer(node) || seen.has(node)) {
      continue
    }
    seen.add(node)
    if (hasOwn(node, HIDDEN)) {
      renameKey(node, HIDDEN, '$ref', node[HIDDEN])
    }
    for (const key of Object.keys(node)) {
      queue.push(node[key])
    }
  }
}

/** In place, and without a change to the order of the keys: a literal type is printed in that order */
function renameKey(node: JSONObject, from: string, to: string, value: unknown): void {
  const entries = Object.entries(node)
  for (const [key] of entries) {
    delete node[key]
  }
  for (const [key, old] of entries) {
    const entry = key === from ? {key: to, value} : {key, value: old}
    // (not an assignment, which would set the prototype for a key called `__proto__`)
    Object.defineProperty(node, entry.key, {value: entry.value, writable: true, enumerable: true, configurable: true})
  }
}

/**
 * What a reference leads to, by the rules of $RefParser: through other references on the way there, which are
 * added to `passed`, and with a `/` in a key taken as is if need be. Undefined if that isn't loaded.
 */
function follow($ref: string, from: string | undefined, loaded: Loaded, passed: Set<Ref>, hops = 0): Place | undefined {
  const [file, pointer] = splitRef($ref)
  const path = file === '' ? from : locationOf(file, loaded.base ?? from)
  const location = path === undefined ? '' : locationOf(path)
  if (!loaded.roots.has(location) || (pointer !== '' && !pointer.startsWith('/')) || hops > 100) {
    return undefined
  }
  let place: Place | undefined = {node: loaded.roots.get(location), path}
  const keys = pointer.split('/').slice(1).map(decodeSegment)
  while (keys.length) {
    const node: unknown = place.node
    if (!isContainer(node)) {
      return undefined
    }
    if (isRef(node)) {
      passed.add(node)
    }
    let length = hasOwn(node, keys[0]) ? 1 : keys.length
    while (length > 1 && !hasOwn(node, keys.slice(0, length).join('/'))) {
      length--
    }
    const key = keys.slice(0, length).join('/')
    if (hasOwn(node, key)) {
      place = {node: node[key], path: place.path}
      keys.splice(0, length)
      continue
    }
    if (!isRef(node) || ++hops > 100) {
      return undefined
    }
    const id = node[REFERENCE]
    place =
      typeof id === 'string'
        ? loaded.references.leadingTo(id)[0]
        : follow(node.$ref as string, place.path, loaded, passed, hops)
    if (!place) {
      return undefined
    }
  }
  return place
}

function isNamedAnchor($ref: string): boolean {
  return /^#[^/]/.test($ref)
}

/** Whether there is an object with a `$ref` under a key like `const`. Rare, and this is quicker than to follow references */
function mayHaveLiteralRefs(document: unknown): boolean {
  const seen = {data: new Set<unknown>(), other: new Set<unknown>()}
  function visit(node: unknown, isData: boolean): boolean {
    const visited = isData ? seen.data : seen.other
    if (!isContainer(node) || visited.has(node)) {
      return false
    }
    visited.add(node)
    return (
      (isData && isRef(node)) ||
      Object.keys(node).some(key => visit(node[key], isData || (!Array.isArray(node) && JSON_DATA_KEYWORDS.has(key))))
    )
  }
  return visit(document, false)
}

function isContainer(value: unknown): value is JSONObject {
  return Array.isArray(value) || isPlainObject(value)
}

function isRef(node: JSONObject): node is Ref {
  return (typeof node.$ref === 'string' && node.$ref !== '') || typeof node[REFERENCE] === 'string'
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}
