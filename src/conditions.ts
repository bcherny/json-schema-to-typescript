import {DESCRIPTIVE_KEYWORDS, SCHEMA_HOLDING_KEYWORDS, STRUCTURAL_KEYWORDS} from './keywords'
import {findParts, hasName, isClosedObject, membersOf} from './members'
import {requiredKeysOf} from './not'
import {Options} from './'
import {type Patterns, patternsFor} from './patterns'
import {impliedTypes, namedTypes, saidTypes, typeOfValue} from './saidTypes'
import {isCompound, LinkedJSONSchema} from './types/JSONSchema'
import {isShapeless} from './typesOfSchema'
import {hasOwn, isPlainObject, TYPE_NAMES} from './utils'

type Schema = LinkedJSONSchema

/** What a property can be: one of the values that its schema lists, or, if it doesn't list them, `PRESENT`. Or `ABSENT` */
type State = string | number | boolean | null | typeof PRESENT | typeof ABSENT
const PRESENT: unique symbol = Symbol('PRESENT')
const ABSENT: unique symbol = Symbol('ABSENT')

/** TypeScript works out every combination of the unions in an intersection, and gets slow if there are many */
const MAX_COMBINATIONS = 100
const MAX_COMBINATIONS_OF_NAMED = 1000
/** More `dependentRequired` lists than this are ignored */
export const MAX_DEPENDENCIES = 5

/** Any value in JSON. (With `unknown`, a property that is optional elsewhere could still be `undefined`) */
const ANYTHING = '{} | null'

/** With an `else` for each of many values, each member could rule out what is for the others */
const MAX_EXCLUDED = 500

