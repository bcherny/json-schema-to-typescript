import {DESCRIPTIVE_KEYWORDS} from './keywords'
import {hasOwnKeys, membersOf} from './members'
import {Options} from './'
import type {DereferencedPaths} from './resolver'
import {LinkedJSONSchema, markShared, Shared, WrittenIn} from './types/JSONSchema'
import {isShapeless} from './typesOfSchema'
import {hasOwn, isPlainObject} from './utils'

type Schema = LinkedJSONSchema
/** A value that TypeScript has a literal type for */
type Value = string | number | boolean | null
const ABSENT = Symbol('ABSENT')

/** TypeScript works out every combination of the unions in an intersection, and gets slow if there are many */
const MAX_COMBINATIONS = 100

/** An `if` that tests whether one property has one of some values */
interface Condition {
  key: string
  values: ReadonlySet<unknown>
  /** Whether it holds if the property is missing. (`properties` say nothing about one that is) */
  allowsAbsent: boolean
}

/** What holds for an object where the property has one of the `values` */
interface Case {
  values: (Value | typeof ABSENT)[]
  schemas: Schema[]
}

/**
 * Turns `if`, `then` and `else` into a union, if the `if` tests one property for certain values and the schema lists all
 * values that it can have:
 *
 *     {
 *       properties: {kind: {enum: ['a', 'b', 'c']}},
 *       if: {properties: {kind: {const: 'a'}}, required: ['kind']},
 *       then: {properties: {size: {type: 'number'}}, required: ['size']}
 *     }
 *     ({kind: 'a'; size: number} | {kind?: 'b' | 'c'}) & {kind?: 'a' | 'b' | 'c'}
 *
 * The same `if`s in an `allOf` count too. All that test the same property make one union. Any other `if` is ignored: what
 * it requires can't go in the type without the condition.
 *
 * It runs before the normalizer's rules, so that an `if` is read as it was written.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2
 */
export function applyConditions(schemas: Schema[], dereferencedPaths: DereferencedPaths, options: Options): boolean {
  if (!schemas.some(_ => _.if !== undefined)) {
    return false
  }
  const bases = new Set(schemas.flatMap(_ => _.extends as Schema | Schema[]))
  const isNamed = (_: Schema) => Boolean(_[Shared] || _.title || _.$id || dereferencedPaths.has(_))
  const unions = new Map<Schema, Union[]>()
  for (const schema of schemas) {
    const own = canHaveCases(schema) && !bases.has(schema) ? findUnions(schema, options, isNamed) : []
    if (own.length) {
      unions.set(schema, own)
    }
  }
  leaveOutTooMany(schemas, unions)

  const placed = new Set<unknown>()
  for (const [schema, own] of unions) {
    const done = new Set(own.flatMap(_ => _.conditions))
    const {allOf} = schema
    schema.allOf = [
      ...(allOf ?? []).filter(_ => !done.has(_)),
      ...own.map(_ => ({anyOf: _.cases.map(one => toMember(schema, _.key, one, isNamed, placed))}) as Schema),
    ]
    if (done.has(schema)) {
      delete schema.if
      delete schema.then
      delete schema.else
    }
  }
  return unions.size > 0
}

/** The cases for the values of one property */
interface Union {
  key: string
  cases: Case[]
  /** The schemas whose `if` is in it */
  conditions: Schema[]
}

function canHaveCases(schema: Schema): boolean {
  return (
    isPlainObject(schema) &&
    hasOwnKeys(schema) &&
    ['tsType', 'enum', 'const'].every(_ => schema[_] === undefined) &&
    (schema.allOf === undefined || Array.isArray(schema.allOf))
  )
}

function findUnions(schema: Schema, options: Options, isNamed: (schema: Schema) => boolean): Union[] {
  const isJustCondition = (_: Schema) =>
    isPlainObject(_) && !isNamed(_) && Object.keys(_).every(_ => CONDITION_KEYWORDS.has(_) || isDescriptive(_))
  const byKey = new Map<string, Schema[]>()
  for (const one of [schema, ...(schema.allOf ?? []).filter(isJustCondition)]) {
    const key = readCondition(one.if)?.key
    if (key !== undefined) {
      byKey.set(key, [...(byKey.get(key) ?? []), one])
    }
  }

  return [...byKey].flatMap(([key, conditions]) => {
    const known = hasOwn(schema.properties!, key) ? valuesOf(schema.properties![key], options) : undefined
    if (!known?.length) {
      return []
    }
    const isRequired = Array.isArray(schema.required) && schema.required.includes(key)
    const cases: Case[] = []
    for (const value of [...known, ...(isRequired ? [] : [ABSENT])] as Case['values']) {
      const schemas = conditions.flatMap(_ => whatHolds(_, key, value, isJustCondition))
      if (schemas.includes(false)) {
        continue // (no object has this value)
      }
      const told = [...new Set(schemas as Schema[])].filter(_ => saysMore(_, schema))
      const same = cases.find(_ => _.schemas.length === told.length && told.every(one => _.schemas.includes(one)))
      if (same) {
        same.values.push(value)
      } else {
        cases.push({values: [value], schemas: told})
      }
    }
    return cases.some(_ => _.schemas.length) ? [{key, cases, conditions}] : []
  })
}

