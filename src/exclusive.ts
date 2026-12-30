import {DESCRIPTIVE_KEYWORDS} from './keywords'
import {ANYTHING, type KeyTemplate, keysOfPattern, matchesKey} from './keyPatterns'
import {hasOwnKeys} from './members'
import {requiredKeysOf} from './not'
import {Options} from './'
import {typeOfValue} from './saidTypes'
import {Excluded, LinkedJSONSchema} from './types/JSONSchema'
import {allowsAnything, isShapeless} from './typesOfSchema'
import {formatTypeOf, hasOwn, isPlainObject, withParts} from './utils'

type Schema = LinkedJSONSchema

/** Longer lists than this are left as they are: every member would list what is in all the others */
const MAX_MEMBERS = 50
/** If the members would rule out more than this together, they only rule out one that each of the others requires */
const MAX_FOR_ALL = 50
/** And if that is still more than this, nothing. (It doesn't depend on the rest of the document: others may refer to it) */
const MAX_FOR_SHORT = 100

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
  // With `unknownAny: false`, there are `any`s. TypeScript finds the member by a property that is `never` in others, and
  // doesn't compare the rest with each part of an intersection then, so an `any` in one would undo what the others say.
  // With a `default`, a property that a valid object doesn't have is there in its type, also if another document says so
  if (!options.unknownAny || options.removeOptionalIfDefaultExists) {
    return []
  }

  const idOf = numberer()
  const known = new Map<unknown, Member>()
  const read = (member: unknown): Member => {
    if (!known.has(member)) {
      known.set(member, readMember(member, options))
    }
    return known.get(member)!
  }
  const results = new Map<string, string[][] | undefined>()
  return schemas.flatMap(schema =>
    (['anyOf', 'oneOf'] as const).flatMap(keyword => {
      const members: unknown = schema[keyword]
      if (!Array.isArray(members) || members.length < 2 || members.length > MAX_MEMBERS) {
        return []
      }
      // (a list of the same members, in a schema that says nothing else of the properties, has the same result)
      const saysMore = Object.keys(schema).some(_ => _ !== keyword && _ !== 'type' && !isDescriptive(_))
      const key = [saysMore ? idOf(schema) : '', keyword, ...members.map(idOf)].join()
      if (!results.has(key)) {
        results.set(key, findExcluded(schema, members.map(read), keyword === 'oneOf', options))
      }
      const excluded = results.get(key)
      if (!excluded) {
        return []
      }
      const byMember = new Map(members.map((member: Schema, i) => [member, excluded[i]]))
      return [() => (schema[Excluded] = {...schema[Excluded], [keyword]: byMember})]
    }),
  )
}

/** What a member of a list says, wherever it is used */
interface Member {
  schema: unknown
  /** It, and all in its `allOf` */
  own: Schema[]
  /** The properties that it lists, in any part */
  listed: ReadonlySet<string>
  /** The keys that any part requires */
  required: ReadonlySet<string>
  /** Both */
  keys: ReadonlySet<string>
  /** For each part that is closed, what that lists */
  closed: ReadonlySet<string>[]
  /** The keys that a pattern gives a type */
  typed: KeyTemplate[]
  canExclude: boolean
}

function readMember(schema: unknown, options: Options): Member {
  const own = isPlainObject(schema) ? [...allOfs(schema as Schema)] : []
  const parts = isPlainObject(schema) ? withParts(schema as Schema) : []
  const listed = new Set(parts.flatMap(_ => Object.keys(propertiesOf(_))))
  const required = new Set(parts.flatMap(requiredIn))
  return {
    schema,
    own,
    listed,
    required,
    keys: new Set([...listed, ...required]),
    closed: own.filter(isClosed).map(_ => new Set(Object.keys(propertiesOf(_)))),
    typed: own.flatMap(_ => typedKeys(_, options)),
    canExclude:
      own.length > 0 &&
      parts.every(_ => _.tsType === undefined) &&
      own.every(_ => hasNoTypedRest(_, options) && canRead(_, options) && !hasNoKeys(_, options)),
  }
}

