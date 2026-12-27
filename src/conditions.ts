import {DESCRIPTIVE_KEYWORDS, STRUCTURAL_KEYWORDS} from './keywords'
import {findParts, isClosedObject, membersOf} from './members'
import {requiredKeysOf} from './not'
import {Options} from './'
import {saidTypes, typeOfValue} from './saidTypes'
import {LinkedJSONSchema} from './types/JSONSchema'
import {isShapeless} from './typesOfSchema'
import {hasDefault, hasOwn, isPlainObject} from './utils'

type Schema = LinkedJSONSchema

/** What a property can be: one of the values that its schema lists, or, if it doesn't list them, `PRESENT`. Or `ABSENT` */
type State = string | number | boolean | null | typeof PRESENT | typeof ABSENT
const PRESENT: unique symbol = Symbol('PRESENT')
const ABSENT: unique symbol = Symbol('ABSENT')

/** TypeScript works out every combination of the unions in an intersection, and gets slow if there are many */
const MAX_COMBINATIONS = 100

/** The properties that an object has to have in some states of another property, and those that it can't have */
interface Case {
  states: State[]
  required: string[]
  excluded: string[]
  /** The schemas of properties that no other schema says anything of */
  properties: [name: string, schema: Schema][]
}

interface Demands {
  required: Set<string>
  excluded: Set<string>
  properties: Map<string, Set<Schema>>
}

/** The cases for all states of one property */
interface Union {
  key: string
  isReadOnly: boolean
  cases: Case[]
}

/**
 * Reads which properties the `then` and `else` of a schema require, or rule out, for each value of another property:
 *
 *     {
 *       properties: {by: {enum: ['email', 'post', 'fax']}, to: {type: 'string'}},
 *       required: ['by'],
 *       if: {properties: {by: {const: 'email'}}},
 *       then: {required: ['to']}
 *     }
 *     ({by: 'email'; to: unknown} | {by: 'post' | 'fax'}) & {by: 'email' | 'post' | 'fax'; to?: string}
 *
 * That is all it reads. The members of the union only say which properties there are, not what is in them, because
 * `unknown` and `never` are the only types that TypeScript can intersect with any other as JSON Schema would. A
 * `string & Date` fits nothing, and `{a: string; [k: string]: unknown}` would open a closed object. What else a `then` says
 * is left out: the type is wider than the schema there, and never wrong.
 *
 * Returns the change, as the schemas have to be read before `applyNots` changes them.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2
 */
export function readConditions(rootSchema: Schema, schemas: Schema[], options: Options): (() => void) | undefined {
  const conditional = new Set(schemas.filter(_ => _.if !== undefined))
  if (!conditional.size) {
    return undefined
  }
  const bases = new Set(schemas.flatMap(_ => _.extends as Schema | Schema[]))
  const known = new Map<Schema, boolean>()
  const isClosed = (_: Schema) => isClosedObject(_, options, known)
  const parts = findParts(rootSchema, schemas, isClosed)
  const isAlone = findAlone(schemas, bases)
  const unions = new Map<Schema, Union[]>()
  for (const schema of schemas) {
    const own = [schema, ...listOf(schema.allOf)].filter(_ => conditional.has(_))
    // (an interface can't extend a union)
    if (own.length && !bases.has(schema)) {
      const found = findUnions(schema, own, isClosed(schema) || parts.has(schema), isAlone(schema), options)
      if (found.length) {
        unions.set(schema, found)
      }
    }
  }
  return () => {
    for (const schema of unions.keys()) {
      if (!saidTypes(schema)?.types.every(_ => _ === 'object')) {
        unions.delete(schema)
      }
    }
    leaveOutTooMany(schemas, unions)
    for (const [schema, own] of unions) {
      const members = own.map(union => ({anyOf: union.cases.map(_ => toMember(union, _))}) as Schema)
      schema.allOf = [...(schema.allOf ?? []), ...members]
    }
  }
}

const MAY_HOLD_ONE = new Set(['allOf', 'anyOf', 'oneOf', 'type'])

/** Finds the schemas that no other one goes with, as in an `allOf`, wherever they are used */
function findAlone(schemas: Schema[], bases: ReadonlySet<unknown>): (schema: Schema) => boolean {
  const holders = new Map<Schema, Schema[]>()
  for (const schema of schemas) {
    membersOf(schema).forEach(_ => holders.set(_, [...(holders.get(_) ?? []), schema]))
  }
  const known = new Map<Schema, boolean>()
  const isAlone = (schema: Schema): boolean => {
    if (!known.has(schema)) {
      known.set(schema, false) // (for one that leads to itself)
      const isOnlyFor = (holder: Schema) =>
        listOf(holder.allOf).length + (holder.anyOf ? 1 : 0) + (holder.oneOf ? 1 : 0) === 1 &&
        Object.keys(holder).every(_ => MAY_HOLD_ONE.has(_) || !STRUCTURAL_KEYWORDS.has(_)) &&
        isAlone(holder)
      known.set(schema, !bases.has(schema) && (holders.get(schema) ?? []).every(isOnlyFor))
    }
    return known.get(schema)!
  }
  return isAlone
}

