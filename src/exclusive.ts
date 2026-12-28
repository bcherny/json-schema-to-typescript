import {DESCRIPTIVE_KEYWORDS} from './keywords'
import {findParts, hasName, hasOwnKeys, isClosedObject, membersOf} from './members'
import {requiredKeysOf} from './not'
import {Options} from './'
import {impliedTypes, namedTypes, typeOfValue} from './saidTypes'
import type {DereferencedPaths} from './resolver'
import {LinkedJSONSchema, markShared, Shared} from './types/JSONSchema'
import {allowsAnything, isShapeless} from './typesOfSchema'
import {hasDefault, hasOwn, isPlainObject, withParts} from './utils'

type Schema = LinkedJSONSchema

/** Longer lists than this are left as they are: every member would list what is in all the others */
const MAX_MEMBERS = 50
/** If the members would rule out more than this together, they only rule out what the others require */
const MAX_FOR_ALL = 50
/** And if that is still more than this, nothing */
const MAX_FOR_REQUIRED = 500

/** Everything that holds for a value of one member, as far as this reads it */
interface Facts {
  schemas: Schema[]
  required: Set<string>
}

/**
 * Says which properties a member of an `anyOf` or `oneOf` can't have, if another member does:
 *
 *     {oneOf: [
 *       {properties: {path: {type: 'string'}}, required: ['path'], additionalProperties: false},
 *       {properties: {git: {type: 'string'}}, required: ['git'], additionalProperties: false}
 *     ]}
 *     {path: string; git?: never} | {git: string; path?: never}
 *
 * TypeScript lets an object have the properties of any member of a union, so without `never` it allows both.
 *
 * An object can't have a property if:
 *
 * - the member is closed, and doesn't list it, or
 * - in a `oneOf`, the object would then also be valid for another member, whatever the value is: with `required: ['a']` in
 *   one and `required: ['b']` in the other, it can't have both. If the other says that `b` is a string, it can: `{a: 1, b: 2}`
 *   is only valid for the first.
 *
 * Returns the change, as the schemas have to be read before `applyNots` changes them.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.1.3
 */
export function readExclusions(
  rootSchema: Schema,
  schemas: Schema[],
  dereferencedPaths: DereferencedPaths,
  options: Options,
): (() => void) | undefined {
  if (!options.unknownAny) {
    // TypeScript finds the member by a property that is `never` in others, and doesn't compare the rest with each part of
    // an intersection then. An `any` in one of these would undo what the others say
    return undefined
  }

  const lists = schemas.flatMap(schema =>
    (['anyOf', 'oneOf'] as const).flatMap(keyword => {
      const members: unknown = schema[keyword]
      return Array.isArray(members) && members.length > 1 && members.length <= MAX_MEMBERS
        ? [{schema, keyword, members: members as Schema[]}]
        : []
    }),
  )
  // With a `default`, a property that a valid object doesn't have is there in its type
  const isDefaulted = options.removeOptionalIfDefaultExists ? findDefaults(schemas) : () => false
  const found = lists.flatMap(list => {
    const excluded = findExcluded(list.schema, list.members, list.keyword === 'oneOf', isDefaulted)
    return excluded ? [{...list, excluded}] : []
  })
  if (!found.length) {
    return undefined
  }

  const known = new Map<Schema, boolean>()
  const isWhole = (_: Schema) => isClosedObject(_, options, known)
  const parts = findParts(rootSchema, schemas, isWhole)
  const uses = new Map<unknown, number>()
  for (const schema of schemas) {
    ;[...membersOf(schema), schema.anyOf, schema.oneOf, schema.properties].forEach(_ =>
      uses.set(_, (uses.get(_) ?? 0) + 1),
    )
  }
  // (`customName` can only be asked later, so any member could have a name)
  const isOwn = (_: Schema) =>
    !options.customName &&
    !hasName(_) &&
    !dereferencedPaths.has(_) &&
    uses.get(_) === 1 &&
    (uses.get(_.properties) === 1 || !_.properties)
  const changes = found.map(({schema, keyword, members, excluded}) => {
    // (then the object itself says if it can have other keys)
    const isPart = isWhole(schema) || (parts.has(schema) && !hasName(schema)) || hasOwnKeys(schema)
    const canChange = uses.get(members) === 1 && !(members as {[Shared]?: true})[Shared]
    return () => {
      schema[keyword] = members.map((member, i) =>
        excluded[i].length && isObject(member, schema)
          ? without(member, excluded[i], isPart, canChange && isOwn(member))
          : member,
      )
      if (!canChange) {
        markShared(schema[keyword]!) // (as its members still are)
      }
    }
  })
  return () => changes.forEach(change => change())
}

