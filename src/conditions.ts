import {DESCRIPTIVE_KEYWORDS, SCHEMA_HOLDING_KEYWORDS, STRUCTURAL_KEYWORDS} from './keywords'
import {findParts, hasName, hasOwnKeys, isClosedObject, membersOf} from './members'
import {requiredKeysOf} from './not'
import {Options} from './'
import {impliedTypes, namedTypes, saidTypes, typeOfValue} from './saidTypes'
import {isCompound, LinkedJSONSchema} from './types/JSONSchema'
import {isShapeless} from './typesOfSchema'
import {formatTypeOf, hasOwn, isPlainObject, TYPE_NAMES} from './utils'

type Schema = LinkedJSONSchema

/**
 * What a property can be: one of the values that its schema lists. If it doesn't list them, one of those that the `if`s
 * test for, or `OTHER`. If that tells nothing, it's just `PRESENT`. Or `ABSENT`
 */
type State = string | number | boolean | null | typeof PRESENT | typeof OTHER | typeof ABSENT
const PRESENT: unique symbol = Symbol('PRESENT')
const OTHER: unique symbol = Symbol('OTHER')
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
  /** Whether it can only have the properties that some schema lists */
  isClosed: boolean
}

interface Demands {
  required: Set<string>
  /** The only properties there can be, for each `additionalProperties: false` */
  allowed: Set<string>[]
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
 * A member says which properties there are. If a branch has `additionalProperties: false`, its members are closed objects.
 * What is in a property is said only if nothing else does, or if it narrows that (see `narrow`). Any other type may not go
 * with theirs in TypeScript, though both schemas can hold: a `string & Date` fits nothing, and
 * `{a: string; [k: string]: unknown}` would open a closed object. What a `then` says beyond that is left out, so the type is
 * wider than the schema there.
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
  const choices = [...conditional].filter(_ => isAlone(_) && isJustChoice(_))
  return () => {
    for (const schema of choices) {
      schema.anyOf = [schema.then, schema.else] as Schema[]
    }
    for (const schema of unions.keys()) {
      if (!saidTypes(schema)?.types.every(_ => _ === 'object') || mayAllowOthers(schema)) {
        unions.delete(schema)
      }
    }
    leaveOutTooMany(schemas, unions)
    for (const [schema, own] of unions) {
      const closing = own.filter(_ => _.cases.some(_ => _.isClosed))
      const members = own.map(
        union => ({anyOf: union.cases.map(_ => toMember(union, _, closing.includes(union)))}) as Schema,
      )
      schema.allOf = [...(schema.allOf ?? []), ...members]
      if (closing.length) {
        schema.additionalProperties = false // (the members for the other cases allow more)
      }
    }
  }
}

/**
 * Whether `schema` says nothing but that its `then` or its `else` holds. Whatever the `if` is, it's a union of the two:
 *
 *     {if: {required: ['$ref']}, then: {$ref: '#/definitions/Reference'}, else: {$ref: '#/definitions/Settings'}}
 *     Reference | Settings
 */
function isJustChoice(schema: Schema): boolean {
  const branches: unknown[] = [schema.then, schema.else]
  return (
    Object.keys(schema).every(_ => _ === 'type' || _ === 'required' || !STRUCTURAL_KEYWORDS.has(_)) &&
    // (`true` allows anything, and so does the union)
    branches.every(_ => _ === false || (isPlainObject(_) && !isShapeless(_ as Schema))) &&
    // (`properties` in a `then` are read as "this is an object", but a string is valid too)
    (schema.type === 'object' || (schema.required === undefined && branches.every(_ => !saidTypes(_)?.isImplied))) &&
    !leadsToItself(schema)
  )
}