function listOf(schemas: unknown): Schema[] {
  return Array.isArray(schemas) ? schemas.filter(isPlainObject) : []
}

function findUnions(
  schema: Schema,
  conditions: Schema[],
  isClosed: boolean,
  isAlone: boolean,
  options: Options,
): Union[] {
  const wholes = new Set([schema])
  for (const one of wholes) {
    listOf(one.allOf).forEach(_ => wholes.add(_))
  }
  const required = new Set([...wholes].flatMap(_ => (Array.isArray(_.required) ? _.required : [])))
  const declared = (key: string) =>
    [...wholes].flatMap(({properties}) =>
      isPlainObject(properties) && hasOwn(properties!, key) ? [properties![key]] : [],
    )
  // (a property that only `patternProperties` or the like type would become `unknown`)
  const isUntyped = (_: Schema) =>
    _.patternProperties === undefined &&
    _.extends === undefined &&
    [_.additionalProperties, _.unevaluatedProperties].every(_ => !isPlainObject(_) || isShapeless(_ as Schema))
  const canHaveOthers = !isClosed && [...wholes].every(isUntyped)
  // With a `default`, a property that a valid object doesn't have is there in its type
  const isDefaulted = (key: string) =>
    options.removeOptionalIfDefaultExists && [...wholes].some(_ => hasDefault(_, key))

  // TypeScript can intersect any type with `unknown`. So a branch can say what a property is, if nothing else does
  const everywhere = new Set([schema])
  everywhere.forEach(one => membersOf(one).forEach(_ => everywhere.add(_)))
  const canType = (key: string) =>
    isAlone &&
    !isDefaulted(key) &&
    [...everywhere].every(one => {
      const said: unknown = isPlainObject(one.properties) && hasOwn(one.properties!, key) ? one.properties![key] : true
      return (
        isUntyped(one) &&
        (said === true || (isPlainObject(said) && isShapeless(said as Schema) && (said as Schema).readOnly !== true))
      )
    })

  const typed = new Set<string>()
  const ids = new Map<Schema, number>()
  const idOf = (_: Schema) => ids.get(_) ?? ids.set(_, ids.size).get(_)!
  const unions: Union[] = []
  for (const key of new Set(conditions.flatMap(_ => [...keysIn(_)]))) {
    const own = declared(key)
    if (!own.length || isDefaulted(key)) {
      continue
    }
    const values = own.map(_ => valuesOf(_, options)).find(_ => _ !== undefined)
    const cases = new Map<string, Case>()
    const states: State[] = [...(values ?? [PRESENT]), ...(required.has(key) ? [] : ([ABSENT] as const))]
    for (const state of states) {
      const demands: Demands = {required: new Set(), excluded: new Set(), properties: new Map()}
      if (!conditions.every(_ => readDemands(_, key, state, demands))) {
        continue // (no object is in this state)
      }
      const isNews = (_: string) => _ !== key && (declared(_).length > 0 || canHaveOthers)
      const one: Case = {
        states: [state],
        required: [...demands.required].filter(_ => isNews(_) && !required.has(_)).sort(),
        excluded: [...demands.excluded].filter(_ => isNews(_) && !isDefaulted(_)).sort(),
        properties: [...demands.properties].flatMap(([name, [one, ...others]]) =>
          isNews(name) &&
          !others.length &&
          !demands.excluded.has(name) &&
          !typed.has(name) &&
          canType(name) &&
          !(options.removeOptionalIfDefaultExists && 'default' in one)
            ? [[name, one] as [string, Schema]]
            : [],
        ),
      }
      const id = JSON.stringify([one.required, one.excluded, one.properties.map(([name, _]) => [name, idOf(_)])])
      if (cases.has(id)) {
        cases.get(id)!.states.push(state)
      } else {
        cases.set(id, one)
      }
    }
    if ([...cases.values()].some(_ => _.required.length || _.excluded.length || _.properties.length)) {
      const all = [...cases.values()]
      if (all.length === 1 && all[0].states.length === states.length) {
        all[0].states = [PRESENT, ABSENT] // (then it doesn't matter what the property is)
      }
      unions.push({key, isReadOnly: own.every(_ => isPlainObject(_) && _.readOnly === true), cases: all})
      all.forEach(_ => _.properties.forEach(([name]) => typed.add(name)))
    }
  }
  return unions
}

