import {carryDefaults} from './defaults'
import {DESCRIPTIVE_KEYWORDS} from './keywords'
import {findParts, hasName, hasOwnKeys, isClosedObject, membersOf} from './members'
import {allowsAnything} from './typesOfSchema'
import {Options} from './'
import {LinkedJSONSchema, Shared} from './types/JSONSchema'
import {hasDefault, hasOwn, isPlainObject, unwrapType} from './utils'

/** `not: {required: ['a', 'b', 'c']}` is a union of three */
const MAX_TOGETHER = 3

/** TypeScript works out every combination of the unions in an intersection, and fails if there are too many */
const MAX_COMBINATIONS = 500

/**
 * Says what each `not` means with other keywords, as far as TypeScript can express it, and removes the `not`:
 *
 * - `{not: {required: ['a']}}` is an object without an `a`: `{properties: {a: false}}`.
 * - `{not: {required: ['a', 'b']}}` is one without an `a` or without a `b`: an `anyOf` of these.
 * - `{type: ['string', 'null'], not: {type: 'null'}}` is `{type: 'string'}`, and the same for `enum`.
 * - `{not: {}}` allows nothing. This one stays, and is `never` (see `typesOfSchema`).
 *
 * It runs before the normalizer's rules, so that a `not` is read as it was written.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.1.4
 */
export function applyNots(rootSchema: LinkedJSONSchema, schemas: LinkedJSONSchema[], options: Options): void {
  if (!schemas.some(_ => isPlainObject(_) && 'not' in _)) {
    return
  }

  // Read them all before changing anything, as a `not` can lead to a schema with a `not` of its own
  const known = new Map<LinkedJSONSchema, boolean>()
  const isClosed = (schema: LinkedJSONSchema) => isClosedObject(schema, options, known)
  const parts = findParts(rootSchema, schemas, isClosed)
  for (const part of findParts(rootSchema, schemas, hasOwnKeys)) {
    if (!hasName(part)) {
      parts.add(part)
    }
  }
  const bases = new Set(schemas.flatMap(_ => _.extends as LinkedJSONSchema | LinkedJSONSchema[]))
  const exclusions = new Map<LinkedJSONSchema, string[][]>()
  for (const schema of schemas) {
    if (!bases.has(schema)) {
      exclusions.set(schema, excludedKeys(schema))
    }
  }
  if (options.removeOptionalIfDefaultExists) {
    // With a `default` for `a`, a valid `{b: 1}` is read as one that has both `a` and `b`
    for (const schema of schemas) {
      for (const one of withOwnNots(schema)) {
        const lists = exclusions.get(one) ?? []
        exclusions.set(
          one,
          lists.filter(_ => _.length === 1 || !_.some(key => hasDefault(schema, key))),
        )
      }
    }
  }
  const {withoutUnions, withoutAny} = findTooMany(schemas, exclusions)
  const changes = schemas.flatMap(schema => withoutTypesAndValues(schema) ?? [])
  const nothing = new Set(schemas.filter(_ => allowsAnything(_.not)))
  const mapUsers = new Map<unknown, number>()
  schemas.forEach(({properties}) => mapUsers.set(properties, (mapUsers.get(properties) ?? 0) + 1))
  for (const schema of schemas) {
    const excluded = (exclusions.get(schema) ?? []).filter(_ => _.length === 1 || !withoutUnions.has(schema))
    if (excluded.length && !withoutAny.has(schema)) {
      const isMapShared = mapUsers.get(schema.properties)! > 1
      changes.push(excludeKeys(schema, excluded, parts.has(schema) || isClosed(schema), isMapShared))
    }
  }

  changes.forEach(change => change())
  for (const schema of schemas) {
    if (nothing.has(schema)) {
      schema.not = {}
    } else {
      delete schema.not
    }
  }
}

/** A member of an `allOf` that has only a `not`, which is as good as one on the schema itself */
function isOwnNot(member: LinkedJSONSchema): boolean {
  return (
    isPlainObject(member) &&
    !member[Shared] &&
    requiredKeysOf(member.not).length > 0 &&
    Object.keys(member).every(_ => _ === 'not' || _ === '$comment')
  )
}

function withOwnNots(schema: LinkedJSONSchema): LinkedJSONSchema[] {
  return [schema, ...(Array.isArray(schema.allOf) ? schema.allOf.filter(isOwnNot) : [])]
}

/** The properties that an object can't have, or can't have all of: `[['a'], ['b', 'c']]` */
function excludedKeys(schema: LinkedJSONSchema): string[][] {
  const {additionalProperties, allOf, patternProperties, properties, required, type, unevaluatedProperties} = schema
  if (
    schema.tsType !== undefined ||
    schema.extends !== undefined ||
    schema.enum !== undefined ||
    'const' in schema ||
    (type !== undefined && type !== 'object') ||
    (allOf !== undefined && !Array.isArray(allOf))
  ) {
    return []
  }
  const given: unknown[] = Array.isArray(required) ? required : []
  // (an object that is closed doesn't have any others anyway)
  const canHave = (key: string) =>
    additionalProperties !== false || patternProperties !== undefined || hasOwn(properties ?? {}, key)
  // (`unevaluatedProperties` is for the keys that no `anyOf` here has, so it doesn't go with a new one)
  const max = unevaluatedProperties === undefined ? MAX_TOGETHER : properties ? 1 : 0
  return (
    [schema, ...(allOf ?? []).filter(isOwnNot)]
      // A value of another type is valid for `required`, and so not for `not`. If that names the type, it isn't
      .flatMap(({not}) => (type === 'object' || !namesObject(not) ? requiredKeysOf(not) : []))
      .map(keys => [...new Set(keys)].filter(_ => !given.includes(_)))
      .filter(keys => keys.length > 0 && keys.length <= max && keys.every(canHave))
  )
}

