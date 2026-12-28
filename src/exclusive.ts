import {DESCRIPTIVE_KEYWORDS} from './keywords'
import {type KeyTemplate, keysOfPattern, matchesKey} from './keyPatterns'
import {findParts, hasName, hasOwnKeys, isClosedObject, membersOf} from './members'
import {requiredKeysOf} from './not'
import {Options} from './'
import {impliedTypes, namedTypes, typeOfValue} from './saidTypes'
import type {DereferencedPaths} from './resolver'
import {Added, LinkedJSONSchema, markShared, Shared} from './types/JSONSchema'
import {allowsAnything, isShapeless} from './typesOfSchema'
import {hasOwn, isPlainObject, withParts} from './utils'

type Schema = LinkedJSONSchema

/** Longer lists than this are left as they are: every member would list what is in all the others */
const MAX_MEMBERS = 50
/** If the members would rule out more than this together, they only rule out what the others require */
const MAX_FOR_ALL = 50
/** And if that is still more than this, in all places that have the same list, nothing */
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
  const holdersOf = findHolders(schemas)
  // With a `default`, a property that a valid object doesn't have is there in its type
  const isDefaulted = options.removeOptionalIfDefaultExists ? findDefaults(holdersOf) : () => false
  const idOf = numberer()
  const keyOf = ({keyword, members}: (typeof lists)[number]) => [keyword, ...members.map(idOf)].join()
  // (copies of a definition have the very same list, and get one type)
  const timesUsed = new Map<string, number>()
  new Map(lists.map(_ => [_.members, keyOf(_)])).forEach(key => timesUsed.set(key, (timesUsed.get(key) ?? 0) + 1))
  const results = new Map<string, string[][] | undefined>()
  const found = lists.flatMap(list => {
    // (a list of the same members, in a schema that says nothing else, has the same result)
    const saysMore =
      options.removeOptionalIfDefaultExists ||
      Object.keys(list.schema).some(_ => _ !== list.keyword && !isDescriptive(_))
    const key = `${saysMore ? idOf(list.schema) : ''}:${keyOf(list)}`
    if (!results.has(key)) {
      const {schema, members, keyword} = list
      results.set(
        key,
        findExcluded(schema, members, keyword === 'oneOf', isDefaulted, timesUsed.get(keyOf(list))!, options),
      )
    }
    const excluded = results.get(key)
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
        excluded[i].length && isObject(member, holdersOf(schema))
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
  if (isOwn && Object.keys(member).every(_ => _ === 'required' || _ === 'type' || isDescriptive(_))) {
    member.properties = properties
    if (isPart || member.type === undefined) {
      member.additionalProperties = !isPart // (whatever the option says of objects, if it didn't name the type)
    }
    return member
  }
  const others = {type: 'object', properties, additionalProperties: false, [Added]: true} as unknown as Schema
  return {type: 'object', allOf: [member, others], [Added]: member} as Schema
}

/** The properties that each member rules out, or `undefined` if none does */
function findExcluded(
  schema: Schema,
  members: Schema[],
  isOneOf: boolean,
  isDefaulted: (schema: Schema, key: string) => boolean,
  timesUsed: number,
  options: Options,
): string[][] | undefined {
  const around = [...allOfs(schema)]
  const own = members.map(_ => (isPlainObject(_) ? [...allOfs(_)] : []))
  const facts = own.map(_ => factsOf([...around, ..._]))
  const partsOf = members.map(_ => (isPlainObject(_) ? withParts(_) : []))
  const keys = partsOf.map(_ => [...new Set(_.flatMap(_ => [...Object.keys(propertiesOf(_)), ...requiredIn(_)]))])
  const canExclude = own.map(
    _ => _.every(hasNoTypedRest) && [...around, ..._].every(_ => _.extends === undefined && hasNoTsType(_)),
  )

  const excluded = members.map((_, i) => {
    const found = new Set<string>()
    if (!own[i].length || !canExclude[i] || own[i].some(_ => hasNoKeys(_, options))) {
      return []
    }
    const typed = own[i].flatMap(typedKeys)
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
        isValidWith(key, facts[i], other, options) &&
        // (then nothing is valid for this member alone, and a type for that wouldn't help)
        !isValidWith(undefined, facts[i], other, options)
      for (const key of keys[j]) {
        if (
          !found.has(key) &&
          !(key in {}) && // (every object has a `constructor`, which isn't `undefined`)
          !facts[i].required.has(key) && // (nothing would be valid for the member)
          !facts[i].schemas.some(_ => saysNever(_, key)) &&
          !around.some(_ => isClosedTo(_, key)) &&
          !isDefaulted(schema, key) &&
          !typed.some(_ => matchesKey(_, key)) &&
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

  if (count(excluded) <= MAX_FOR_ALL && count(excluded) * timesUsed <= MAX_FOR_REQUIRED) {
    return count(excluded) ? excluded : undefined
  }
  const requiredByOthers = excluded.map((all, i) =>
    all.filter(key => facts.some((_, j) => i !== j && _.required.has(key))),
  )
  return count(requiredByOthers) && count(requiredByOthers) * timesUsed <= MAX_FOR_REQUIRED
    ? requiredByOthers
    : undefined
}

/** Whether no type is given as text. (It could be `any`, which undoes what others say, next to a `never`) */
function hasNoTsType(schema: Schema): boolean {
  return [schema, ...Object.values(propertiesOf(schema))].every(_ => !isPlainObject(_) || _.tsType === undefined)
}

/** Whether other properties don't have a type of their own. (With a `never`, that would also be `undefined`) */
function hasNoTypedRest({additionalProperties, unevaluatedProperties}: Schema): boolean {
  return !hasType(additionalProperties) && !hasType(unevaluatedProperties)
}

/** The keys that get a type from `patternProperties`, for which the same goes */
function typedKeys({patternProperties}: Schema): KeyTemplate[] {
  return Object.entries(patternProperties ?? {}).flatMap(([pattern, _]) =>
    hasType(_) ? keysOfPattern(pattern).keys : [],
  )
}

function hasType(schema: unknown): boolean {
  return isPlainObject(schema) && !isShapeless(schema as Schema)
}

/** Gives each value a number of its own */
function numberer(): (value: unknown) => number {
  const ids = new Map<unknown, number>()
  return value => {
    if (!ids.has(value)) {
      ids.set(value, ids.size)
    }
    return ids.get(value)!
  }
}

function count(lists: string[][]): number {
  return lists.reduce((all, _) => all + _.length, 0)
}

/** Whether the type of a `member` is an object. `required` alone is read as an object too, if none of the `holders` says else */
function isObject(member: Schema, holders: Schema[]): boolean {
  // (`& {a?: never}` would take the `null` out of one, and close one that says nothing)
  if (isShapeless(member) || member.nullable === true || withParts(member).some(allowsAnyMember)) {
    return false
  }
  const types = holders.flatMap(_ => [_.type ?? [], _.nullable === true ? 'null' : []].flat(2))
  // (one without a `type` in a list of its own can be anything that the holders allow)
  const own = member.type === undefined ? [member.anyOf, member.oneOf].flat() : []
  if (own.some(_ => isPlainObject(_) && _!.type === undefined) && types.some(_ => _ !== 'object')) {
    return false
  }
  const named = namedTypes(member)
  if (named) {
    return named.length > 0 && named.every(_ => _ === 'object')
  }
  const implied = [...impliedTypes(member), ...types]
  const isRequired = member.required !== undefined && member.allOf === undefined
  return (implied.length > 0 || isRequired) && implied.every(_ => _ === 'object')
}

/** Whether a member of its `anyOf` or `oneOf` allows anything, which makes the type `unknown` */
function allowsAnyMember({anyOf, oneOf}: Schema): boolean {
  return [anyOf, oneOf].some(_ => Array.isArray(_) && _.some(one => !isPlainObject(one) || isShapeless(one)))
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

function requiredIn(schema: Schema): string[] {
  const {minProperties, required} = schema
  const keys = Object.keys(propertiesOf(schema))
  // (a closed object with as many properties as it can have has all of them)
  if (typeof minProperties === 'number' && isClosed(schema) && keys.length > 0 && minProperties >= keys.length) {
    return keys
  }
  return Array.isArray(required) ? required : []
}

function propertiesOf({properties}: Schema): Record<string, Schema> {
  return isPlainObject(properties) ? properties! : {}
}

function propertyOf(schema: Schema, key: string): Schema | undefined {
  return hasOwn(propertiesOf(schema), key) ? propertiesOf(schema)[key] : undefined
}

/** Finds a schema and all that it is a member of, at any depth */
function findHolders(schemas: Schema[]): (schema: Schema) => Schema[] {
  const heldBy = new Map<Schema, Schema[]>()
  for (const schema of schemas) {
    for (const member of membersOf(schema)) {
      const holders = heldBy.get(member)
      if (holders) {
        holders.push(schema)
      } else {
        heldBy.set(member, [schema])
      }
    }
  }
  const known = new Map<Schema, Schema[]>()
  return schema => {
    if (!known.has(schema)) {
      const all = new Set([schema])
      all.forEach(one => heldBy.get(one)?.forEach(_ => all.add(_)))
      known.set(schema, [...all])
    }
    return known.get(schema)!
  }
}

/** Finds out if a property has a `default` in a schema, or in one that this is a part of */
function findDefaults(holdersOf: (schema: Schema) => Schema[]): (schema: Schema, key: string) => boolean {
  const known = new Map<Schema, Set<string>>()
  const defaultsOf = (schema: Schema) => {
    const all = new Set(holdersOf(schema))
    all.forEach(one => membersOf(one).forEach(_ => all.add(_)))
    return new Set(
      [...all].flatMap(_ =>
        Object.entries(propertiesOf(_)).flatMap(([key, one]) => (isPlainObject(one) && 'default' in one ? [key] : [])),
      ),
    )
  }
  return (schema, key) => {
    if (!known.has(schema)) {
      known.set(schema, defaultsOf(schema))
    }
    return known.get(schema)!.has(key)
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

/** Whether the type is `{[k: string]: never}` */
function hasNoKeys(schema: Schema, options: Options): boolean {
  const {additionalProperties, unevaluatedProperties} = schema
  return (
    !Object.keys(propertiesOf(schema)).length &&
    (isClosed(schema) ||
      unevaluatedProperties === false ||
      (options.additionalProperties === false &&
        additionalProperties === undefined &&
        (hasOwnKeys(schema) || (schema.type === 'object' && !requiredIn(schema).length))))
  )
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
  options: Options,
  known: Map<unknown, boolean> = new Map(),
): boolean {
  if (schema === true || facts.schemas.includes(schema as Schema)) {
    return true
  }
  if (!isPlainObject(schema) || known.has(schema)) {
    return known.get(schema) ?? false
  }
  known.set(schema, false) // (for one that leads to itself)
  const check = (_: unknown) => isValidWith(key, facts, _, options, known)
  const cantHave = (name: string) => name !== key && facts.schemas.some(_ => saysNever(_, name) || isClosedTo(_, name))
  const hasNoOthers = () =>
    facts.schemas.some(
      _ =>
        isClosed(_) &&
        Object.keys(propertiesOf(_)).every(name => hasOwn(propertiesOf(schema as Schema), name) || cantHave(name)),
    )
  const {additionalProperties, type} = schema as Schema
  const isClosedByOption =
    options.additionalProperties === false &&
    additionalProperties === undefined &&
    (type === 'object' || hasOwnKeys(schema as Schema))
  if (isClosedByOption && !hasNoOthers()) {
    return false
  }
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
        return value === true || (value === false && hasNoOthers())
      case 'allOf':
        return Array.isArray(value) && value.every(check)
      case 'anyOf':
        return Array.isArray(value) && value.some(check)
      default:
        return isDescriptive(keyword)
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
    if (isDescriptive(keyword) || (own === value && !keyword.startsWith('unevaluated'))) {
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

/** Whether a keyword says nothing about which values are valid */
function isDescriptive(keyword: string): boolean {
  return keyword === 'default' || DESCRIPTIVE_KEYWORDS.has(keyword)
}

/** Keywords about what others in the same schema don't mention, and those others */
const ABOUT_THE_REST = new Set(['additionalProperties', 'items', 'additionalItems', 'contains'])
const SAYS_WHICH_REST = ['properties', 'patternProperties', 'items', 'prefixItems', 'minContains']