/** Whether `schema` is one of its own members or branches, at any depth: a type can't be a union of itself and others */
function leadsToItself(schema: Schema): boolean {
  const all = new Set<Schema>()
  const add = (_: Schema) => [...membersOf(_), ...listOf([_.then, _.else])].forEach(_ => all.add(_))
  add(schema)
  all.forEach(add)
  return all.has(schema)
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
  /** All that goes with others because its holder does. The `properties` aren't in it if the holder `isMember` */
  const heldBy = new Map<Schema, Record<'members' | 'properties' | 'others', Schema[]>>()
  /** These are in an `allOf`, `anyOf` or `oneOf` with others, or beside one. So a property may still be in just one of them */
  const isMember = new Set<Schema>()
  /** Any part of these can go with others */
  const together = new Set<Schema>()
  for (const schema of schemas) {
    const {allOf, anyOf, oneOf, properties} = schema
    const members = membersOf(schema)
    const branches = listOf([schema.then, schema.else])
    const others: Schema[] = []
    heldBy.set(schema, {
      members: [...members, ...branches],
      properties: listOf(Object.values(isPlainObject(properties) ? properties! : {})),
      others,
    })
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      if (!HELD_OTHERWISE.has(keyword)) {
        const value: unknown = holds === 'schemaMap' ? Object.values(schema[keyword] ?? {}) : schema[keyword]
        const all = listOf([value].flat())
        others.push(...all)
        if (members.length) {
          all.forEach(_ => together.add(_))
        }
      }
    }
    if (members.length) {
      const all = everythingIn(schema)
      const isJustHolder =
        schema.if === undefined &&
        listOf(allOf).length + (anyOf ? 1 : 0) + (oneOf ? 1 : 0) === 1 &&
        Object.keys(schema).every(_ => MAY_HOLD_ONE.has(_) || !STRUCTURAL_KEYWORDS.has(_))
      if (!isJustHolder) {
        members.forEach(_ => isMember.add(_))
      }
      // (what one says of any other key goes for the properties of all)
      const isForAll = [...all].some(typesOtherKeys)
      const withBranches = new Set(all)
      withBranches.forEach(_ => [...membersOf(_), ...listOf([_.then, _.else])].forEach(_ => withBranches.add(_)))
      for (const key of namesIn(all)) {
        const declarations = declarationsOf(key, withBranches).filter(_ => !saysNothing(_))
        if (isForAll || declarations.length > 1) {
          listOf(declarations).forEach(_ => together.add(_))
        }
      }
    }
    if (schema.extends !== undefined) {
      together.add(schema)
      listOf([schema.extends].flat()).forEach(_ => together.add(_))
    }
  }
  // (a `$ref` with something like `minProperties` beside it is a copy of its target, and should have the same type)
  const copies = new Map<unknown, Schema[]>()
  for (const schema of schemas) {
    if (isPlainObject(schema.properties)) {
      copies.set(schema.properties, [...(copies.get(schema.properties) ?? []), schema])
    }
  }
  const copiesOf = ({properties}: Schema) => copies.get(properties) ?? []
  for (const one of isMember) {
    ;[...(heldBy.get(one)?.members ?? []), ...copiesOf(one)].forEach(_ => isMember.add(_))
    heldBy.get(one)?.others.forEach(_ => together.add(_))
  }
  for (const one of together) {
    ;[...Object.values(heldBy.get(one) ?? {}).flat(), ...copiesOf(one)].forEach(_ => together.add(_))
  }
  return _ => !together.has(_) && !isMember.has(_)
}

function typesOtherKeys({
  additionalProperties,
  extends: bases,
  patternProperties,
  unevaluatedProperties,
}: Schema): boolean {
  const all: unknown[] = [additionalProperties, unevaluatedProperties, ...Object.values(patternProperties ?? {})]
  return bases !== undefined || all.some(_ => isPlainObject(_) && !saysNothing(_))
}

/** Whether `schema` says nothing of the properties that it doesn't list. (One that it types would become `unknown`) */
function isUntyped(schema: Schema): boolean {
  return (
    schema.patternProperties === undefined &&
    schema.extends === undefined &&
    [schema.additionalProperties, schema.unevaluatedProperties].every(
      _ => !isPlainObject(_) || isShapeless(_ as Schema),
    )
  )
}