/** The keys that `{required: […]}` with nothing else requires. An `anyOf` of these is a list for each */
export function requiredKeysOf(schema: unknown): string[][] {
  if (!isPlainObject(schema)) {
    return []
  }
  const {type, required, properties, anyOf, ...others} = schema as LinkedJSONSchema
  if (
    (type !== undefined && type !== 'object') ||
    !Object.values(properties ?? {}).every(allowsAnything) ||
    !Object.keys(others).every(_ => DESCRIPTIVE_KEYWORDS.has(_))
  ) {
    return []
  }
  if (Array.isArray(anyOf) && required === undefined) {
    // (one in another is rare, and could be a cycle)
    const lists = anyOf.map(_ => (isPlainObject(_) && 'anyOf' in _ ? [] : requiredKeysOf(_)))
    return lists.every(_ => _.length) ? lists.flat() : []
  }
  const isList = Array.isArray(required) && required.length > 0 && required.every(_ => typeof _ === 'string')
  return isList && anyOf === undefined ? [required] : []
}

/** For what `requiredKeysOf` reads */
function namesObject(schema: LinkedJSONSchema['not']): boolean {
  return [schema, ...(Array.isArray(schema?.anyOf) ? schema.anyOf : [])].some(_ => _?.type !== undefined)
}

/** The schemas that together, through `allOf`, `anyOf` and `oneOf`, would be too many combinations */
function findTooMany(schemas: LinkedJSONSchema[], exclusions: ReadonlyMap<LinkedJSONSchema, string[][]>) {
  const withoutUnions = new Set<LinkedJSONSchema>()
  const withoutAny = new Set<LinkedJSONSchema>()
  for (const schema of schemas) {
    const together = new Set([schema])
    const branches: LinkedJSONSchema[] = []
    let combinations = 1
    for (const one of together) {
      exclusions.get(one)?.forEach(_ => (combinations *= _.length))
      for (const members of [one.anyOf, one.oneOf]) {
        if (Array.isArray(members) && members.length) {
          combinations *= members.length
          branches.push(...members.filter(_ => exclusions.get(_)?.length))
        }
      }
      if (Array.isArray(one.allOf)) {
        one.allOf.filter(_ => isPlainObject(_) && !isOwnNot(_)).forEach(_ => together.add(_))
      }
    }
    if (combinations > MAX_COMBINATIONS) {
      ;[...together].flatMap(withOwnNots).forEach(_ => withoutUnions.add(_))
      branches.forEach(_ => withoutAny.add(_))
    }
  }
  return {withoutUnions, withoutAny}
}

/** Prepares the change that leaves the keys out of `schema`. One that `isPart` of an object doesn't open it to others */
function excludeKeys(schema: LinkedJSONSchema, excluded: string[][], isPart: boolean, isMapShared: boolean) {
  const without = (keys: string[], isOpen: boolean) =>
    ({
      type: 'object',
      properties: Object.fromEntries(keys.map(_ => [_, false])),
      additionalProperties: isOpen,
    }) as unknown as LinkedJSONSchema
  const single = excluded.filter(_ => _.length === 1).flat()
  const unions = excluded.filter(_ => _.length > 1)

  return () => {
    const allOf = schema.allOf?.filter(_ => !isOwnNot(_)) ?? []
    const isBare = !hasOwnKeys(schema) && schema.type === undefined && schema.additionalProperties === undefined
    const isEmpty = !hasOwnKeys(schema) && schema.type === 'object' && membersOf({...schema, allOf}).length === 0
    if (hasOwnKeys(schema) || isEmpty) {
      // (the same map if possible, as it says where its schemas are written)
      const properties = isMapShared || !schema.properties ? {...schema.properties} : schema.properties
      if (schema.properties && isMapShared) {
        carryDefaults(properties, schema.properties)
      }
      schema.properties = Object.assign(properties, without(single, false).properties)
    } else if (single.length) {
      allOf.push(without(single, !isPart))
    }
    const isOpen = !isPart && !hasOwnKeys(schema)
    allOf.push(...unions.map(keys => ({anyOf: keys.map(_ => without([_], isOpen))}) as LinkedJSONSchema))
    schema.type = 'object'
    if (isBare && schema.patternProperties === undefined) {
      schema.additionalProperties = true // (whatever the option says of objects: it didn't name the type)
    }
    schema.allOf = allOf
    if (!allOf.length) {
      delete schema.allOf
    }
  }
}

/** Takes out of the `type` or the `enum` what `not` lists */
function withoutTypesAndValues(schema: LinkedJSONSchema): (() => void) | undefined {
  const {type} = schema
  const not = schema.not as Record<string, unknown> | undefined
  if (not === undefined || !isPlainObject(not) || schema.tsType !== undefined || 'tsEnumNames' in schema) {
    return
  }
  const [only, ...others] = Object.keys(not).filter(_ => !DESCRIPTIVE_KEYWORDS.has(_))
  if (others.length) {
    return
  }
  const excluded: unknown[] = only === 'const' ? [not.const] : [not[only]].flat()
  if (only === 'type' && Array.isArray(type)) {
    // (`1.5` is a number but not an integer)
    const left = type.filter(_ => !excluded.includes(_) && !(_ === 'integer' && excluded.includes('number')))
    return left.length ? () => (schema.type = unwrapType(left)) : undefined
  }
  if ((only === 'const' || only === 'enum') && Array.isArray(schema.enum)) {
    const left = schema.enum.filter(_ => !excluded.includes(_))
    return left.length ? () => (schema.enum = left) : undefined
  }
}
