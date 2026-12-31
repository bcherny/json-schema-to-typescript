import {Options} from './'
import {typeName} from './names'
import type {DereferencedPaths} from './resolver'
import {isBoolean, LinkedJSONSchema, Shared} from './types/JSONSchema'
import {isPlainObject, isSchemaLike, traverse} from './utils'

/** All schemas in the document, each once */
export function collectSchemas(rootSchema: LinkedJSONSchema): LinkedJSONSchema[] {
  const schemas: LinkedJSONSchema[] = []
  traverse(rootSchema, (schema, _key, parent) => {
    if (isSchemaLike(schema, parent)) {
      schemas.push(schema)
    }
  })
  return schemas
}

/**
 * Closes the unnamed members of an `allOf`, `anyOf` or `oneOf` that are part of a closed object:
 *
 *     {properties: {a, b}, additionalProperties: false, anyOf: [{properties: {a: A}}, …]}
 *
 * The object has no other keys, so a member that lists some of them doesn't need to allow others. As
 * `{a: A; [k: string]: unknown}`, it would open the whole object.
 *
 * Returns the changes: `before` the normalizer's rules, but after `applyNots`, which has to read the schemas as they are
 * and adds closed members of its own. And `after` the rules, as `customName` gets normalized schemas.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.3
 */
export function closeMembers(
  rootSchema: LinkedJSONSchema,
  schemas: LinkedJSONSchema[],
  dereferencedPaths: DereferencedPaths,
  options: Options,
): {before?(): void; after?(): void} {
  if (!options.additionalProperties || !schemas.some(_ => _.additionalProperties === false)) {
    return {} // (they all are, or none is)
  }
  const known = new Map<LinkedJSONSchema, boolean>()
  const isClosed = (_: LinkedJSONSchema) => isClosedObject(_, options, known)
  const onlyInClosed = findParts(rootSchema, schemas, isClosed)
  // (a type with a name is also there for others to use, so it and all in it stay as they are)
  const unnamed = new Set<LinkedJSONSchema>()
  const unnamedIn = (schema: LinkedJSONSchema) =>
    membersOf(schema).filter(_ => onlyInClosed.has(_) && !hasName(_) && !dereferencedPaths.has(_))
  schemas.filter(isClosed).forEach(_ => unnamedIn(_).forEach(member => unnamed.add(member)))
  const inside = new Map<LinkedJSONSchema, LinkedJSONSchema[]>()
  for (const member of unnamed) {
    // (what is in one that is closed itself is closed whatever its name)
    inside.set(member, isClosed(member) ? [] : unnamedIn(member))
    unnamedIn(member).forEach(_ => unnamed.add(_))
  }
  const toClose = [...unnamed].filter(isJustProperties)
  if (!options.customName) {
    return {before: () => toClose.forEach(_ => (_.additionalProperties = false))}
  }
  return {after: () => closeUnlessNamed(rootSchema, toClose, inside, options)}
}

/**
 * Closes the members `toClose`, but none that `customName` gives a name once it's closed, and none that is `inside` one. If
 * a rule made another schema of a member, that stays open: too wide a type, but not a wrong one.
 */
function closeUnlessNamed(
  rootSchema: LinkedJSONSchema,
  toClose: LinkedJSONSchema[],
  inside: Map<LinkedJSONSchema, LinkedJSONSchema[]>,
  options: Options,
): void {
  const left = new Set(collectSchemas(rootSchema)) // (rules can drop a member, or put a copy in its place)
  const closed = toClose.filter(_ => _.additionalProperties === true) // (a rule may have changed it)
  closed.forEach(_ => (_.additionalProperties = false))
  const open = new Set([...inside.keys()].filter(_ => left.has(_) && typeName(options.customName?.(_, undefined))))
  for (const schema of open) {
    inside.get(schema)?.forEach(_ => open.add(_))
  }
  closed.filter(_ => open.has(_)).forEach(_ => (_.additionalProperties = true))
}

/** Whether the type of `schema` can have a name. (The normalizer hasn't renamed draft 4's `id` yet) */
export function hasName(schema: LinkedJSONSchema): boolean {
  return Boolean(schema[Shared] || schema.title || schema.$id || schema.id)
}

/** Whether `schema` lists properties, and says nothing of any others or of how many there are */
function isJustProperties(schema: LinkedJSONSchema): boolean {
  return (
    hasOwnKeys(schema) &&
    Object.keys(schema.properties!).length > 0 &&
    ABOUT_OTHER_KEYS.every(_ => schema[_] === undefined)
  )
}
const ABOUT_OTHER_KEYS = [
  ...['additionalProperties', 'patternProperties', 'unevaluatedProperties', 'propertyNames'],
  ...['minProperties', 'enum', 'const', 'extends', 'tsType'],
]

