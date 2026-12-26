import {JSON_DATA_KEYWORDS, SCHEMA_HOLDING_KEYWORDS, SchemaHolds} from './keywords'
import {LoadedDocument, decodeSegment, locationOf, splitRef, writtenRef} from './pointer'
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
 * reference. So literal ones hold something else there while that goes on, and get their string back after.
 */

/** Stands in for the string under a literal `$ref`. (A key, not a symbol, to be there in a `structuredClone` too) */
const HIDDEN = 'json-schema-to-typescript: literal $ref'

type JSONObject = Record<string, unknown>

/** What a value is, going by the keyword or the reference that led to it. A `list` is an `enum`: an array of data */
type Holds = SchemaHolds | 'json' | 'list'

/**
 * Hides the literal `$ref`s of these documents, in place. The first is the one being compiled.
 *
 * Whether something is data depends on what refers to it (`#/components/schemas/default` is a schema if a
 * `$ref` says so), so this follows the references, and leaves alone what it never gets to. Hides nothing if
 * there is a reference that it can't follow, unless `isComplete` says that these are all the documents.
 *
 * @returns whether there is anything to `restore`
 */
export function hideLiteralRefs(documents: LoadedDocument[], isComplete: boolean): boolean {
  if (!documents.some(({root}) => mayHaveLiteralRefs(root))) {
    return false
  }
  const roots = new Map(documents.map(({root, path}) => [path === undefined ? '' : locationOf(path), root]))
  const literals = new Set<JSONObject & {$ref: unknown}>()
  const actual = new Set<JSONObject>()
  const seen = new Map<Holds, Set<unknown>>()
  // (a queue rather than recursion, because references lead anywhere and as deep as they like)
  const queue: Array<{node: unknown; holds: Holds; path: string | undefined}> = []
  const add = (node: unknown, holds: Holds, path: string | undefined) => {
    if (isContainer(node)) {
      queue.push({node, holds, path})
    }
  }
  const addKeywords = (schema: JSONObject, path: string | undefined) => {
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      add(schema[keyword], holds, path)
    }
    for (const keyword of JSON_DATA_KEYWORDS) {
      add(schema[keyword], keyword === 'enum' ? 'list' : 'json', path)
    }
  }

  add(documents[0].root, 'schema', documents[0].path)
  for (const {node, holds, path} of queue) {
    const seenAsThis = seen.get(holds) ?? new Set()
    if (seenAsThis.has(node)) {
      continue
    }
    seen.set(holds, seenAsThis.add(node))

    const object = node as JSONObject
    if (isRef(object)) {
      if (holds === 'json') {
        literals.add(object)
      } else {
        // (also in place of a map or a list, which isn't standard but has always worked here)
        actual.add(object)
        const target = follow(object.$ref, path, roots)
        if (target) {
          add(target.node, holds, target.path)
        } else if (!isComplete && !isNamedAnchor(object.$ref)) {
          return false
        }
      }
    }
    if (holds === 'json' || holds === 'list') {
      Object.values(object).forEach(_ => add(_, 'json', path))
    } else if (holds === 'schemaMap' || Array.isArray(node)) {
      Object.values(object).forEach(_ => add(_, 'schema', path))
    } else {
      addKeywords(object, path)
    }
  }

  let hasHidden = false
  for (const node of literals) {
    // (one object can be in both places: a YAML alias)
    if (!actual.has(node)) {
      node.$ref = {[HIDDEN]: writtenRef(node as {$ref: string})}
      hasHidden = true
    }
  }
  return hasHidden
}

/** Puts back what `hideLiteralRefs` hid, wherever it is by now, and in copies that were made of it */
export function restoreLiteralRefs(schema: unknown): void {
  const seen = new Set<unknown>()
  const queue = [schema]
  for (const node of queue) {
    if (!isContainer(node) || seen.has(node)) {
      continue
    }
    seen.add(node)
    const hidden = isPlainObject(node.$ref) ? (node.$ref as JSONObject)[HIDDEN] : undefined
    if (typeof hidden === 'string') {
      node.$ref = hidden
    }
    queue.push(...Object.values(node).filter(isContainer))
  }
}

/** What a reference leads to, through any other references on the way there. Undefined if that isn't in `roots` */
function follow(
  $ref: string,
  from: string | undefined,
  roots: ReadonlyMap<string, unknown>,
  hops = 0,
): {node: unknown; path: string | undefined} | undefined {
  const [file, pointer] = splitRef($ref)
  const path = file === '' ? from : locationOf(file, from)
  const location = path === undefined ? '' : locationOf(path)
  if (!roots.has(location) || (pointer !== '' && !pointer.startsWith('/')) || hops > 100) {
    return undefined
  }
  let place: {node: unknown; path: string | undefined} = {node: roots.get(location), path}
  for (const segment of pointer.split('/').slice(1)) {
    const key = decodeSegment(segment)
    while (isContainer(place.node) && !hasOwn(place.node, key) && isRef(place.node)) {
      const next = follow(place.node.$ref, place.path, roots, ++hops)
      if (!next) {
        return undefined
      }
      place = next
    }
    if (!isContainer(place.node) || !hasOwn(place.node, key)) {
      return undefined
    }
    place = {node: place.node[key], path: place.path}
  }
  return place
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

function isRef(node: JSONObject): node is JSONObject & {$ref: string} {
  return typeof node.$ref === 'string' && node.$ref !== ''
}

function isNamedAnchor($ref: string): boolean {
  return /^#[^/]/.test($ref)
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}