/** The properties that the `if`s in `schema` are about */
function keysIn(schema: Schema): Set<string> {
  const keys = new Set<string>()
  const all = new Set<unknown>([schema.if, schema.then, schema.else])
  for (const one of all) {
    if (!isPlainObject(one)) {
      continue
    }
    const {allOf, anyOf, oneOf, not, properties, required, ...rest} = one as Schema
    ;[...listOf(allOf), ...listOf(anyOf), ...listOf(oneOf), not, rest.if, rest.then, rest.else].forEach(_ => all.add(_))
    Object.keys(isPlainObject(properties) ? properties! : {}).forEach(_ => keys.add(_))
    ;(Array.isArray(required) ? required : []).forEach(_ => keys.add(_))
  }
  return keys
}

/** Adds what `schema` requires of an object where `key` is in that `state`. Returns whether there can be one */
function readDemands(
  schema: unknown,
  key: string,
  state: State,
  demands: Demands,
  seen: Set<unknown> = new Set(),
): boolean {
  if (schema === false) {
    return false
  }
  if (!isPlainObject(schema) || seen.has(schema)) {
    return true
  }
  seen.add(schema)
  const {allOf, not, properties, required, ...rest} = schema as Schema
  const isMet = rest.if === undefined ? undefined : isValid(rest.if, state, key)
  for (const name of Array.isArray(required) ? required : []) {
    demands.required.add(name)
  }
  for (const [name, one] of Object.entries(isPlainObject(properties) ? properties! : {})) {
    if ((one as unknown) === false) {
      demands.excluded.add(name)
    } else if (isPlainObject(one) && !isShapeless(one)) {
      demands.properties.set(name, new Set([...(demands.properties.get(name) ?? []), one]))
    }
  }
  for (const [name, ...others] of requiredKeysOf(not)) {
    if (!others.length) {
      demands.excluded.add(name)
    }
  }
  return [
    ...(Array.isArray(allOf) ? allOf : []),
    isMet === undefined ? undefined : isMet ? rest.then : rest.else,
  ].every(_ => readDemands(_, key, state, demands, seen))
}

/**
 * Whether a value in that `state` is valid, or, given a `key`, an object where this property is. If that depends on
 * anything else, or on a keyword that this doesn't know, it's `undefined`
 */
function isValid(schema: unknown, state: State, key?: string, seen: readonly unknown[] = []): boolean | undefined {
  if (typeof schema === 'boolean') {
    return schema
  }
  if (!isPlainObject(schema) || seen.includes(schema)) {
    return undefined
  }
  const check = (_: unknown) => isValid(_, state, key, [...seen, schema])
  const isKnown = key === undefined && typeof state !== 'symbol'
  const checkKeyword = (keyword: string, value: unknown): boolean | undefined => {
    switch (keyword) {
      case 'allOf':
        return Array.isArray(value) ? every(value.map(check)) : undefined
      case 'anyOf':
        return Array.isArray(value) ? not(every(value.map(_ => not(check(_))))) : undefined
      case 'oneOf': {
        const all = Array.isArray(value) ? value.map(check) : [undefined]
        return all.includes(undefined) ? undefined : all.filter(Boolean).length === 1
      }
      case 'not':
        return not(check(value))
      case 'type': {
        const types = [value].flat()
        if (key !== undefined) {
          return types.includes('object')
        }
        const isNumber = typeof state === 'number' && (types.includes('number') || types.includes('integer'))
        return isKnown
          ? types.includes(typeOfValue(state)) || (isNumber && (types.includes('number') || Number.isInteger(state)))
          : undefined
      }
      case 'const':
        return isKnown ? value === state : undefined
      case 'enum':
        return isKnown && Array.isArray(value) ? value.includes(state) : undefined
      case 'pattern':
        return isKnown ? typeof state !== 'string' || matches(state, value) : undefined
      case 'properties':
        return key !== undefined && isPlainObject(value)
          ? every(
              Object.entries(value!).map(([name, one]) =>
                one === true || (name === key && state === ABSENT)
                  ? true
                  : name === key
                    ? isValid(one, state, undefined, [...seen, schema])
                    : undefined,
              ),
            )
          : undefined
      case 'required':
        return key !== undefined && Array.isArray(value)
          ? every(value.map(_ => (_ === key ? state !== ABSENT : undefined)))
          : undefined
      default:
        return DESCRIPTIVE_KEYWORDS.has(keyword) ? true : undefined
    }
  }
  return every(Object.entries(schema as Schema).map(([keyword, value]) => checkKeyword(keyword, value)))
}