function hasMembers(schema: LinkedJSONSchema | null | undefined): boolean {
  return Boolean(schema?.allOf || schema?.anyOf || schema?.oneOf)
}

export function membersOf(schema: LinkedJSONSchema): LinkedJSONSchema[] {
  if (!hasMembers(schema)) {
    return []
  }
  const {allOf, anyOf, oneOf} = schema
  return [allOf, anyOf, oneOf].flatMap(_ => (Array.isArray(_) ? _ : [])).filter(isPlainObject)
}

/**
 * The members of an `allOf`, `anyOf` or `oneOf`, at any depth, that are only ever used in a schema that `isWhole`. (A
 * definition can also be used by itself.)
 */
export function findParts(
  rootSchema: LinkedJSONSchema,
  schemas: LinkedJSONSchema[],
  isWhole: (schema: LinkedJSONSchema) => boolean,
): Set<LinkedJSONSchema> {
  const parts = new Set(schemas.filter(isWhole).flatMap(membersOf))
  for (const part of parts) {
    membersOf(part).forEach(_ => parts.add(_))
  }
  if (!parts.size) {
    return parts
  }
  const members = new Set(schemas.flatMap(membersOf))
  const alone = new Set<LinkedJSONSchema>()
  const add = (schema: LinkedJSONSchema) => {
    if (parts.has(schema) || hasMembers(schema)) {
      alone.add(schema) // (any other makes no difference, and that is most of them)
    }
  }
  add(rootSchema)
  schemas.forEach(_ => members.has(_) || add(_))
  for (const schema of schemas) {
    for (const key of Object.keys(schema)) {
      const value = schema[key]
      if (typeof value === 'object' && value !== null && !HOLDS_PARTS.has(key)) {
        add(value)
        for (const key of Object.keys(value)) {
          add(value[key])
        }
      }
    }
  }
  for (const schema of alone) {
    if (isPlainObject(schema) && !isWhole(schema)) {
      membersOf(schema).forEach(_ => alone.add(_))
    }
  }
  return new Set([...parts].filter(_ => !alone.has(_)))
}

const HOLDS_PARTS = new Set(['definitions', '$defs', 'allOf', 'anyOf', 'oneOf'])

/** Whether `schema` has an interface of its own, which says if an object can have other keys */
export function hasOwnKeys({type, properties}: LinkedJSONSchema): boolean {
  return (type === undefined || type === 'object') && isPlainObject(properties)
}

/** Whether an object can only have the keys that `schema` lists */
export function isClosedObject(
  schema: LinkedJSONSchema,
  options: Options,
  known: Map<LinkedJSONSchema, boolean>,
): boolean {
  if (!isPlainObject(schema)) {
    return false
  }
  if (!known.has(schema)) {
    known.set(schema, false) // (for one that leads to itself)
    const {additionalProperties, allOf, anyOf, oneOf} = schema
    const isClosed = (_: LinkedJSONSchema) => isClosedObject(_, options, known)
    known.set(
      schema,
      additionalProperties === false ||
        (additionalProperties === undefined && options.additionalProperties === false && hasOwnKeys(schema)) ||
        (Array.isArray(allOf) && allOf.some(isClosed)) ||
        (Array.isArray(anyOf) && anyOf.length > 0 && anyOf.every(isClosed)) ||
        (Array.isArray(oneOf) && oneOf.length > 0 && oneOf.every(isClosed)),
    )
  }
  return known.get(schema)!
}

// In-place applicators that evaluate keys the emitted type never reflects (`then`/`else` only
// ever apply through an `if`; `not` contributes nothing). Not KEYWORDS rows: half of them have
// none, and a row changes what `traverse` visits.
const UNEMITTED_APPLICATORS = ['if', 'dependentSchemas', '$dynamicRef', '$recursiveRef'] as const
// In-place applicators emitted as an intersection with the object's own interface: a member's
// keys satisfy that intersection whether or not the interface is closed, as long as the member
// itself emits what it evaluates (one made of `if`/`then` alone parses as `{}` and is dropped).
export const INTERSECTED_APPLICATORS = ['allOf', 'anyOf', 'oneOf'] as const

export function emitsWhatItEvaluates(schema: LinkedJSONSchema | boolean, seen = new Set<LinkedJSONSchema>()): boolean {
  // a boolean schema evaluates no keys; a schema met again is a dereferenced cycle or already passed
  if (isBoolean(schema) || seen.has(schema)) {
    return true
  }
  seen.add(schema)
  return (
    !UNEMITTED_APPLICATORS.some(key => key in schema) &&
    INTERSECTED_APPLICATORS.every(
      key => !Array.isArray(schema[key]) || schema[key].every(member => emitsWhatItEvaluates(member, seen)),
    )
  )
}
