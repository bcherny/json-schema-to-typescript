import {DESCRIPTIVE_KEYWORDS, SCHEMA_HOLDING_KEYWORDS, STRUCTURAL_KEYWORDS} from './keywords'
import {findParts, hasName, hasOwnKeys, isClosedObject, membersOf} from './members'
import {requiredKeysOf} from './not'
import {Options} from './'
import {type Patterns, patternsFor} from './patterns'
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

/** How many schemas with too many get those that fit after all */
const MAX_RETRIES = 10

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
  /** The `properties` with the only ones there can be, for each `additionalProperties: false` */
  allowed: object[]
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
 * What is in a property is said only if nothing else does. Any other type may not go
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
  const isAlone = findAlone(schemas, patternsFor(options))
  const unions = new Map<Schema, Union[]>()
  /** With fewer members, for where there would be too many */
  const simpler = new Map<Schema, Union[]>()
  for (const schema of schemas) {
    const own = [schema, ...listOf(schema.allOf)].filter(_ => conditional.has(_))
    if (own.length) {
      const isPartClosed = isClosed(schema) || parts.has(schema)
      const find = (isSimple: boolean) =>
        findUnions(schema, own, isPartClosed, isAlone(schema), conditional, options, isSimple)
      const found = find(false)
      if (found.length) {
        const isSimple =
          !found.some(_ => _.cases.some(_ => _.states.includes(OTHER))) &&
          !own.some(_ => [...withBranches([_])].some(_ => _.additionalProperties === false))
        unions.set(schema, found)
        simpler.set(schema, isSimple ? found : find(true))
      }
    }
  }
  return () => {
    for (const schema of unions.keys()) {
      if (!saidTypes(schema)?.types.every(_ => _ === 'object') || mayAllowOthers(schema)) {
        unions.delete(schema)
      }
    }
    leaveOutTooMany(schemas, unions, simpler)
    for (const [schema, own] of unions) {
      const closing = own.filter(_ => _.cases.some(_ => _.isClosed))
      const members = own.map(
        union => ({anyOf: union.cases.map(_ => toMember(union, _, closing.includes(union)))}) as Schema,
      )
      schema.allOf = [...(schema.allOf ?? []), ...members]
      if (closing.length) {
        schema.additionalProperties = false // (the members for the other cases allow more)
        delete schema.minProperties // (it would count the `properties` here as all there can be)
      }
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
function findAlone(schemas: Schema[], patterns: Patterns): (schema: Schema) => boolean {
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
      const forOthers = [...all].filter(typesOtherKeys)
      const first = new Map<string, Schema>()
      for (const {properties} of all) {
        for (const [key, one] of Object.entries(isPlainObject(properties) ? properties! : {})) {
          if (isPlainObject(one) && !saysNothing(one)) {
            const other = first.get(key)
            if (other) {
              together.add(other).add(one)
            } else {
              first.set(key, one)
              if (forOthers.some(_ => mayType(_, key, patterns))) {
                together.add(one)
              }
            }
          }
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

/** Whether one that `typesOtherKeys` types the property `key` with that, and not in its `properties` */
function mayType(schema: Schema, key: string, patterns: Patterns): boolean {
  const {additionalProperties, extends: bases, patternProperties, properties, unevaluatedProperties} = schema
  return (
    bases !== undefined ||
    Object.entries(patternProperties ?? {}).some(
      ([pattern, _]) => !saysNothing(_) && matches(key, pattern, patterns) !== false,
    ) ||
    (!(isPlainObject(properties) && hasOwn(properties!, key)) &&
      [additionalProperties, unevaluatedProperties].some(_ => isPlainObject(_) && !saysNothing(_)))
  )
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

/** The schemas, their members, and what is in their `then` and `else`, at any depth */
function withBranches(schemas: Iterable<Schema>): Set<Schema> {
  const all = new Set(schemas)
  all.forEach(_ => [...membersOf(_), ...listOf([_.then, _.else])].forEach(_ => all.add(_)))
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
  /** Leaves out the member for values that no `if` tests, and what only narrows a property or closes the object */
  isSimple: boolean,
): Union[] {
  const patterns = patternsFor(options)
  const wholes = allOfs(schema)
  const required = new Set([...wholes].flatMap(_ => (Array.isArray(_.required) ? _.required : [])))
  const declared = declarationsIn(wholes)
  const canHaveOthers = !isClosed && [...wholes].every(isUntyped)

  // (an interface of its own says whether there can be others, and no other schema in it does)
  const canClose =
    canHaveOthers &&
    // (each member repeats properties, and one that others say is `readonly` has to be so there too)
    (isAlone || !options.readonlyKeyword) &&
    hasOwnKeys(schema) &&
    ![...wholes].some(_ => (_ !== schema && hasOwnKeys(_)) || _.propertyNames !== undefined)

  const everywhere = everythingIn(schema)
  const nameLists = [...wholes].map(_ => _.propertyNames?.enum).filter(Array.isArray)
  const isUntypedEverywhere = isAlone && [...everywhere].every(isUntyped)
  const elsewhere = declarationsIn(everywhere)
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

  const readOnly = new Set<string>()
  for (const {properties} of withBranches(everywhere)) {
    Object.entries(isPlainObject(properties) ? properties! : {}).forEach(
      ([key, _]) => isReadOnly(_) && readOnly.add(key),
    )
  }

  const names = namesIn(everywhere)
  const typed = new Set<string>()
  const ids = new Map<object, number>()
  const idOf = (_: object) => ids.get(_) ?? ids.set(_, ids.size).get(_)!
  const keys = new Map<object, Set<string>>()
  const keysOf = (_: object) => keys.get(_) ?? keys.set(_, new Set(Object.keys(_))).get(_)!

  /** The cases for the `states` of a property, and which properties get a type in them */
  const findCases = (key: string, about: Schema[], states: State[]): {cases: Case[]; news: Set<string>} => {
    const canType = [...everywhere].every(_ => !conditional.has(_) || about.includes(_))
    const relevant = groupByState(about, key, states)
    const found: Case[] = []
    /** The properties that a case excludes only because its branch is closed */
    const impliedOf = new Map<Case, Set<string>>()
    let countImplied = 0
    const counted = new Set<string>()
    const news = new Set<string>()
    for (const state of states) {
      const demands: Demands = {required: new Set(), allowed: [], excluded: new Set(), properties: new Map()}
      if (!relevant(state).every(_ => readDemands(branchOf(_, key, state, patterns), key, state, demands, patterns))) {
        continue // (no object is in this state)
      }
      const isNews = (_: string) =>
        _ !== key && (declared(_).length > 0 || (canHaveOthers && nameLists.every(names => names.includes(_))))
      const allowed = isSimple ? [] : demands.allowed.map(keysOf)
      const implied = new Set<string>()
      const isAllowed = (name: string) => name === key || allowed.every(_ => _.has(name))
      if (allowed.length && countImplied <= MAX_EXCLUDED) {
        for (const name of new Set([...names, ...demands.properties.keys()])) {
          // (one that is required and not allowed is a slip: see `valueType` in the parser)
          if (!isAllowed(name) && !required.has(name) && !demands.required.has(name) && !demands.excluded.has(name)) {
            demands.excluded.add(name)
            implied.add(name)
          }
        }
        // (once for all values that lead to the same branch, as they share a member)
        const id = demands.allowed.map(idOf).join()
        countImplied += counted.has(id) ? 0 : implied.size
        counted.add(id)
      }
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
      const isClosed = canClose && allowed.length > 0
      const one: Case = {
        states: [state],
        required: [],
        excluded: excluded.sort(),
        properties: [...properties],
        isClosed,
      }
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
            one.properties.push([
              name,
              isUnknown(name) && options.unknownAny && !readOnly.has(name)
                ? ({} as Schema)
                : {tsType: ANYTHING, readOnly: readOnly.has(name)},
            ])
          }
        }
      }
      found.push(one)
      impliedOf.set(one, implied)
      properties.forEach(([name]) => news.add(name))
    }
    const merge = () => {
      const cases = new Map<string, Case>()
      for (const one of found) {
        const described = one.properties.map(([name, _]) => [name, _.tsType ?? (saysNothing(_) ? '' : idOf(_))])
        const id = JSON.stringify([one.required, one.excluded, described, one.isClosed])
        if (cases.has(id)) {
          cases.get(id)!.states.push(...one.states)
        } else {
          cases.set(id, {...one, states: [...one.states]})
        }
      }
      return [...cases.values()]
    }
    let cases = countImplied > MAX_EXCLUDED ? [] : merge()
    const isTooLong = () => cases.reduce((all, _) => all + _.excluded.length, 0) > MAX_EXCLUDED
    if (countImplied > MAX_EXCLUDED || isTooLong()) {
      found.forEach(one => (one.excluded = one.excluded.filter(_ => !impliedOf.get(one)!.has(_))))
      cases = merge()
    }
    if (isTooLong()) {
      found.forEach(_ => (_.excluded = []))
      cases = merge()
    }
    return {cases, news}
  }

  const statesOf = memo((key: string) => {
    const own = declared(key)
    // (a member that declares the property has a union of its own)
    const about = conditions.filter(_ => _ === schema || !declarationsOf(key, allOfs(_)).length)
    const values = own.map(_ => valuesOf(_, options)).find(_ => _ !== undefined)
    const absent = required.has(key) ? [] : ([ABSENT] as const)
    const tested =
      isSimple || values || !own.every(_ => isPrimitive(_, options))
        ? []
        : [...testedValues(about, key)].filter(value => own.every(_ => isValid(_, value, patterns) !== false))
    return {
      about,
      states: [...(values ?? [PRESENT]), ...absent] as State[],
      // (a value that is tested for also fits the type of the others)
      withOther: tested.length ? ([...tested, OTHER, ...absent] as State[]) : undefined,
    }
  })
  const tested = [...new Set(conditions.flatMap(_ => [...keysIn(_)]))].filter(
    _ => declared(_).length > 0 && !isDefaulted(_),
  )
  const unions: Union[] = []
  // (a property gets a type in one union only, so first those that tell all values apart)
  for (const key of [...tested.filter(_ => !statesOf(_).withOther), ...tested.filter(_ => statesOf(_).withOther)]) {
    const {about, withOther} = statesOf(key)
    let {states} = statesOf(key)
    let found = withOther && findCases(key, about, withOther)
    if (found?.cases.every(_ => !_.states.includes(OTHER) || saysSomething(_))) {
      states = withOther!
    } else {
      found = findCases(key, about, states)
    }
    const {cases, news} = found!
    news.forEach(_ => typed.add(_))
    if (cases.some(saysSomething)) {
      if (cases.length === 1 && cases[0].states.length === states.length) {
        cases[0].states = [PRESENT, ABSENT] // (then it doesn't matter what the property is)
      }
      const own = declared(key)
      unions.push({key, isReadOnly: own.every(isReadOnly), description: describe(key) || undefined, cases})
    }
  }
  return unions
}

function saysSomething({required, excluded, properties, isClosed}: Case): boolean {
  return required.length > 0 || excluded.length > 0 || properties.length > 0 || isClosed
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

/** The same for many keys: reads the schemas once */
function declarationsIn(schemas: Iterable<Schema>): (key: string) => Schema[] {
  const all = new Map<string, Schema[]>()
  for (const {properties} of schemas) {
    for (const [key, one] of Object.entries(isPlainObject(properties) ? properties! : {})) {
      if (all.has(key)) {
        all.get(key)!.push(one)
      } else {
        all.set(key, [one])
      }
    }
  }
  return key => all.get(key) ?? []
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

const NO_PROPERTIES = {}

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

/** The `then` or the `else` of `schema`, if it is certain which one counts */
function branchOf(schema: Schema, key: string, state: State, patterns: Patterns): unknown {
  const isMet = schema.if === undefined ? undefined : isValid(schema.if, state, patterns, key)
  return isMet === undefined ? undefined : isMet ? schema.then : schema.else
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
  const {additionalProperties, allOf, dependencies, not, patternProperties, properties, required} = schema as Schema
  if (additionalProperties === false && patternProperties === undefined) {
    demands.allowed.push(isPlainObject(properties) ? properties! : NO_PROPERTIES)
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
  return [...(Array.isArray(allOf) ? allOf : []), branchOf(schema as Schema, key, state, patterns)].every(_ =>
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
  const isMaybeNull = state === null || (key === undefined && state === OTHER)
  if (!isPlainObject(schema) || seen.includes(schema) || (isMaybeNull && 'nullable' in (schema as Schema))) {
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

/** Takes simpler unions, or none, where they have too many combinations together, through `allOf`, `anyOf` and `oneOf` */
function leaveOutTooMany(schemas: Schema[], unions: Map<Schema, Union[]>, simpler: ReadonlyMap<Schema, Union[]>): void {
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
  const setUnions = (schema: Schema, own: Union[]) => {
    unions[own.length ? 'set' : 'delete'](schema, own)
    count = counter(unions)
  }
  for (const schema of schemas) {
    if (!isTooMany(schema, MAX_COMBINATIONS)) {
      continue
    }
    const all = [...everythingIn(schema)].filter(_ => unions.has(_))
    const sizeOf = (own: Union[]) => product(own.map(_ => _.cases.length))
    const full = all
      .map(one => ({one, own: unions.get(one)!}))
      .filter(({one, own}) => sizeOf(own) > sizeOf(simpler.get(one)!))
    full.forEach(({one}) => unions[simpler.get(one)!.length ? 'set' : 'delete'](one, simpler.get(one)!))
    count = counter(unions)
    const together = all.filter(_ => unions.has(_))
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
    // (some may fit after all, but not where the simpler ones didn't)
    for (const {one, own} of full.slice(0, MAX_RETRIES)) {
      const max = isOwn(one) ? MAX_COMBINATIONS : MAX_COMBINATIONS_OF_NAMED
      const now = unions.get(one) ?? []
      if (now.length === simpler.get(one)!.length && !isTooMany(schema, max)) {
        setUnions(one, own)
        if (isTooMany(schema, max)) {
          setUnions(one, now)
        }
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
