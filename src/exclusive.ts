import {DESCRIPTIVE_KEYWORDS} from './keywords'
import {type KeyTemplate, keysOfPattern, matchesKey} from './keyPatterns'
import {hasOwnKeys, membersOf} from './members'
import {requiredKeysOf} from './not'
import {Options} from './'
import {typeOfValue} from './saidTypes'
import {Excluded, LinkedJSONSchema, Origin} from './types/JSONSchema'
import {allowsAnything, isShapeless} from './typesOfSchema'
import {formatTypeOf, hasOwn, isPlainObject, withParts} from './utils'

type Schema = LinkedJSONSchema

/** Longer lists than this are left as they are: every member would list what is in all the others */
const MAX_MEMBERS = 50
/** If the members would rule out more than this together, they only rule out one that each of the others requires */
const MAX_FOR_ALL = 50
/** And if that is still more than this, in all places that have the same list, nothing */
const MAX_IN_ALL = 500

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
 * Returns the changes, as the schemas have to be read before `applyNots` changes them. They only note the keys, as
 * `Excluded`, for the parser to add: the schemas are the ones that `customName` gets.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.1.3
 */
export function readExclusions(schemas: Schema[], options: Options): (() => void)[] {
  if (!options.unknownAny) {
    // TypeScript finds the member by a property that is `never` in others, and doesn't compare the rest with each part of
    // an intersection then. An `any` in one of these would undo what the others say
    return []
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
  const isDefaulted = options.removeOptionalIfDefaultExists ? findDefaults(findHolders(schemas)) : () => false
  const idOf = numberer()
  const keyOf = ({keyword, members}: (typeof lists)[number]) => [keyword, ...members.map(idOf)].join()
  // (copies of a definition have the very same list, and get one type)
  const timesUsed = new Map<string, number>()
  new Map(lists.map(_ => [_.members, keyOf(_)])).forEach(key => timesUsed.set(key, (timesUsed.get(key) ?? 0) + 1))
  const known = new Map<string, Members>()
  const results = new Map<string, string[][] | undefined>()
  return lists.map(list => {
    const {schema, members, keyword} = list
    const listKey = keyOf(list)
    // (that is one type, and it has to be the same in each document that refers to it)
    const times = schema[Origin] ? 1 : timesUsed.get(listKey)!
    // (a list of the same members, in a schema that says nothing else of the properties, has the same result)
    const saysMore =
      options.removeOptionalIfDefaultExists ||
      Object.keys(schema).some(_ => _ !== keyword && _ !== 'type' && !isDescriptive(_))
    const key = [saysMore ? idOf(schema) : '', times, listKey].join(':')
    if (!results.has(key)) {
      if (!known.has(listKey)) {
        known.set(listKey, readMembers(members, options))
      }
      results.set(key, findExcluded(schema, known.get(listKey)!, keyword === 'oneOf', isDefaulted, times, options))
    }
    const excluded = results.get(key)
    return () => {
      if (excluded) {
        const byMember = new Map(members.map((member, i) => [member, excluded[i]]))
        schema[Excluded] = {...schema[Excluded], [keyword]: byMember}
      }
    }
  })
}

/** What the members of a list say, wherever it is used */
interface Members {
  members: Schema[]
  /** Each with all in its `allOf` */
  own: Schema[][]
  /** Each with all that it is made of */
  parts: Schema[][]
  /** The keys that each of them mentions */
  keys: string[][]
  canExclude: boolean[]
}

function readMembers(members: Schema[], options: Options): Members {
  const own = members.map(_ => (isPlainObject(_) ? [...allOfs(_)] : []))
  const parts = members.map(_ => (isPlainObject(_) ? withParts(_) : []))
  return {
    members,
    own,
    parts,
    keys: parts.map(_ => [...new Set(_.flatMap(_ => [...Object.keys(propertiesOf(_)), ...requiredIn(_)]))]),
    canExclude: own.map(
      _ => _.length > 0 && _.every(_ => hasNoTypedRest(_) && canRead(_, options) && !hasNoKeys(_, options)),
    ),
  }
}

/** The properties that each member rules out, or `undefined` if none does */
function findExcluded(
  schema: Schema,
  {members, own, parts, keys, canExclude}: Members,
  isOneOf: boolean,
  isDefaulted: (schema: Schema, key: string) => boolean,
  timesUsed: number,
  options: Options,
): string[][] | undefined {
  const around = [...allOfs(schema)]
  if (!around.every(_ => canRead(_, options))) {
    return undefined
  }
  const facts = own.map(_ => factsOf([...around, ..._]))
  /** `undefined` if there are more than `max` */
  const find = (max: number, isShort = false): string[][] | undefined => {
    let left = max
    const excluded: string[][] = []
    for (let i = 0; i < members.length; i++) {
      const found = canExclude[i] ? excludedBy(i, left, isShort) : new Set<string>()
      left -= found.size
      if (left < 0) {
        return undefined
      }
      excluded.push([...found].sort())
    }
    return excluded
  }

  const excludedBy = (i: number, max: number, isShort: boolean): Set<string> => {
    const found = new Set<string>()
    const typed = own[i].flatMap(typedKeys)
    for (let j = 0; j < members.length; j++) {
      if (i === j) {
        continue
      }
      // (TypeScript then compares an object with only one of the two)
      let isTold: boolean | undefined
      // (only a property that the other requires can make the difference)
      const missing = isOneOf ? [...facts[j].required].filter(_ => !facts[i].required.has(_)) : []
      const canMakeValid = (key: string) =>
        isOneOf &&
        (missing.length
          ? missing.length === 1 && missing[0] === key
          : parts[j].some(_ => requiredIn(_).includes(key))) &&
        isValidWith(key, facts[i], members[j], options) &&
        // (then nothing is valid for this member alone, and a type for that wouldn't help)
        !isValidWith(undefined, facts[i], members[j], options)
      if (isShort && [...found].some(_ => facts[j].required.has(_))) {
        continue // (one is enough to keep an object from being valid for both)
      }
      for (const key of isShort ? keys[j].filter(_ => facts[j].required.has(_)) : keys[j]) {
        if (
          !found.has(key) &&
          !(key in {}) && // (every object has a `constructor`, which isn't `undefined`)
          !facts[i].required.has(key) && // (nothing would be valid for the member)
          !facts[i].schemas.some(_ => saysNever(_, key)) &&
          !around.some(_ => isClosedTo(_, key)) &&
          !isDefaulted(schema, key) &&
          !typed.some(_ => matchesKey(_, key)) &&
          (own[i].some(_ => isClosedTo(_, key))
            ? !parts[i].some(_ => propertyOf(_, key)) && !(isTold ??= isToldApart(facts[i], facts[j]))
            : canMakeValid(key))
        ) {
          found.add(key)
          if (found.size > max) {
            return found
          }
          if (isShort) {
            break
          }
        }
      }
    }
    return found
  }

  const excluded = find(Math.min(MAX_FOR_ALL, MAX_IN_ALL / timesUsed)) ?? find(MAX_IN_ALL / timesUsed, true)
  return excluded?.some(_ => _.length) ? excluded : undefined
}

/**
 * Whether no type is given as text, and none comes from `extends`. (It could be `any`, which undoes what others say, next to
 * a `never`)
 */
function canRead(schema: Schema, options: Options): boolean {
  const isText = (_: Schema) => _.tsType !== undefined || formatTypeOf(_, options) !== undefined
  return (
    schema.extends === undefined &&
    schema.tsType === undefined &&
    Object.values(propertiesOf(schema)).every(_ => !isPlainObject(_) || !withParts(_).some(isText))
  )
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