/** The properties that an object has to have in some states of another property, and those that it can't have */
interface Case {
  states: State[]
  required: string[]
  excluded: string[]
  /** What to say of some of them: a schema, or that it's `unknown` */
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
  /** What to say of the property where it has to be there, if not one of its values */
  description?: Schema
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
 *     ({by: 'email'; to: string} | {by: 'post' | 'fax'}) & {by: 'email' | 'post' | 'fax'; to?: string}
 *
 * A member says which properties there are, and what is in them only if nothing else does. So it repeats what other schemas
 * say, or adds to `unknown`. Any other type may not go with theirs in TypeScript, though both schemas can hold: a
 * `string & Date` fits nothing, and `{a: string; [k: string]: unknown}` would open a closed object. What a `then` says
 * beyond that is left out, so the type is wider than the schema there.
 *
 * `{dependentSchemas: {card: S}}` is read as `{if: {required: ['card']}, then: S}`.
 *
 * Returns the change, as the schemas have to be read before `applyNots` changes them.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2
 */
export function readConditions(rootSchema: Schema, schemas: Schema[], options: Options): (() => void) | undefined {
  const conditional = new Set(schemas.filter(_ => _.if !== undefined || dependentsOf(_).length))
  if (!conditional.size) {
    return undefined
  }
  const known = new Map<Schema, boolean>()
  const isClosed = (_: Schema) => isClosedObject(_, options, known)
  const parts = findParts(rootSchema, schemas, isClosed)
  const isAlone = findAlone(schemas)
  const unions = new Map<Schema, Union[]>()
  for (const schema of schemas) {
    const own = [schema, ...listOf(schema.allOf)].filter(_ => conditional.has(_))
    if (own.length) {
      const found = findUnions(
        schema,
        own,
        isClosed(schema) || parts.has(schema),
        isAlone(schema),
        conditional,
        options,
      )
      if (found.length) {
        unions.set(schema, found)
      }
    }
  }
  return () => {
    for (const schema of unions.keys()) {
      if (!saidTypes(schema)?.types.every(_ => _ === 'object') || mayAllowOthers(schema)) {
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

/**
 * Whether the type of `schema` is for more than what `saidTypes` found: because of `type: 'any'`, or of a `default` like
 * `false` next to `properties`, for which the normalizer adds a type. All in an `allOf` have to allow that
 */
function mayAllowOthers(schema: Schema, seen: readonly Schema[] = []): boolean {
  if (namedTypes(schema)) {
    return false
  }
  if (schema.type === undefined && impliedTypes(schema).length) {
    return !isCompound(schema) && ['boolean', 'number', 'string'].includes(typeof schema.default)
  }
  return listOf(schema.allOf).every(_ => seen.includes(_) || mayAllowOthers(_, [...seen, schema]))
}

/**
 * Finds the schemas that no other one goes with, wherever they are used. One does if both are in an `allOf`, or if a member
 * of such a list has a property that the other says something of too.
 */
function findAlone(schemas: Schema[]): (schema: Schema) => boolean {
  const heldBy = new Map<Schema, Schema[]>()
  const together = new Set<Schema>()
  const hold = (holder: Schema, held: unknown, isTogether: boolean) => {
    for (const one of [held].flat()) {
      if (isPlainObject(one)) {
        heldBy.get(holder)!.push(one as Schema)
        if (isTogether) {
          together.add(one as Schema)
        }
      }
    }
  }
  for (const schema of schemas) {
    heldBy.set(schema, [])
    const {allOf, anyOf, oneOf, properties} = schema
    const members = membersOf(schema)
    const all = everythingIn(schema)
    const isJustHolder =
      schema.if === undefined &&
      !dependentsOf(schema).length &&
      listOf(allOf).length + (anyOf ? 1 : 0) + (oneOf ? 1 : 0) === 1 &&
      Object.keys(schema).every(_ => MAY_HOLD_ONE.has(_) || !STRUCTURAL_KEYWORDS.has(_))
    hold(schema, members, !isJustHolder)
    for (const [key, one] of Object.entries(isPlainObject(properties) ? properties! : {})) {
      hold(schema, one, members.length > 0 && declarationsOf(key, all).filter(_ => !saysNothing(_)).length > 1)
    }
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      if (!HELD_OTHERWISE.has(keyword)) {
        const held: unknown = holds === 'schemaMap' ? Object.values(schema[keyword] ?? {}) : schema[keyword]
        hold(schema, held, members.length > 0 && !BRANCHES.has(keyword))
      }
    }
    if (schema.extends !== undefined) {
      together.add(schema)
      hold(schema, schema.extends, true)
    }
  }
  // (a `$ref` with something like `minProperties` beside it is a copy of its target, and should have the same type)
  const copies = new Map<unknown, Schema>()
  for (const schema of schemas) {
    const copied = isPlainObject(schema.properties) ? copies.get(schema.properties) : undefined
    if (copied) {
      heldBy.get(schema)!.push(copied)
      heldBy.get(copied)!.push(schema)
    } else {
      copies.set(schema.properties, schema)
    }
  }
  together.forEach(one => heldBy.get(one)?.forEach(_ => together.add(_)))
  return _ => !together.has(_)
}
const MAY_HOLD_ONE = new Set(['allOf', 'anyOf', 'oneOf', 'type'])
const BRANCHES = new Set<string>(['then', 'else', 'dependentSchemas', 'dependencies'])
const HELD_OTHERWISE = new Set<string>([
  ...['allOf', 'anyOf', 'oneOf', 'properties', 'extends'],
  ...['definitions', '$defs', 'if', 'not'], // (these don't add to the type of the schema)
])

/** `schema` and the members of its `allOf`, `anyOf` and `oneOf`, at any depth */
function everythingIn(schema: Schema): Set<Schema> {
  const all = new Set([schema])
  all.forEach(one => membersOf(one).forEach(_ => all.add(_)))
  return all
}

function listOf(schemas: unknown): Schema[] {
  return Array.isArray(schemas) ? schemas.filter(isPlainObject) : []
}

function findUnions(
  schema: Schema,
  conditions: Schema[],
  isClosed: boolean,
  isAlone: boolean,
  conditional: ReadonlySet<Schema>,
  options: Options,
): Union[] {
  const patterns = patternsFor(options)
  const wholes = allOfs(schema)
  const required = new Set([...wholes].flatMap(_ => (Array.isArray(_.required) ? _.required : [])))
  const declared = memo((key: string) => declarationsOf(key, wholes))
  // (a property that only `patternProperties` or the like type would become `unknown`)
  const isUntyped = (_: Schema) =>
    _.patternProperties === undefined &&
    _.extends === undefined &&
    [_.additionalProperties, _.unevaluatedProperties].every(_ => !isPlainObject(_) || isShapeless(_ as Schema))
  const canHaveOthers = !isClosed && [...wholes].every(isUntyped)

  const everywhere = everythingIn(schema)
  const isUntypedEverywhere = isAlone && [...everywhere].every(isUntyped)
  const elsewhere = memo((key: string) => declarationsOf(key, everywhere))
  // With a `default`, a property that a valid object doesn't have is there in its type
  const isDefaulted = memo(
    (key: string) =>
      options.removeOptionalIfDefaultExists &&
      (!isAlone || elsewhere(key).some(_ => isPlainObject(_) && 'default' in _)),
  )
  /** Whether nothing but a `then` or `else` says what the property is */
  const isUnknown = memo(
    (key: string) => isUntypedEverywhere && elsewhere(key).every(_ => saysNothing(_) && !isReadOnly(_)),
  )
  /** What to say of a property that is required. If that is nothing, the parser finds its type */
  const describe = (key: string): Schema | false | undefined => {
    const own = declared(key)
    // (the parser may find an `any`, which would undo what others say of the property)
    const isFound = options.unknownAny || (declarationsOf(key, [schema]).length > 0 && !own.some(saysNothing))
    if (isUnknown(key) || (own.length && isFound && own.every(isShort))) {
      return undefined
    }
    const isKept = own.length > 0 && own.every(isReadOnly)
    return own.length || !options.readonlyKeyword ? ({tsType: ANYTHING, readOnly: isKept} as Schema) : false
  }

  const typed = new Set<string>()
  const ids = new Map<Schema, number>()
  const idOf = (_: Schema) => ids.get(_) ?? ids.set(_, ids.size).get(_)!
  const unions: Union[] = []
  for (const key of new Set(conditions.flatMap(_ => [...keysIn(_)]))) {
    const own = declared(key)
    if (!own.length || isDefaulted(key)) {
      continue
    }
    // (a member that declares the property has a union of its own)
    const about = conditions.filter(_ => _ === schema || !declarationsOf(key, allOfs(_)).length)
    const canType = [...everywhere].every(_ => !conditional.has(_) || about.includes(_))
    const values = own.map(_ => valuesOf(_, options)).find(_ => _ !== undefined)
    const states: State[] = [...(values ?? [PRESENT]), ...(required.has(key) ? [] : ([ABSENT] as const))]
    const relevant = groupByState(about, key, states)
    const found: Case[] = []
    const news = new Set<string>()
    for (const state of states) {
      const demands: Demands = {required: new Set(), excluded: new Set(), properties: new Map()}
      const branches = relevant(state).flatMap(_ => branchesOf(_, key, state, patterns))
      if (!branches.every(_ => readDemands(_, key, state, demands, patterns))) {
        continue // (no object is in this state)
      }
      const isNews = (_: string) => _ !== key && (declared(_).length > 0 || canHaveOthers)
      const excluded = [...demands.excluded].filter(
        _ => isNews(_) && !isDefaulted(_) && !declared(_).some(_ => (_ as unknown) === false),
      )
      const properties = [...demands.properties].flatMap(([name, [one, ...others]]): [string, Schema][] =>
        canType &&
        isNews(name) &&
        !others.length &&
        !demands.excluded.has(name) &&
        !typed.has(name) &&
        !isDefaulted(name) &&
        !(options.removeOptionalIfDefaultExists && 'default' in one) &&
        isUnknown(name)
          ? [[name, one]]
          : [],
      )
      const isTyped = new Set([...excluded, ...properties.map(_ => _[0])])
      const one: Case = {states: [state], required: [], excluded: excluded.sort(), properties}
      for (const name of [...demands.required].filter(_ => isNews(_) && !required.has(_)).sort()) {
        const description = isTyped.has(name) ? undefined : describe(name)
        if (description !== false) {
          one.required.push(name)
        }
        if (description) {
          one.properties.push([name, description])
        }
      }
      found.push(one)
      properties.forEach(([name]) => news.add(name))
    }
    if (found.reduce((all, _) => all + _.excluded.length, 0) > MAX_EXCLUDED) {
      found.forEach(_ => (_.excluded = []))
    }
    const cases = new Map<string, Case>()
    for (const one of found) {
      const described = one.properties.map(([name, _]) => [name, _.tsType ?? idOf(_)])
      const id = JSON.stringify([one.required, one.excluded, described])
      if (cases.has(id)) {
        cases.get(id)!.states.push(...one.states)
      } else {
        cases.set(id, one)
      }
    }
    news.forEach(_ => typed.add(_))
    const all = [...cases.values()]
    if (all.some(_ => _.required.length || _.excluded.length || _.properties.length)) {
      if (all.length === 1 && all[0].states.length === states.length) {
        all[0].states = [PRESENT, ABSENT] // (then it doesn't matter what the property is)
      }
      unions.push({key, isReadOnly: own.every(isReadOnly), description: describe(key) || undefined, cases: all})
    }
  }
  return unions
}

/** `schema` and all in its `allOf`, at any depth */
function allOfs(schema: Schema): Set<Schema> {
  const all = new Set([schema])
  all.forEach(one => listOf(one.allOf).forEach(_ => all.add(_)))
  return all
}

/** What the `properties` of the schemas say of that `key` */
function declarationsOf(key: string, schemas: Iterable<Schema>): Schema[] {
  return [...schemas].flatMap(({properties}) =>
    isPlainObject(properties) && hasOwn(properties!, key) ? [properties![key]] : [],
  )
}

function memo<T>(find: (key: string) => T): (key: string) => T {
  const known = new Map<string, T>()
  return key => {
    if (!known.has(key)) {
      known.set(key, find(key))
    }
    return known.get(key)!
  }
}

function saysNothing(schema: unknown): boolean {
  return schema === true || (isPlainObject(schema) && isShapeless(schema as Schema))
}

function isReadOnly(schema: unknown): boolean {
  return isPlainObject(schema) && (schema as Schema).readOnly === true
}

/** Whether the type is a name or a few words, so that it can be in every member of a union */
function isShort(schema: Schema): boolean {
  return (
    !isPlainObject(schema) ||
    hasName(schema) ||
    Object.entries(schema).every(([keyword, value]) =>
      keyword === 'enum' ? (value as unknown[]).length <= 5 : SHORT.has(keyword) || !STRUCTURAL_KEYWORDS.has(keyword),
    )
  )
}
const SHORT = new Set(['type', 'const', 'tsType', 'format', 'nullable'])

/** The `conditions` that can say something in a state. Finds them by their values, as there can be thousands of each */
function groupByState(conditions: Schema[], key: string, states: State[]): (state: State) => Schema[] {
  const always: Schema[] = []
  const byState = new Map<unknown, Schema[]>(states.map(_ => [_, []]))
  for (const condition of conditions) {
    const tested = (condition.if as Schema | undefined)?.properties?.[key] as Schema | undefined
    const values = !isPlainObject(tested) ? undefined : 'const' in tested! ? [tested.const] : tested!.enum
    if (condition.else === undefined && Array.isArray(values) && !dependentsOf(condition).length) {
      new Set([...values, null, PRESENT, ABSENT]).forEach(_ => byState.get(_)?.push(condition))
    } else {
      always.push(condition)
    }
  }
  return state => [...always, ...byState.get(state)!]
}

/** The schemas that count if a property is there, by its name. Up to draft 7 the keyword is `dependencies` */
function dependentsOf({dependencies, dependentSchemas}: Schema): [name: string, schema: unknown][] {
  return [dependencies, dependentSchemas].flatMap(_ =>
    isPlainObject(_) ? Object.entries(_!).filter(([, one]) => !Array.isArray(one)) : [],
  )
}

/** The properties that the `if`s and `dependentSchemas` in `schema` are about */
function keysIn(schema: Schema): Set<string> {
  const tested = new Set<unknown>()
  const branches = new Set<unknown>([schema])
  const keys = new Set<string>()
  for (const one of branches) {
    if (isPlainObject(one)) {
      tested.add((one as Schema).if)
      ;[(one as Schema).then, (one as Schema).else, ...listOf((one as Schema).allOf)].forEach(_ => branches.add(_))
      for (const [name, dependent] of dependentsOf(one as Schema)) {
        keys.add(name)
        branches.add(dependent)
      }
    }
  }
  for (const one of tested) {
    if (isPlainObject(one)) {
      const {not, properties, required} = one as Schema
      ;[...membersOf(one as Schema), not].forEach(_ => tested.add(_))
      Object.keys(isPlainObject(properties) ? properties! : {}).forEach(_ => keys.add(_))
      ;(Array.isArray(required) ? required : []).forEach(_ => keys.add(_))
    }
  }
  return keys
}

/** The `then` or the `else` of `schema`, if it is certain which one counts, and its `dependentSchemas` for the `key` */
function branchesOf(schema: Schema, key: string, state: State, patterns: Patterns): unknown[] {
  const isMet = schema.if === undefined ? undefined : isValid(schema.if, state, patterns, key)
  return [
    isMet === undefined ? undefined : isMet ? schema.then : schema.else,
    ...(state === ABSENT ? [] : dependentsOf(schema).flatMap(([name, one]) => (name === key ? [one] : []))),
  ]
}

/** Adds what `schema` requires of an object where `key` is in that `state`. Returns whether there can be one */
function readDemands(
  schema: unknown,
  key: string,
  state: State,
  demands: Demands,
  patterns: Patterns,
  seen: Set<unknown> = new Set(),
): boolean {
  if (schema === false) {
    return false
  }
  if (!isPlainObject(schema) || seen.has(schema)) {
    return true
  }
  seen.add(schema)
  const {allOf, not, properties, required} = schema as Schema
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
  return [...(Array.isArray(allOf) ? allOf : []), ...branchesOf(schema as Schema, key, state, patterns)].every(_ =>
    readDemands(_, key, state, demands, patterns, seen),
  )
}

/**
 * Whether a value in that `state` is valid, or, given a `key`, an object where this property is. If that depends on
 * anything else, or on a keyword that this doesn't know, it's `undefined`
 */
function isValid(
  schema: unknown,
  state: State,
  patterns: Patterns,
  key?: string,
  seen: readonly unknown[] = [],
): boolean | undefined {
  if (typeof schema === 'boolean') {
    return schema
  }
  if (!isPlainObject(schema) || seen.includes(schema) || (state === null && 'nullable' in (schema as Schema))) {
    return undefined
  }
  const check = (_: unknown) => isValid(_, state, patterns, key, [...seen, schema])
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
        if (!types.every(_ => _ !== 'any' && TYPE_NAMES.has(_ as string))) {
          return undefined
        }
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
      case 'nullable':
        return true // (for all but `null`)
      case 'pattern':
        return isKnown ? typeof state !== 'string' || matches(state, value, patterns) : undefined
      case 'properties':
        return key !== undefined && isPlainObject(value)
          ? every(
              Object.entries(value!).map(([name, one]) =>
                one === true || (name === key && state === ABSENT)
                  ? true
                  : name === key
                    ? isValid(one, state, patterns, undefined, [...seen, schema])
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

function matches(value: string, pattern: unknown, patterns: Patterns): boolean | undefined {
  try {
    return typeof pattern === 'string' ? patterns.test(pattern, value, 'u') : undefined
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
  const common = listOf(allOf)
    .map(_ => valuesOf(_, options, next))
    .find(_ => _ !== undefined)
  return common && [...new Set([...common, ...others])]
}

/** The schema of an object in that case, as `{properties: {by: {enum: ['email']}}, required: ['by', 'to']}` */
function toMember(
  {key, isReadOnly: isKept, description}: Union,
  {states, required, excluded, properties}: Case,
): Schema {
  const values = states.filter(_ => typeof _ !== 'symbol')
  const isRequired = !states.includes(ABSENT)
  return {
    type: 'object',
    properties: Object.fromEntries<unknown>([
      // (a property of an intersection is only `readonly` if it is in every member)
      ...(values.length ? [[key, {enum: values, ...(isKept && {readOnly: true})}]] : []),
      ...(!isRequired && states.length === 1 ? [[key, false]] : []),
      ...(isRequired && !values.length && description ? [[key, description]] : []),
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
  if (!unions.size) {
    return
  }
  const dependencies = countDependencies(schemas)
  const factorsOf = (schema: Schema, count: (_: Schema) => number, own: Union[] = []): number[] =>
    [
      ...own.map(_ => _.cases.length),
      2 ** (dependencies.get(schema) ?? 0),
      ...listOf(schema.allOf).map(count),
      ...[schema.anyOf, schema.oneOf].map(_ => listOf(_).reduce((all, one) => all + count(one), 0)),
    ].filter(_ => _ > 1)
  const counter = (all: ReadonlyMap<Schema, Union[]>) => {
    const known = new Map<Schema, number>()
    const count = (schema: Schema): number => {
      if (!known.has(schema)) {
        known.set(schema, 1) // (for one that leads to itself)
        known.set(schema, product(factorsOf(schema, count, all.get(schema))))
      }
      return known.get(schema)!
    }
    return count
  }
  const countOthers = counter(new Map())
  let count = counter(unions)
  // (there can be many without these unions, such as the members of a long `oneOf`)
  const isTooMany = (schema: Schema, max: number) => {
    const factors = factorsOf(schema, count, unions.get(schema))
    return factors.length > 1 && product(factors) > Math.max(max, 2 * product(factorsOf(schema, countOthers)))
  }
  for (const schema of schemas) {
    if (!isTooMany(schema, MAX_COMBINATIONS)) {
      continue
    }
    const together = [...everythingIn(schema)].filter(_ => unions.has(_))
    // (a type with a name is there for others too)
    const isOwn = (_: Schema) => _ === schema || !hasName(_)
    for (const [some, max] of [
      [together.filter(isOwn), MAX_COMBINATIONS],
      [together.filter(_ => !isOwn(_)), MAX_COMBINATIONS_OF_NAMED],
    ] as const) {
      // (more at a time each time, as there can be thousands)
      for (let from = 0, size = 1; from < some.length && isTooMany(schema, max); from += size, size *= 2) {
        some.slice(from, from + size).forEach(_ => unions.delete(_))
        count = counter(unions)
      }
    }
  }
}

/** How many unions `dependentRequired` becomes, as in the normalizer */
function countDependencies(schemas: Schema[]): Map<Schema, number> {
  const counts = new Map<Schema, number>()
  for (const schema of schemas) {
    const {dependencies, dependentRequired, properties, required, type} = schema
    if (type === undefined ? isPlainObject(properties) : [type].flat().includes('object')) {
      const lists = [dependencies, dependentRequired].flatMap(_ => Object.values(_ ?? {})).filter(Array.isArray)
      const isNews = (_: unknown) => !Array.isArray(required) || !required.includes(_ as string)
      const count = lists.filter(_ => _.some(isNews)).length
      if (count) {
        counts.set(schema, count)
      }
    }
  }
  for (const schema of counts.size ? schemas : []) {
    const together = [...allOfs(schema)]
    if (together.reduce((all, _) => all + (counts.get(_) ?? 0), 0) > MAX_DEPENDENCIES) {
      together.forEach(_ => counts.delete(_))
    }
  }
  return counts
}

function product(numbers: number[]): number {
  return numbers.reduce((all, _) => all * _, 1)
}
