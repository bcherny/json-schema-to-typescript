import {Options} from './'
import type {DereferencedPaths} from './resolver'
import {LinkedJSONSchema, Shared} from './types/JSONSchema'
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
 * Returns the change, if any, as `applyNots` has to read the schemas before it, and adds closed members of its own.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.3
 */
export function closeMembers(
  rootSchema: LinkedJSONSchema,
  schemas: LinkedJSONSchema[],
  dereferencedPaths: DereferencedPaths,
  options: Options,
): (() => void) | undefined {
  if (!options.additionalProperties || !schemas.some(_ => _.additionalProperties === false)) {
    return // (they all are, or none is)
  }
  const known = new Map<LinkedJSONSchema, boolean>()
  const isClosed = (_: LinkedJSONSchema) => isClosedObject(_, options, known)
  const onlyInClosed = findParts(rootSchema, schemas, isClosed)
  // (a type with a name is also there for others to use, so it and all in it stay as they are)
  const parts = new Set(schemas.filter(isClosed))
  const toClose = new Set<LinkedJSONSchema>()
  for (const part of parts) {
    for (const member of membersOf(part).filter(
      _ => onlyInClosed.has(_) && !hasName(_, options) && !dereferencedPaths.has(_),
    )) {
      parts.add(member)
      if (isJustProperties(member)) {
        toClose.add(member)
      }
    }
  }
  return () => toClose.forEach(_ => (_.additionalProperties = false))
}

/**
 * Whether the type of a member can have a name. The normalizer hasn't run yet: draft 4's `id` is still there, and
 * `customName` gets a copy with the defaults that it otherwise sees.
 */
export function hasName(schema: LinkedJSONSchema, options: Options): boolean {
  if (schema[Shared] || schema.title || schema.$id || schema.id) {
    return true
  }
  const {customName, additionalProperties} = options
  const required = Array.isArray(schema.required) ? schema.required : []
  return Boolean(customName?.({additionalProperties, ...schema, required} as LinkedJSONSchema, undefined))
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

export function membersOf({allOf, anyOf, oneOf}: LinkedJSONSchema): LinkedJSONSchema[] {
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
  const members = new Set(schemas.flatMap(membersOf))
  const alone = new Set([rootSchema, ...schemas.filter(_ => !members.has(_))])
  for (const {
    definitions: _definitions,
    $defs: _$defs,
    allOf: _allOf,
    anyOf: _anyOf,
    oneOf: _oneOf,
    ...rest
  } of schemas) {
    for (const value of Object.values(rest).filter(_ => typeof _ === 'object' && _ !== null)) {
      ;[value, ...Object.values(value)].forEach(_ => alone.add(_))
    }
  }
  for (const schema of alone) {
    if (isPlainObject(schema) && !isWhole(schema)) {
      membersOf(schema).forEach(_ => alone.add(_))
    }
  }
  const parts = new Set(schemas.filter(isWhole).flatMap(membersOf))
  for (const part of parts) {
    membersOf(part).forEach(_ => parts.add(_))
  }
  return new Set([...parts].filter(_ => !alone.has(_)))
}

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
        [anyOf, oneOf].some(_ => Array.isArray(_) && _.length > 0 && _.every(isClosed)),
    )
  }
  return known.get(schema)!
}