const MAY_HOLD_ONE = new Set(['allOf', 'anyOf', 'oneOf', 'type'])
const HELD_OTHERWISE = new Set<string>([
  ...['allOf', 'anyOf', 'oneOf', 'then', 'else', 'properties', 'extends'],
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
  const wholes = allOfs(schema)
  const required = new Set([...wholes].flatMap(_ => (Array.isArray(_.required) ? _.required : [])))
  const declared = memo((key: string) => declarationsOf(key, wholes))
  const canHaveOthers = !isClosed && [...wholes].every(isUntyped)

  // (an interface of its own says whether there can be others, and no other schema in it does)
  const canClose = canHaveOthers && hasOwnKeys(schema) && ![...wholes].some(_ => _ !== schema && hasOwnKeys(_))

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

  /** What a `then` says of a property, as far as it goes with what others say of it */
  const describeNews = (name: string, one: Schema): [string, Schema][] => {
    const news = isUnknown(name) ? one : isUntypedEverywhere ? narrow(one, elsewhere(name), options) : undefined
    return news ? [[name, news]] : []
  }
  const isKept = (key: string) => elsewhere(key).length > 0 && elsewhere(key).every(isReadOnly)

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
    const absent = required.has(key) ? [] : ([ABSENT] as const)
    let states: State[] = [...(values ?? [PRESENT]), ...absent]
    if (!values && own.every(_ => isPrimitive(_, options))) {
      const tested = [...testedValues(about, key)].filter(value => own.every(_ => isValid(_, value) !== false))
      // (a value that is tested for also fits the type of the others. If there is nothing to say of those, that's no use)
      if (tested.length && !isFree(OTHER, about, key)) {
        states = [...tested, OTHER, ...absent]
      }
    }
    const relevant = groupByState(about, key, states)
    const found: Case[] = []
    const news = new Set<string>()
    for (const state of states) {
      const demands: Demands = {required: new Set(), allowed: [], excluded: new Set(), properties: new Map()}
      if (!relevant(state).every(_ => readDemands(branchOf(_, key, state), key, state, demands))) {
        continue // (no object is in this state)
      }
      const isNews = (_: string) => _ !== key && (declared(_).length > 0 || canHaveOthers)
      const {allowed} = demands
      const isAllowed = (name: string) => name === key || allowed.every(_ => _.has(name))
      if (allowed.length) {
        for (const name of namesIn(everywhere)) {
          // (one that is required and not allowed is a slip: see `valueType` in the parser)
          if (!isAllowed(name) && !required.has(name) && !demands.required.has(name)) {
            demands.excluded.add(name)
          }
        }
      }
      const excluded = [...demands.excluded].filter(
        _ => isNews(_) && !isDefaulted(_) && !declared(_).some(_ => (_ as unknown) === false),
      )
      const properties = [...demands.properties].flatMap(([name, [one, ...others]]): [string, Schema][] =>
        canType &&
        isNews(name) &&
        !others.length &&
        !demands.excluded.has(name) &&
        isAllowed(name) &&
        !typed.has(name) &&
        !isDefaulted(name) &&
        !(options.removeOptionalIfDefaultExists && 'default' in one)
          ? describeNews(name, one)
          : [],
      )
      const isTyped = new Set([...excluded, ...properties.map(_ => _[0])])
      const isClosed = canClose && allowed.length > 0
      const one: Case = {states: [state], required: [], excluded: excluded.sort(), properties, isClosed}
      for (const name of [...demands.required].filter(_ => isNews(_) && !required.has(_)).sort()) {
        const description = isTyped.has(name) ? undefined : describe(name)
        if (description !== false) {
          one.required.push(name)
        }
        if (description) {
          one.properties.push([name, description])
        }
      }
      if (isClosed) {
        // (else TypeScript wouldn't know those that nothing else is said of here)
        const listed = new Set([key, ...excluded, ...one.required, ...one.properties.map(_ => _[0])])
        for (const name of allowed[0]) {
          if (isAllowed(name) && !listed.has(name) && !declared(name).length) {
            one.properties.push([name, isUnknown(name) ? ({} as Schema) : {tsType: ANYTHING, readOnly: isKept(name)}])
          }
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
      const described = one.properties.map(([name, _]) => [name, _.tsType ?? (saysNothing(_) ? '' : idOf(_))])
      const id = JSON.stringify([one.required, one.excluded, described, one.isClosed])
      if (cases.has(id)) {
        cases.get(id)!.states.push(...one.states)
      } else {
        cases.set(id, one)
      }
    }
    news.forEach(_ => typed.add(_))
    const all = [...cases.values()]
    if (all.some(_ => _.required.length || _.excluded.length || _.properties.length || _.isClosed)) {
      if (all.length === 1 && all[0].states.length === states.length) {
        all[0].states = [PRESENT, ABSENT] // (then it doesn't matter what the property is)
      }
      unions.push({key, isReadOnly: own.every(isReadOnly), description: describe(key) || undefined, cases: all})
    }
  }
  return unions
}

/**
 * What `schema` says of a value beyond what `others` do, or `undefined` if that is nothing. Leaves out all that TypeScript
 * may not put together with their types: a `string & Date` fits no value, for example. It takes
 *
 * - some of the values that the others list, or a few strings where they say `string`
 * - the properties of an object, each by the same rules. The objects are closed, as one that isn't would open the others'
 */
function narrow(schema: Schema, others: Schema[], options: Options, seen: readonly Schema[] = []): Schema | undefined {
  const known = others.filter(_ => !saysNothing(_))
  const isKept = known.length > 0 && known.every(isReadOnly)
  if (!known.every(isPlainObject) || seen.includes(schema) || (isKept && !isReadOnly(schema)) || saysNothing(schema)) {
    return undefined
  }
  if (!others.length) {
    return schema
  }
  const values = valuesOf(schema, options)
  if (values) {
    const isNews = !known.some(_ => valuesOf(_, options)?.every(_ => values.includes(_)))
    const fits = known.every(_ => isPrimitive(_, options) || valuesOf(_, options))
    return fits && isNews && values.some(value => known.every(_ => isValid(_, value) !== false)) ? schema : undefined
  }
  const all = known.map(_ => [...everythingIn(_)])
  if (
    options.removeOptionalIfDefaultExists ||
    !isJustObject(schema) ||
    !known.every(_ => saidTypes(_)?.types.every(_ => _ === 'object')) ||
    !all.flat().every(_ => isUntyped(_) && _.tsType === undefined && valuesOf(_, options) === undefined)
  ) {
    return undefined
  }
  const properties: Record<string, unknown> = {}
  const own = isPlainObject(schema.properties) ? schema.properties! : {}
  const isRequired = (key: string) => known.some(_ => [...allOfs(_)].some(_ => [_.required].flat().includes(key)))
  const required = (Array.isArray(schema.required) ? schema.required : []).filter(_ => !isRequired(_))
  for (const [key, one] of Object.entries(own)) {
    const declared = all.flatMap(_ => declarationsOf(key, _))
    if ((one as unknown) === false) {
      properties[key] = isRequired(key) ? undefined : one
    } else if (isPlainObject(one)) {
      properties[key] = narrow(one, declared, options, [...seen, schema])
    }
  }
  for (const key of required) {
    const declared = all.flatMap(_ => declarationsOf(key, _))
    properties[key] ??= {tsType: ANYTHING, readOnly: declared.length > 0 && declared.every(isReadOnly)}
  }
  const given = Object.entries(properties).filter(([, _]) => _ !== undefined)
  return given.length
    ? ({type: 'object', properties: Object.fromEntries(given), required, additionalProperties: false} as Schema)
    : undefined
}

/** Whether `schema` is for objects, and says nothing but which properties they have */
function isJustObject(schema: Schema): boolean {
  return (
    schema.type === 'object' &&
    isUntyped(schema) &&
    Object.keys(schema).every(
      _ => ['type', 'properties', 'required', 'additionalProperties'].includes(_) || !STRUCTURAL_KEYWORDS.has(_),
    )
  )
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

/** The names in the `properties` of the schemas */
function namesIn(schemas: Iterable<Schema>): Set<string> {
  return new Set([...schemas].flatMap(({properties}) => (isPlainObject(properties) ? Object.keys(properties!) : [])))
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
    if (condition.else === undefined && Array.isArray(values)) {
      new Set([...values, null, PRESENT, OTHER, ABSENT]).forEach(_ => byState.get(_)?.push(condition))
    } else {
      always.push(condition)
    }
  }
  return state => [...always, ...byState.get(state)!]
}

/** The properties that the `if`s in `schema` are about */
function keysIn(schema: Schema): Set<string> {
  const keys = new Set<string>()
  for (const one of testsIn(schema)) {
    if (isPlainObject(one)) {
      const {properties, required} = one as Schema
      Object.keys(isPlainObject(properties) ? properties! : {}).forEach(_ => keys.add(_))
      ;(Array.isArray(required) ? required : []).forEach(_ => keys.add(_))
    }
  }
  return keys
}

/** The `if`s in `schema`, and all schemas that they are made of */
function testsIn(schema: Schema): Set<unknown> {
  const tested = new Set<unknown>()
  const branches = new Set<unknown>([schema])
  for (const one of branches) {
    if (isPlainObject(one)) {
      tested.add((one as Schema).if)
      ;[(one as Schema).then, (one as Schema).else, ...listOf((one as Schema).allOf)].forEach(_ => branches.add(_))
    }
  }
  addParts(tested)
  return tested
}

function addParts(schemas: Set<unknown>): void {
  for (const one of schemas) {
    if (isPlainObject(one)) {
      ;[...membersOf(one as Schema), (one as Schema).not].forEach(_ => schemas.add(_))
    }
  }
}

/** The values of a property that the `if`s in the `conditions` list */
function testedValues(conditions: Schema[], key: string): Set<string | number | boolean | null> {
  const tests = new Set(conditions.flatMap(_ => declarationsOf(key, [...testsIn(_)].filter(isPlainObject) as Schema[])))
  addParts(tests as Set<unknown>)
  const values = new Set<string | number | boolean | null>()
  for (const one of tests) {
    if (isPlainObject(one)) {
      const listed: unknown = 'const' in one ? [one.const] : one.enum
      ;(Array.isArray(listed) ? listed : []).filter(isLiteral).forEach(_ => values.add(_))
    }
  }
  return values
}

function isLiteral(value: unknown): value is string | number | boolean | null {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

/** Whether the type of `schema` is `string`, `number` or the like, or a union of these */
function isPrimitive(schema: Schema, options: Options): boolean {
  return (
    isPlainObject(schema) &&
    schema.type !== undefined &&
    [schema.type].flat().every(_ => ['string', 'number', 'integer', 'boolean', 'null'].includes(_ as string)) &&
    Object.keys(schema).every(_ => _ === 'type' || !STRUCTURAL_KEYWORDS.has(_)) &&
    formatTypeOf(schema, options) === undefined
  )
}

/** Whether the `conditions` say nothing of an object where the property is in that `state` */
function isFree(state: State, conditions: Schema[], key: string): boolean {
  const demands: Demands = {required: new Set(), allowed: [], excluded: new Set(), properties: new Map()}
  return (
    conditions.every(_ => readDemands(branchOf(_, key, state), key, state, demands)) &&
    !demands.allowed.length &&
    ![demands.required, demands.excluded, demands.properties].some(_ => _.size)
  )
}

/** The `then` or the `else` of `schema`, if it is certain which one counts */
function branchOf(schema: Schema, key: string, state: State): unknown {
  const isMet = schema.if === undefined ? undefined : isValid(schema.if, state, key)
  return isMet === undefined ? undefined : isMet ? schema.then : schema.else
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
  const {additionalProperties, allOf, dependencies, not, patternProperties, properties, required} = schema as Schema
  if (additionalProperties === false && patternProperties === undefined) {
    demands.allowed.push(new Set(Object.keys(isPlainObject(properties) ? properties! : {})))
  }
  for (const [name, one] of Object.entries(isPlainObject(dependencies) ? dependencies! : {})) {
    if ((one as unknown) === false) {
      demands.excluded.add(name)
    }
  }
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
  return [...(Array.isArray(allOf) ? allOf : []), branchOf(schema as Schema, key, state)].every(_ =>
    readDemands(_, key, state, demands, seen),
  )
}

/**
 * Whether a value in that `state` is valid, or, given a `key`, an object where this property is. If that depends on
 * anything else, or on a keyword that this doesn't know, it's `undefined`
 */
function isValid(schema: unknown, state: State, key?: string, seen: readonly unknown[] = []): boolean | undefined {
  if (typeof schema === 'boolean') {
    return schema
  }
  if (!isPlainObject(schema) || seen.includes(schema) || (state === null && 'nullable' in (schema as Schema))) {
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
        return isKnown ? value === state : key === undefined && state === OTHER ? false : undefined
      case 'enum':
        return isKnown && Array.isArray(value)
          ? value.includes(state)
          : key === undefined && state === OTHER
            ? false
            : undefined
      case 'nullable':
        return true // (for all but `null`)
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
  {states, required, excluded, properties, isClosed}: Case,
  /** Whether other members say that there are no more properties than theirs, so that the schema itself does */
  isAmongClosed: boolean,
): Schema {
  const values = states.includes(OTHER) ? [] : states.filter(_ => typeof _ !== 'symbol')
  const isRequired = !states.includes(ABSENT)
  // (an object without `properties` that is closed would be an empty one)
  const isEmpty = !values.length && !isRequired && states.length > 1 && !properties.length && !excluded.length
  return {
    type: 'object',
    properties: Object.fromEntries<unknown>([
      ...(isEmpty && !required.length ? [[key, {tsType: 'unknown', ...(isKept && {readOnly: true})}]] : []),
      // (a property of an intersection is only `readonly` if it is in every member)
      ...(values.length ? [[key, {enum: values, ...(isKept && {readOnly: true})}]] : []),
      ...(!isRequired && states.length === 1 ? [[key, false]] : []),
      ...(isRequired && !values.length && description ? [[key, description]] : []),
      ...properties,
      ...excluded.map(_ => [_, false]),
    ] as [string, unknown][]),
    // (the parser finds the types of those that aren't in `properties`)
    required: [...(isRequired ? [key] : []), ...required],
    additionalProperties: isAmongClosed && !isClosed, // (else that is for the schema itself to say)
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