/** The properties that each member rules out, or `undefined` if none does */
function findExcluded(schema: Schema, members: Member[], isOneOf: boolean, options: Options): string[][] | undefined {
  const around = [...allOfs(schema)]
  if (!members.some(_ => _.canExclude) || !around.every(_ => canRead(_, options))) {
    return undefined
  }
  const facts = members.map(_ => factsOf([...around, ..._.own]))

  const excludedBy = (i: number, max: number, isShort: boolean): Set<string> => {
    const found = new Set<string>()
    const {closed, listed, typed} = members[i]
    members.forEach((other, j) => {
      // (one key is enough to keep an object from being valid for both)
      if (i === j || found.size > max || (isShort && [...found].some(_ => facts[j].required.has(_)))) {
        return
      }
      // (TypeScript then compares an object with only one of the two)
      let isTold: boolean | undefined
      const isClosedOut = (key: string) =>
        !listed.has(key) && closed.some(_ => !_.has(key)) && !(isTold ??= isToldApart(facts[i], facts[j]))
      // (only a property that the other requires can make the difference)
      const missing = isOneOf ? [...facts[j].required].filter(_ => !facts[i].required.has(_)) : []
      const canMakeValid = (key: string) =>
        isOneOf &&
        (missing.length ? missing.length === 1 && missing[0] === key : other.required.has(key)) &&
        !closed.some(_ => !_.has(key)) &&
        isValidWith(key, facts[i], other.schema, options) &&
        // (then nothing is valid for this member alone, and a type for that wouldn't help)
        !isValidWith(undefined, facts[i], other.schema, options)
      // (one that isn't closed only rules out what makes the object valid for the other)
      for (const key of isShort ? facts[j].required : closed.length ? other.keys : isOneOf ? other.required : []) {
        if (
          !found.has(key) &&
          !facts[i].required.has(key) && // (nothing would be valid for the member)
          (isClosedOut(key) || canMakeValid(key)) &&
          !(key in {}) && // (every object has a `constructor`, which isn't `undefined`)
          !facts[i].schemas.some(_ => saysNever(_, key)) &&
          !around.some(_ => isClosedTo(_, key)) &&
          !typed.some(_ => matchesKey(_, key))
        ) {
          found.add(key)
          if (isShort || found.size > max) {
            return
          }
        }
      }
    })
    return found
  }

  /** `undefined` if there are more than `max` */
  const find = (max: number, isShort: boolean): string[][] | undefined => {
    let left = max
    const excluded: string[][] = []
    for (let i = 0; i < members.length; i++) {
      const found = members[i].canExclude ? excludedBy(i, left, isShort) : new Set<string>()
      left -= found.size
      if (left < 0) {
        return undefined
      }
      excluded.push([...found].sort())
    }
    return excluded
  }

  const excluded = find(MAX_FOR_ALL, false) ?? find(MAX_FOR_SHORT, true)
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
function hasNoTypedRest({additionalProperties, unevaluatedProperties}: Schema, options: Options): boolean {
  return !hasType(additionalProperties, options) && !hasType(unevaluatedProperties, options)
}

/** The keys that get a type from `patternProperties`, for which the same goes */
function typedKeys({additionalProperties, patternProperties}: Schema, options: Options): KeyTemplate[] {
  return Object.entries(patternProperties ?? {}).flatMap(([pattern, _]) => {
    const {keys, isExact} = keysOfPattern(pattern)
    // (if TypeScript can't tell which keys match, all of them may get the type: see `typeOfOtherKeys`)
    return !hasType(_, options) ? [] : isExact || additionalProperties !== undefined ? keys : [[ANYTHING]]
  })
}

function hasType(schema: unknown, options: Options): boolean {
  if (!isPlainObject(schema)) {
    return false
  }
  // (the normalizer makes a string of one with a `format` that has a type, and `applyNots` an object of a `not`)
  const {not} = schema as Schema
  return !isShapeless(schema as Schema) || not !== undefined || formatTypeOf(schema as Schema, options) !== undefined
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
  return Array.isArray(required) ? required.map(String) : [] // (YAML can have a number)
}

function propertiesOf({properties}: Schema): Record<string, Schema> {
  return isPlainObject(properties) ? properties! : {}
}

function propertyOf(schema: Schema, key: string): Schema | undefined {
  return hasOwn(propertiesOf(schema), key) ? propertiesOf(schema)[key] : undefined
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
  const {unevaluatedProperties} = schema
  return (
    !Object.keys(propertiesOf(schema)).length &&
    (isClosed(schema) ||
      unevaluatedProperties === false ||
      (isClosedByOption(schema, options) && (hasOwnKeys(schema) || !requiredIn(schema).length)))
  )
}

function isClosedByOption(schema: Schema, options: Options): boolean {
  const {additionalProperties, type} = schema
  return (
    options.additionalProperties === false &&
    additionalProperties === undefined &&
    ([type].flat().includes('object') || hasOwnKeys(schema))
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
  if (isClosedByOption(schema as Schema, options) && !hasNoOthers()) {
    return false
  }
  const isValid = Object.entries(schema as Schema).every(([keyword, value]) => {
    switch (keyword) {
      case 'type':
        return [value].flat().includes('object')
      case 'required':
        return Array.isArray(value) && value.map(String).every(_ => _ === key || facts.required.has(_))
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