const CONDITION_KEYWORDS = new Set(['if', 'then', 'else'])

function isDescriptive(keyword: string): boolean {
  return DESCRIPTIVE_KEYWORDS.has(keyword)
}

/** What `if`, `then` and `else` say of an object with that `value`. An `else` with only another `if` is read too */
function whatHolds(
  schema: Schema,
  key: string,
  value: Case['values'][number],
  isJustCondition: (schema: Schema) => boolean,
): (Schema | false)[] {
  // (a loop, as a chain can be long)
  for (let one = schema; ;) {
    const {allowsAbsent, values} = readCondition(one.if)!
    const next: unknown = (value === ABSENT ? allowsAbsent : values.has(value)) ? one.then : one.else
    if (next === false) {
      return [false]
    }
    if (!isPlainObject(next)) {
      return []
    }
    if (!isJustCondition(next as Schema) || readCondition((next as Schema).if)?.key !== key) {
      return [next as Schema]
    }
    one = next as Schema
  }
}

/** Reads `{properties: {kind: {const: 'a'}}, required: ['kind']}`, and nothing that says more */
function readCondition(schema: unknown): Condition | undefined {
  if (!isPlainObject(schema)) {
    return undefined
  }
  const {type, properties, required, ...others} = schema as Schema
  const [[key, tested], ...more] = isPlainObject(properties) ? Object.entries(properties!) : [[]]
  if (
    key === undefined ||
    more.length ||
    (type !== undefined && type !== 'object') ||
    (required !== undefined && !(Array.isArray(required) && required.every(_ => _ === key))) ||
    !Object.keys(others).every(isDescriptive)
  ) {
    return undefined
  }
  const values = testedValues(tested)
  return values && {key, values: new Set(values), allowsAbsent: !(required as unknown as string[] | undefined)?.length}
}

/** The values that `schema` allows, if it does nothing but list them */
function testedValues(schema: unknown): readonly unknown[] | undefined {
  if (!isPlainObject(schema)) {
    return undefined
  }
  const [[keyword, value], ...others] = [
    ...Object.entries(schema as Schema).filter(([_]) => !isDescriptive(_)),
    [] as unknown as [string, unknown],
  ]
  const values =
    keyword === 'const'
      ? [value]
      : keyword === 'enum' && Array.isArray(value)
        ? value
        : (keyword === 'anyOf' || keyword === 'oneOf') && Array.isArray(value)
          ? flatOrNone(value.map(testedValues))
          : undefined
  return others.length === 1 && values?.every(isLiteral) ? values : undefined
}

/** All values that `schema` allows, and maybe some that it doesn't, unless they are too many to list */
function valuesOf(schema: Schema, options: Options, seen: ReadonlySet<Schema> = new Set()): Value[] | undefined {
  if (!isPlainObject(schema) || seen.has(schema) || schema.tsType !== undefined || 'tsEnumNames' in schema) {
    return undefined
  }
  const listed: unknown = 'const' in schema ? [schema.const] : schema.enum
  const others = schema.nullable === true ? [null] : []
  if (listed !== undefined) {
    // (a literal is no member of a TypeScript enum)
    const isEnum = options.inferStringEnumKeysFromValues && schema.enum !== undefined
    return !isEnum && Array.isArray(listed) && listed.every(isLiteral)
      ? [...new Set([...listed, ...others])]
      : undefined
  }
  const types = [schema.type ?? []].flat()
  if (types.length && types.every(_ => _ === 'boolean' || _ === 'null')) {
    return [...types.flatMap(_ => (_ === 'null' ? [null] : [true, false])), ...others]
  }
  const within = new Set([...seen, schema])
  for (const members of [schema.anyOf, schema.oneOf]) {
    const values = Array.isArray(members) ? flatOrNone(members.map(_ => valuesOf(_, options, within))) : undefined
    if (values) {
      return [...new Set([...values, ...others])]
    }
  }
  const all = Array.isArray(schema.allOf) ? schema.allOf : []
  return all.map(_ => valuesOf(_, options, within)).find(_ => _ !== undefined)
}

function flatOrNone<T>(lists: (readonly T[] | undefined)[]): T[] | undefined {
  return lists.every(_ => _ !== undefined) ? lists.flat() : undefined
}