/** The `member` without those `keys`. If it's also used elsewhere, or has a name, that is a new schema */
function without(member: Schema, keys: string[], isPart: boolean, isOwn: boolean): Schema {
  const properties = Object.fromEntries(keys.map(_ => [_, false])) as unknown as Schema['properties']
  if (isOwn && isPlainObject(member.properties)) {
    // (the same map, as it says where its schemas are written)
    Object.assign(member.properties!, properties)
    return member
  }
  if (isOwn && Object.keys(member).every(_ => _ === 'required' || _ === 'type' || DESCRIPTIVE_KEYWORDS.has(_))) {
    member.properties = properties
    if (isPart) {
      member.additionalProperties = false
    }
    return member
  }
  const others = {type: 'object', properties, additionalProperties: false} as unknown as Schema
  return {type: 'object', allOf: [member, others]} as Schema
}

/** The properties that each member rules out, or `undefined` if none does */
function findExcluded(
  schema: Schema,
  members: Schema[],
  isOneOf: boolean,
  isDefaulted: (schema: Schema, key: string) => boolean,
): string[][] | undefined {
  const around = [...allOfs(schema)]
  const own = members.map(_ => (isPlainObject(_) ? [...allOfs(_)] : []))
  const facts = own.map(_ => factsOf([...around, ..._]))
  const partsOf = members.map(_ => (isPlainObject(_) ? withParts(_) : []))
  const keys = partsOf.map(_ => [...new Set(_.flatMap(_ => [...Object.keys(propertiesOf(_)), ...requiredIn(_)]))])
  const canExclude = own.map(_ => [...around, ..._].every(_ => _.extends === undefined && _.tsType === undefined))

  const excluded = members.map((_, i) => {
    const found = new Set<string>()
    // (one that is closed and lists nothing is `{[k: string]: never}`)
    if (!own[i].length || !canExclude[i] || own[i].some(_ => isClosed(_) && !Object.keys(propertiesOf(_)).length)) {
      return []
    }
    members.forEach((other, j) => {
      if (i === j) {
        return
      }
      // (TypeScript then compares an object with only one of the two)
      let isTold: boolean | undefined
      // (only a property that the other requires can make the difference)
      const missing = isOneOf ? [...facts[j].required].filter(_ => !facts[i].required.has(_)) : []
      const canMakeValid = (key: string) =>
        isOneOf &&
        (missing.length
          ? missing.length === 1 && missing[0] === key
          : partsOf[j].some(_ => requiredIn(_).includes(key))) &&
        isValidWith(key, facts[i], other) &&
        // (then nothing is valid for this member alone, and a type for that wouldn't help)
        !isValidWith(undefined, facts[i], other)
      for (const key of keys[j]) {
        if (
          !found.has(key) &&
          !facts[i].required.has(key) && // (nothing would be valid for the member)
          !facts[i].schemas.some(_ => saysNever(_, key)) &&
          !around.some(_ => isClosedTo(_, key)) &&
          !isDefaulted(schema, key) &&
          (own[i].some(_ => isClosedTo(_, key))
            ? !partsOf[i].some(_ => propertyOf(_, key)) && !(isTold ??= isToldApart(facts[i], facts[j]))
            : canMakeValid(key))
        ) {
          found.add(key)
        }
      }
    })
    return [...found].sort()
  })

  if (count(excluded) <= MAX_FOR_ALL) {
    return count(excluded) ? excluded : undefined
  }
  const requiredByOthers = excluded.map((all, i) =>
    all.filter(key => facts.some((_, j) => i !== j && _.required.has(key))),
  )
  return count(requiredByOthers) && count(requiredByOthers) <= MAX_FOR_REQUIRED ? requiredByOthers : undefined
}

function count(lists: string[][]): number {
  return lists.reduce((all, _) => all + _.length, 0)
}

/** Whether the type of a `member` is an object. `required` alone is read as an object too */
function isObject(member: Schema, holder: Schema): boolean {
  const named = namedTypes(member) ?? namedTypes({...holder, anyOf: undefined, oneOf: undefined} as Schema)
  // (`& {a?: never}` would take the `null` out of one, and close one that says nothing)
  if (isShapeless(member) || member.nullable === true) {
    return false
  }
  const types = named ?? [...impliedTypes(member), ...(member.required && !member.allOf ? ['object'] : [])]
  return types.length > 0 && types.every(_ => _ === 'object')
}

/** `schema` and all in its `allOf`, at any depth */
function allOfs(schema: Schema): Set<Schema> {
  const all = new Set([schema])
  all.forEach(({allOf}) => (Array.isArray(allOf) ? allOf : []).filter(isPlainObject).forEach(_ => all.add(_)))
  return all
}

function factsOf(schemas: Schema[]): Facts {
  return {schemas, required: new Set(schemas.flatMap(requiredIn))}
}

function requiredIn({required}: Schema): string[] {
  return Array.isArray(required) ? required : []
}

function propertiesOf({properties}: Schema): Record<string, Schema> {
  return isPlainObject(properties) ? properties! : {}
}

function propertyOf(schema: Schema, key: string): Schema | undefined {
  return hasOwn(propertiesOf(schema), key) ? propertiesOf(schema)[key] : undefined
}