/** One that is `false` settles it, whatever the unknown ones are */
function every(results: (boolean | undefined)[]): boolean | undefined {
  return results.includes(false) ? false : results.includes(undefined) ? undefined : true
}

function not(result: boolean | undefined): boolean | undefined {
  return result === undefined ? undefined : !result
}

function matches(value: string, pattern: unknown): boolean | undefined {
  try {
    return new RegExp(pattern as string, 'u').test(value)
  } catch {
    return undefined
  }
}

/** All values that `schema` allows, and maybe some that it doesn't, if it lists them and its type is made of literals */
function valuesOf(schema: unknown, options: Options, seen: readonly unknown[] = []): State[] | undefined {
  if (!isPlainObject(schema) || seen.includes(schema)) {
    return undefined
  }
  const {allOf, anyOf, enum: listed, nullable, oneOf, tsEnumNames, tsType, type} = schema as Schema
  if (tsType !== undefined || tsEnumNames !== undefined || (listed && options.inferStringEnumKeysFromValues)) {
    return undefined
  }
  const others = nullable === true ? [null] : []
  const values: unknown = 'const' in (schema as Schema) ? [(schema as Schema).const] : listed
  if (values !== undefined) {
    const isLiteral = (_: unknown) => _ === null || ['string', 'number', 'boolean'].includes(typeof _)
    return Array.isArray(values) && values.every(isLiteral) ? [...new Set([...values, ...others])] : undefined
  }
  const types = [type ?? []].flat()
  if (types.length && types.every(_ => _ === 'boolean' || _ === 'null')) {
    return [...types.flatMap(_ => (_ === 'null' ? [null] : [true, false])), ...others]
  }
  const next = [...seen, schema]
  for (const members of [anyOf, oneOf]) {
    const all = Array.isArray(members) ? members.map(_ => valuesOf(_, options, next)) : [undefined]
    if (all.every(_ => _ !== undefined)) {
      return [...new Set([...all.flat(), ...others])]
    }
  }
  return listOf(allOf)
    .map(_ => valuesOf(_, options, next))
    .find(_ => _ !== undefined)
}

/** The schema of an object in that case, as `{properties: {by: {enum: ['email']}}, required: ['by', 'to']}` */
function toMember({key, isReadOnly}: Union, {states, required, excluded, properties}: Case): Schema {
  const values = states.filter(_ => typeof _ !== 'symbol')
  const isRequired = !states.includes(ABSENT)
  return {
    type: 'object',
    properties: Object.fromEntries<unknown>([
      // (a property of an intersection is only `readonly` if it is in every member)
      ...(values.length ? [[key, {enum: values, ...(isReadOnly && {readOnly: true})}]] : []),
      ...(!isRequired && states.length === 1 ? [[key, false]] : []),
      ...properties,
      ...excluded.map(_ => [_, false]),
    ] as [string, unknown][]),
    // (the parser finds the types of those that aren't in `properties`)
    required: [...(isRequired ? [key] : []), ...required],
    additionalProperties: false, // (whether others are allowed is for the schema itself to say)
  } as unknown as Schema
}

/** Removes unions that together, through `allOf`, `anyOf` and `oneOf`, have too many combinations */
function leaveOutTooMany(schemas: Schema[], unions: Map<Schema, Union[]>): void {
  const known = new Map<Schema, number>()
  const count = (schema: Schema): number => {
    if (!known.has(schema)) {
      known.set(schema, 1) // (for one that leads to itself)
      known.set(schema, product(factorsOf(schema)))
    }
    return known.get(schema)!
  }
  const factorsOf = (schema: Schema): number[] =>
    [
      ...(unions.get(schema) ?? []).map(_ => _.cases.length),
      ...listOf(schema.allOf).map(count),
      ...[schema.anyOf, schema.oneOf].map(_ => listOf(_).reduce((all, one) => all + count(one), 0)),
    ].filter(_ => _ > 1)

  for (const schema of unions.size ? schemas : []) {
    const factors = factorsOf(schema)
    if (factors.length > 1 && product(factors) > MAX_COMBINATIONS) {
      const together = new Set([schema])
      together.forEach(one => membersOf(one).forEach(_ => together.add(_)))
      if ([...together].filter(_ => unions.delete(_)).length) {
        known.clear()
      }
    }
  }
}

function product(numbers: number[]): number {
  return numbers.reduce((all, _) => all * _, 1)
}
