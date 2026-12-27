import {Options} from './'
import {LinkedJSONSchema, markShared, Shared} from './types/JSONSchema'
import {hasOwn, isPlainObject, isSchemaLike, traverse} from './utils'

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
 * Tells the members of an `allOf`, `anyOf` or `oneOf` what the schema around them says of the same value, where
 * TypeScript needs to see it in the member too:
 *
 * - `{properties: {a, b}, additionalProperties: false, anyOf: [{properties: {a: A}}, …]}`: a member that lists some of the
 *   properties doesn't allow others. As `{a: A; [k: string]: unknown}`, it would open the whole object.
 * - `{properties: {list: {type: 'array', items: I}}, anyOf: [{properties: {list: {type: 'array', minItems: 1}}}, …]}`: the
 *   member's list has the same items. TypeScript doesn't read `['x']` as a `[unknown, ...unknown[]] & 'x'[]`.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2
 */
export function completeMembers(rootSchema: LinkedJSONSchema, schemas: LinkedJSONSchema[], options: Options): void {
  const wholes = schemas.filter(_ => isPlainObject(_) && hasOwnKeys(_) && membersOf(_).length > 0)
  if (!wholes.length) {
    return
  }
  wholes.forEach(shareItems)
  const known = new Map<LinkedJSONSchema, boolean>()
  for (const part of findParts(rootSchema, schemas, _ => isClosedObject(_, options, known))) {
    if (isOwn(part) && isJustProperties(part)) {
      part.additionalProperties = false
    }
  }
}

/** Whether a schema is written in the place where it's used, and has no name */
function isOwn(schema: LinkedJSONSchema): boolean {
  return !schema[Shared] && !schema.title && !schema.$id
}

/** Whether `schema` lists properties, and says nothing of any others or of how many there are */
function isJustProperties(schema: LinkedJSONSchema): boolean {
  return (
    hasOwnKeys(schema) && Object.keys(schema.properties!).length > 0 && OTHER_KEYS.every(_ => schema[_] === undefined)
  )
}
const OTHER_KEYS = [
  ...['additionalProperties', 'patternProperties', 'unevaluatedProperties', 'propertyNames'],
  ...['minProperties', 'enum', 'const', 'extends', 'tsType'],
]

/** The type of all items of a list, also if the list is a definition (a `$ref` with other keywords is an `allOf` by now) */
function itemsOf(schema: LinkedJSONSchema): LinkedJSONSchema | undefined {
  const lists = isPlainObject(schema) ? [schema, ...(Array.isArray(schema.allOf) ? schema.allOf : [])] : []
  const list = lists.find(_ => isPlainObject(_) && _.type === 'array' && isPlainObject(_.items))
  return list?.items as LinkedJSONSchema | undefined
}

function shareItems(schema: LinkedJSONSchema): void {
  const members = new Set(membersOf(schema).filter(isOwn))
  for (const member of members) {
    membersOf(member)
      .filter(isOwn)
      .forEach(_ => members.add(_))
    for (const [key, list] of Object.entries(hasOwnKeys(member) ? member.properties! : {})) {
      const items = hasOwn(schema.properties!, key) && itemsOf(schema.properties![key])
      if (
        items &&
        isPlainObject(list) &&
        isOwn(list) &&
        list.type === 'array' &&
        Object.keys(list).every(_ => ['type', 'minItems', 'maxItems'].includes(_))
      ) {
        markShared(items)
        list.items = items
      }
    }
  }
}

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