function isLiteral(value: unknown): value is Value {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

/** Whether `schema` makes a difference to the type of an object that is a `whole` */
function saysMore(schema: Schema, whole: Schema): boolean {
  const {properties, required, type, ...others} = schema
  const isKnown = (key: unknown) => Array.isArray(whole.required) && whole.required.includes(key as string)
  return (
    !Object.keys(others).every(isDescriptive) ||
    (type !== undefined && type !== 'object') ||
    (Array.isArray(required) && !required.every(isKnown)) ||
    Object.entries(properties ?? {}).some(([key, _]) => !isPlainObject(_) || !(isShapeless(_) || opens(_, key, whole)))
  )
}

/**
 * Whether the `value` of a property would undo what the `whole` says of it: TypeScript accepts unknown keys in an
 * intersection as soon as one member has an index signature
 */
function opens(value: unknown, key: string, whole: Schema): boolean {
  return (
    hasOwn(whole.properties!, key) &&
    reaches(value, _ => _.additionalProperties !== false && (_.type === 'object' || hasOwnKeys(_))) &&
    reaches(whole.properties![key], _ => _.additionalProperties === false)
  )
}

/** Whether `schema`, or a schema for a part of its values, passes the `test` */
function reaches(schema: unknown, test: (schema: Schema) => boolean): boolean {
  const reached = new Set([schema])
  for (const one of reached) {
    if (!isPlainObject(one)) {
      continue
    }
    if (test(one as Schema)) {
      return true
    }
    const {additionalProperties, allOf, anyOf, items, oneOf, properties} = one as Schema
    for (const parts of [additionalProperties, allOf, anyOf, items, oneOf, Object.values(properties ?? {})]) {
      ;[parts].flat().forEach(_ => reached.add(_))
    }
  }
  return false
}

/** The schema of an object with the values, as `{properties: {kind: {enum: ['a']}, size: …}, required: ['kind', 'size']}` */
function toMember(
  whole: Schema,
  key: string,
  {values, schemas}: Case,
  isNamed: (schema: Schema) => boolean,
  placed: Set<unknown>,
): Schema {
  const present = values.filter(_ => _ !== ABSENT)
  const properties: Record<string, unknown> = {[key]: present.length > 0 && {enum: present}}
  const required = new Set(present.length === values.length ? [key] : [])
  const rest: Schema[] = []
  let isClosed = false
  const isListed = (_: unknown) =>
    _ === true || (isPlainObject(_) && isShapeless(_ as Schema)) || present.every(one => testedValues(_)?.includes(one))
  for (const schema of schemas) {
    const own = schema.properties ?? {}
    // (that the object has the property is said)
    const isKnown = (name: string) => name === key && isListed(own[name])
    const canInline = isJustProperties(schema) && (schema.additionalProperties === undefined || schemas.length === 1)
    const said = Object.entries(own).filter(([name, _]) => !isKnown(name) && !opens(_, name, whole))
    if (isNamed(schema) || !canInline || said.some(([_]) => hasOwn(properties, _))) {
      if (!Object.entries(own).some(([name, _]) => opens(_, name, whole))) {
        markShared(schema)
        rest.push(schema)
      }
      continue
    }
    isClosed = schema.additionalProperties === false
    for (const [name, value] of said) {
      properties[name] = value
      if (!isPlainObject(value)) {
        continue
      }
      if (placed.has(value)) {
        markShared(value)
      } else if ((value as Schema)[WrittenIn]?.properties === own) {
        // (so that types in it are named after where they are)
        const place = {properties, key: name}
        Object.defineProperty(value, WrittenIn, {configurable: true, enumerable: false, value: place})
      }
      placed.add(value)
    }
    ;((schema.required as unknown as string[] | undefined) ?? []).forEach(_ => required.add(_))
  }
  return {
    ...(whole.type === 'object' && {type: 'object'}),
    properties,
    required: [...required],
    ...(isClosed && {additionalProperties: false}),
    ...(rest.length && {allOf: rest}),
  } as unknown as Schema
}

/** Whether `schema` does nothing but list properties */
function isJustProperties({additionalProperties, properties, required, type, ...others}: Schema): boolean {
  return (
    (additionalProperties === undefined || additionalProperties === false) &&
    (type === undefined || type === 'object') &&
    (properties === undefined || isPlainObject(properties)) &&
    (required === undefined || Array.isArray(required)) &&
    Object.keys(others).every(isDescriptive)
  )
}

/** Removes the unions of the schemas that together, through `allOf`, `anyOf` and `oneOf`, have too many combinations */
function leaveOutTooMany(schemas: Schema[], unions: Map<Schema, Union[]>): void {
  if (!unions.size) {
    return
  }
  for (const schema of schemas) {
    const together = new Set([schema])
    let combinations = 1
    for (const one of together) {
      unions.get(one)?.forEach(_ => (combinations *= _.cases.length))
      for (const members of [one.anyOf, one.oneOf]) {
        if (Array.isArray(members) && members.length) {
          combinations *= members.length
        }
      }
      membersOf(one).forEach(_ => together.add(_))
    }
    if (combinations > MAX_COMBINATIONS && [...together].some(_ => unions.get(_)?.length)) {
      const most = Math.max(...[...together].flatMap(_ => (unions.get(_) ?? []).map(_ => _.cases.length)))
      if (combinations > most) {
        together.forEach(_ => unions.delete(_))
      }
    }
  }
}