/** Finds out if a property has a `default` in a schema, or in one that this is a part of */
function findDefaults(schemas: Schema[]): (schema: Schema, key: string) => boolean {
  const heldBy = new Map<Schema, Schema[]>()
  for (const schema of schemas) {
    membersOf(schema).forEach(_ => heldBy.set(_, [...(heldBy.get(_) ?? []), schema]))
  }
  return (schema, key) => {
    const holders = new Set([schema])
    holders.forEach(one => heldBy.get(one)?.forEach(_ => holders.add(_)))
    return [...holders].some(_ => hasDefault(_, key))
  }
}

function saysNever(schema: Schema, key: string): boolean {
  return (
    (propertyOf(schema, key) as unknown) === false ||
    requiredKeysOf(schema.not).some(_ => _.length === 1 && _[0] === key)
  )
}

/** Whether an object can only have the properties that `schema` itself lists. (Not if only the option says so) */
function isClosed({additionalProperties, patternProperties}: Schema): boolean {
  return additionalProperties === false && patternProperties === undefined
}

function isClosedTo(schema: Schema, key: string): boolean {
  return isClosed(schema) && propertyOf(schema, key) === undefined
}

/** Whether a property that both require is one of some values in one, and one of other values in the other */
function isToldApart(one: Facts, other: Facts): boolean {
  return [...one.required].some(key => {
    if (!other.required.has(key)) {
      return false
    }
    const [values, others] = [one, other].map(({schemas}) =>
      schemas.map(_ => valuesOf(propertyOf(_, key))).find(_ => _ !== undefined),
    )
    return values !== undefined && others !== undefined && !values.some(_ => others.includes(_))
  })
}

function valuesOf(schema: unknown): unknown[] | undefined {
  if (!isPlainObject(schema)) {
    return undefined
  }
  const values: unknown = 'const' in (schema as Schema) ? [(schema as Schema).const] : (schema as Schema).enum
  return Array.isArray(values) && values.every(_ => _ === null || typeof _ !== 'object') ? values : undefined
}

/**
 * Whether every object that the `facts` hold for is also valid for `schema`, if it has the `key` (when given), whatever
 * that is. If this can't tell, it's `false`
 */
function isValidWith(
  key: string | undefined,
  facts: Facts,
  schema: unknown,
  known: Map<unknown, boolean> = new Map(),
): boolean {
  if (schema === true || facts.schemas.includes(schema as Schema)) {
    return true
  }
  if (!isPlainObject(schema) || known.has(schema)) {
    return known.get(schema) ?? false
  }
  known.set(schema, false) // (for one that leads to itself)
  const check = (_: unknown) => isValidWith(key, facts, _, known)
  const cantHave = (name: string) => name !== key && facts.schemas.some(_ => saysNever(_, name) || isClosedTo(_, name))
  const isValid = Object.entries(schema as Schema).every(([keyword, value]) => {
    switch (keyword) {
      case 'type':
        return [value].flat().includes('object')
      case 'required':
        return Array.isArray(value) && value.every(_ => _ === key || facts.required.has(_))
      case 'properties':
        return Object.entries(propertiesOf(schema as Schema)).every(
          ([name, one]) =>
            allowsAnything(one) || cantHave(name) || facts.schemas.some(_ => isWithin(propertyOf(_, name), one)),
        )
      case 'additionalProperties':
        return (
          value === true ||
          (value === false &&
            facts.schemas.some(
              _ =>
                isClosed(_) &&
                Object.keys(propertiesOf(_)).every(
                  name => hasOwn(propertiesOf(schema as Schema), name) || cantHave(name),
                ),
            ))
        )
      case 'allOf':
        return Array.isArray(value) && value.every(check)
      case 'anyOf':
        return Array.isArray(value) && value.some(check)
      default:
        return DESCRIPTIVE_KEYWORDS.has(keyword)
    }
  })
  known.set(schema, isValid)
  return isValid
}

/** Whether every value that is valid for `one` is also valid for `other`. If this can't tell, it's `false` */
function isWithin(one: unknown, other: unknown): boolean {
  if (one === other) {
    return true
  }
  if (!isPlainObject(one) || !isPlainObject(other) || 'nullable' in (one as Schema)) {
    return false
  }
  const values = valuesOf(one)
  return Object.entries(other as Schema).every(([keyword, value]) => {
    const own: unknown = (one as Schema)[keyword]
    const allowed: unknown[] = [value].flat()
    if (DESCRIPTIVE_KEYWORDS.has(keyword) || own === value) {
      return !ABOUT_THE_REST.has(keyword) || SAYS_WHICH_REST.every(_ => (one as Schema)[_] === (other as Schema)[_])
    }
    if (keyword === 'enum') {
      return values !== undefined && values.every(_ => allowed.includes(_))
    }
    if (keyword === 'type') {
      const types = own === undefined ? values?.map(typeOfValue) : [own].flat()
      return types !== undefined && types.length > 0 && types.every(_ => allowed.includes(_))
    }
    return false
  })
}

/** Keywords about what others in the same schema don't mention, and those others */
const ABOUT_THE_REST = new Set([
  'additionalProperties',
  'unevaluatedProperties',
  'items',
  'additionalItems',
  'unevaluatedItems',
  'contains',
])
const SAYS_WHICH_REST = ['properties', 'patternProperties', 'items', 'prefixItems', 'minContains']
