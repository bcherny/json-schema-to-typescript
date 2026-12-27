import {DESCRIPTIVE_KEYWORDS, STRUCTURAL_KEYWORDS} from './keywords'
import {findParts, hasOwnKeys, isClosedObject, membersOf} from './members'
import {Options} from './'
import type {DereferencedPaths} from './resolver'
import {saidTypes} from './saidTypes'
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

/** What a `then` or `else` adds to the type of the object */
interface Branch {
  /** The branch itself, if it can be a member of an intersection as it is */
  whole?: Schema
  /** Otherwise, what can be said of some properties without a risk */
  properties: [name: string, schema: unknown][]
  required: string[]
}

/** An object where the property has one of the `values` */
interface Case {
  values: (Value | typeof ABSENT)[]
  branches: Branch[]
}

/** The cases for the values of one property */
interface Union {
  key: string
  cases: Case[]
  /** The schemas whose `if` is in it */
  conditions: Schema[]
}

/** What the branches of a schema have to agree with */
interface Context {
  schema: Schema
  /** What the schema and its members say of each property */
  listed: Map<string, unknown[]>
  /** Whether the object can only have the keys that are listed */
  isClosed: boolean
  isNamed: (schema: Schema) => boolean
  options: Options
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
 * The union only has to add to the type, so a branch may be told in part (see `readBranch`). What TypeScript can't
 * intersect with the rest is left out, or else valid objects wouldn't fit, or ones with unknown keys would.
 *
 * It runs before the normalizer's rules, so that an `if` is read as it was written. Returns whether it changed anything.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2
 */
export function applyConditions(
  rootSchema: Schema,
  schemas: Schema[],
  dereferencedPaths: DereferencedPaths,
  options: Options,
): boolean {
  if (!schemas.some(_ => _.if !== undefined)) {
    return false
  }
  const bases = new Set(schemas.flatMap(_ => _.extends as Schema | Schema[]))
  const isNamed = (_: Schema) => Boolean(_[Shared] || _.title || _.$id || dereferencedPaths.has(_))
  const known = new Map<Schema, boolean>()
  const isClosed = (_: Schema) => isClosedObject(_, {...options, additionalProperties: true}, known)
  const closedParts = findParts(rootSchema, schemas, isClosed)
  const unions = new Map<Schema, Union[]>()
  for (const schema of schemas) {
    if (canHaveCases(schema) && !bases.has(schema)) {
      const own = findUnions(schema, () => ({
        schema,
        listed: listProperties(schema),
        isClosed: isClosed(schema) || closedParts.has(schema),
        isNamed,
        options,
      }))
      if (own.length) {
        unions.set(schema, own)
      }
    }
  }
  leaveOutTooMany(schemas, unions)

  const placed = new Set<unknown>()
  for (const [schema, own] of unions) {
    const done = new Set(own.flatMap(_ => _.conditions))
    const {allOf} = schema
    schema.allOf = [
      ...(allOf ?? []).filter(_ => !done.has(_)),
      ...own.map(_ => ({anyOf: _.cases.map(one => toMember(schema, _.key, one, options, placed))}) as Schema),
    ]
    if (done.has(schema)) {
      delete schema.if
      delete schema.then
      delete schema.else
    }
  }
  return unions.size > 0
}

/** Whether `schema` is only for objects, and lists some of their properties */
function canHaveCases(schema: Schema): boolean {
  return (
    isPlainObject(schema) &&
    hasOwnKeys(schema) &&
    ['tsType', 'enum', 'const', 'propertyNames'].every(_ => schema[_] === undefined) &&
    (schema.allOf === undefined || Array.isArray(schema.allOf)) &&
    saidTypes(schema)?.types.every(_ => _ === 'object') === true
  )
}

function findUnions(schema: Schema, getContext: () => Context): Union[] {
  const byKey = new Map<string, Schema[]>()
  for (const one of [schema, ...(schema.allOf ?? [])]) {
    const key = isPlainObject(one) ? readCondition(one.if)?.key : undefined
    if (key !== undefined && hasOwn(schema.properties!, key)) {
      byKey.set(key, [...(byKey.get(key) ?? []), one])
    }
  }
  if (!byKey.size) {
    return []
  }

  const context = getContext()
  const isJustCondition = (_: Schema) =>
    isPlainObject(_) && !context.isNamed(_) && Object.keys(_).every(_ => CONDITION_KEYWORDS.has(_) || isDescriptive(_))
  const read = new Map<Schema, Branch | undefined>()
  const readOnce = (_: Schema) => {
    if (!read.has(_)) {
      read.set(_, readBranch(_, context))
    }
    return read.get(_)
  }
  return [...byKey].flatMap(([key, all]) => {
    const conditions = all.filter(_ => _ === schema || isJustCondition(_))
    const known = valuesOf(schema.properties![key])
    // (a literal is no member of a TypeScript enum)
    if (!known?.length || context.listed.get(key)!.some(_ => hasOwnType(_, context.options))) {
      return []
    }
    const isRequired = Array.isArray(schema.required) && schema.required.includes(key)
    const cases: Case[] = []
    for (const value of [...known, ...(isRequired ? [] : [ABSENT])] as Case['values']) {
      const schemas = conditions.map(_ => whatHolds(_, key, value, isJustCondition))
      if (schemas.includes(false)) {
        continue // (no object has this value)
      }
      const branches = [...new Set(schemas as (Schema | undefined)[])]
        .map(_ => _ && readOnce(_))
        .filter(_ => _ !== undefined)
      const same = cases.find(
        _ => _.branches.length === branches.length && branches.every(one => _.branches.includes(one)),
      )
      if (same) {
        same.values.push(value)
      } else {
        cases.push({values: [value], branches})
      }
    }
    return cases.some(_ => _.branches.length) ? [{key, cases, conditions}] : []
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
): Schema | false | undefined {
  // (a loop, as a chain can be long)
  for (let one = schema; ;) {
    const {allowsAbsent, values} = readCondition(one.if)!
    const next: unknown = (value === ABSENT ? allowsAbsent : values.has(value)) ? one.then : one.else
    if (next === false) {
      return false
    }
    if (!isPlainObject(next)) {
      return undefined
    }
    if (!isJustCondition(next as Schema) || readCondition((next as Schema).if)?.key !== key) {
      return next as Schema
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
function testedValues(schema: unknown, canNest = true): readonly unknown[] | undefined {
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
        : canNest && (keyword === 'anyOf' || keyword === 'oneOf') && Array.isArray(value)
          ? flatOrNone(value.map(_ => testedValues(_, false)))
          : undefined
  return others.length === 1 && values?.every(isLiteral) ? values : undefined
}

/** All values that `schema` allows, and maybe some that it doesn't, unless they are too many to list */
function valuesOf(schema: Schema, seen: ReadonlySet<Schema> = new Set()): Value[] | undefined {
  if (!isPlainObject(schema) || seen.has(schema) || schema.tsType !== undefined || 'tsEnumNames' in schema) {
    return undefined
  }
  const listed: unknown = 'const' in schema ? [schema.const] : schema.enum
  const others = schema.nullable === true ? [null] : []
  if (listed !== undefined) {
    return Array.isArray(listed) && listed.every(isLiteral) ? [...new Set([...listed, ...others])] : undefined
  }
  const types = [schema.type ?? []].flat()
  if (types.length && types.every(_ => _ === 'boolean' || _ === 'null')) {
    return [...types.flatMap(_ => (_ === 'null' ? [null] : [true, false])), ...others]
  }
  const within = new Set([...seen, schema])
  for (const members of [schema.anyOf, schema.oneOf]) {
    const values = Array.isArray(members) ? flatOrNone(members.map(_ => valuesOf(_, within))) : undefined
    if (values) {
      return [...new Set([...values, ...others])]
    }
  }
  const all = Array.isArray(schema.allOf) ? schema.allOf : []
  return all.map(_ => valuesOf(_, within)).find(_ => _ !== undefined)
}

function flatOrNone<T>(lists: (readonly T[] | undefined)[]): T[] | undefined {
  return lists.every(_ => _ !== undefined) ? lists.flat() : undefined
}

function isLiteral(value: unknown): value is Value {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

/**
 * What a branch adds to the type. One that has a name, or that says more than which properties there are, becomes a member
 * of an intersection as it is, if nothing in it is a problem there. Of others, its `properties` and `required` are read.
 */
function readBranch(branch: Schema, context: Context): Branch | undefined {
  const {isClosed, isNamed, listed, options, schema} = context
  if (saidTypes(branch)?.types.some(_ => _ !== 'object')) {
    return undefined
  }
  const isPlain = Object.keys(branch).every(
    _ => ['properties', 'required', 'type', 'additionalProperties'].includes(_) || !shapes(_, branch),
  )
  // (an open member would open a closed object)
  const isOpen = !isClosed && options.additionalProperties
  if (isOpen && (!isPlain || (isNamed(branch) && saysMore(branch))) && fitsBeside(branch, context)) {
    return {whole: branch, properties: [], required: []}
  }

  const properties = Object.entries(isPlainObject(branch.properties) ? branch.properties! : {}).filter(([name, one]) =>
    listed.has(name)
      ? listed.get(name)!.every(_ => _ !== one && !saysTheSame(one, _) && canNarrow(one, _, options))
      : !isClosed && !(isPlainObject(one) && isShapeless(one)) && (one as unknown) !== true,
  )
  // (its type would be `unknown`, not what the schema says of other keys)
  const hasOtherKeys = !isPlainObject(schema.additionalProperties) && schema.patternProperties === undefined
  const isKnown = (_: string) => Array.isArray(schema.required) && schema.required.includes(_)
  const required = readRequired(branch).filter(
    _ => !isKnown(_) && (listed.has(_) || (!isClosed && (hasOtherKeys || properties.some(([name]) => name === _)))),
  )
  return properties.length || required.length ? {properties, required} : undefined
}

function readRequired({required}: Schema): string[] {
  const names: unknown = required
  return Array.isArray(names) ? names.filter(_ => typeof _ === 'string') : []
}

/** Whether a keyword makes a difference to the type */
function shapes(keyword: string, schema: Schema): boolean {
  return (
    STRUCTURAL_KEYWORDS.has(keyword) ||
    ['dependentRequired', 'dependencies', '$ref'].includes(keyword) ||
    (keyword === 'not' && isPlainObject(schema.not) && schema.not!.required !== undefined)
  )
}

function saysMore(schema: Schema): boolean {
  return Object.keys(schema).some(_ => _ !== 'type' && _ !== 'additionalProperties' && shapes(_, schema))
}

/** Whether `branch` can be intersected with the schema */
function fitsBeside(branch: Schema, {schema, listed, options}: Context): boolean {
  const hasOtherKeys = !isPlainObject(schema.additionalProperties) && schema.patternProperties === undefined
  const reached = new Set([branch])
  for (const one of reached) {
    // (a type that leads to itself through nothing but intersections and unions is an error)
    if (one === schema) {
      return false
    }
    for (const part of [...membersOf(one), one.then, one.else]) {
      if (isPlainObject(part)) {
        reached.add(part as Schema)
      }
    }
  }
  const own = listProperties(branch)
  return (
    [...own].every(([name, all]) =>
      (listed.get(name) ?? []).every(known =>
        all.every(one => one === known || (canNarrow(one, known, options) && !isReadonly(known, options))),
      ),
    ) &&
    (hasOtherKeys || [...reached].flatMap(readRequired).every(_ => listed.has(_) || own.has(_)))
  )
}

/** What `schema` and its members, at any depth, say of each property */
function listProperties(schema: Schema): Map<string, unknown[]> {
  const listed = new Map<string, unknown[]>()
  const all = new Set([schema])
  for (const one of all) {
    for (const [name, value] of Object.entries(isPlainObject(one.properties) ? one.properties! : {})) {
      listed.set(name, [...(listed.get(name) ?? []), value])
    }
    membersOf(one).forEach(_ => all.add(_))
  }
  return listed
}

/** Whether the type of `schema` can be intersected with that of `known`, which is for the same property */
function canNarrow(schema: unknown, known: unknown, options: Options): boolean {
  if (schema === false) {
    return true
  }
  if (!isPlainObject(schema) || isShapeless(schema as Schema)) {
    return false // (it says nothing, except by a `default`)
  }
  if ([schema, known].some(one => reaches(one, _ => hasOwnType(_, options)))) {
    return false // (a literal or a `string` is no `Date`, and no member of a TypeScript enum)
  }
  if (!isPlainObject(known) || isShapeless(known as Schema)) {
    return true
  }
  const isBare = Object.keys(known as Schema).every(_ => _ === 'type' || !STRUCTURAL_KEYWORDS.has(_))
  const hasKeys = (_: Schema) => saidTypes(_)?.types.includes('object') === true
  if (reaches(schema, hasKeys)) {
    // TypeScript accepts unknown keys in an intersection as soon as one member has an index signature
    return isBare && options.additionalProperties && (known as Schema).type === 'object'
  }
  // TypeScript reads `['a']` as a `string[]`, not as a `[unknown] & 'a'[]`
  const isList = (_: Schema) => saidTypes(_)?.types.includes('array') === true || _.minItems !== undefined
  return !reaches(schema, isList) || !reaches(known, _ => _.enum !== undefined || _.const !== undefined)
}

/** Whether `schema` only repeats the type that `known` has */
function saysTheSame(schema: unknown, known: unknown): boolean {
  return (
    isPlainObject(schema) &&
    isPlainObject(known) &&
    (schema as Schema).type === (known as Schema).type &&
    Object.keys(schema as Schema).every(_ => _ === 'type' || !STRUCTURAL_KEYWORDS.has(_))
  )
}

/** Whether `schema` has a TypeScript type that isn't made of literals, such as an enum */
function hasOwnType(schema: unknown, {formatTypes, inferStringEnumKeysFromValues}: Options): boolean {
  return reaches(
    schema,
    _ =>
      _.tsType !== undefined ||
      _.tsEnumNames !== undefined ||
      (inferStringEnumKeysFromValues && Array.isArray(_.enum)) ||
      (typeof _.format === 'string' && formatTypes !== undefined && hasOwn(formatTypes, _.format)),
  )
}

function isReadonly(schema: unknown, options: Options): boolean {
  return options.readonlyKeyword && isPlainObject(schema) && (schema as Schema).readOnly === true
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
    const {additionalProperties, allOf, anyOf, items, oneOf, prefixItems, properties} = one as Schema
    for (const parts of [
      additionalProperties,
      allOf,
      anyOf,
      items,
      oneOf,
      prefixItems,
      Object.values(properties ?? {}),
    ]) {
      ;[parts].flat().forEach(_ => reached.add(_))
    }
  }
  return false
}

/** The schema of an object with the values, as `{properties: {kind: {enum: ['a']}, size: …}, required: ['kind', 'size']}` */
function toMember(
  whole: Schema,
  key: string,
  {values, branches}: Case,
  options: Options,
  placed: Set<unknown>,
): Schema {
  const keep = (name: string, schema: unknown): unknown =>
    isPlainObject(schema) && isReadonly(hasOwn(whole.properties!, name) && whole.properties![name], options)
      ? {...(schema as Schema), readOnly: true}
      : schema
  /** (a schema that is in more than one place gets a name, if it is an enum or an object) */
  const place = <T>(schema: T): T => {
    if (isPlainObject(schema) && placed.has(schema)) {
      markShared(schema as Schema)
    }
    placed.add(schema)
    return schema
  }

  const present = values.filter(_ => _ !== ABSENT)
  const properties = new Map<string, unknown>([[key, present.length > 0 && keep(key, {enum: present})]])
  const required = new Set(present.length === values.length ? [key] : [])
  const rest: Schema[] = []
  for (const branch of branches) {
    if (branch.whole) {
      rest.push(place(branch.whole))
    }
    for (const [name, schema] of branch.properties) {
      if (properties.has(name)) {
        if (name !== key) {
          rest.push({properties: {[name]: place(keep(name, schema))}} as unknown as Schema)
        }
      } else {
        properties.set(name, place(keep(name, schema)))
      }
    }
    branch.required.forEach(_ => required.add(_))
  }
  const own = Object.fromEntries(properties)
  for (const [name, schema] of properties) {
    if (isPlainObject(schema) && (schema as Schema)[WrittenIn]?.properties && !(schema as Schema)[Shared]) {
      // (so that types in it are named after where they are)
      const value = {properties: own, key: name}
      Object.defineProperty(schema, WrittenIn, {configurable: true, enumerable: false, value})
    }
  }
  return {
    ...(whole.type === 'object' && {type: 'object'}),
    properties: own,
    required: [...required],
    ...(rest.length && {allOf: rest}),
  } as unknown as Schema
}

/** Removes unions that together have too many combinations */
function leaveOutTooMany(schemas: Schema[], unions: Map<Schema, Union[]>): void {
  let known = new Map<Schema, number>()
  const sum = (list: unknown) =>
    Array.isArray(list) && list.length ? list.reduce<number>((all, _) => all + count(_ as Schema), 0) : 1
  const factorsOf = (schema: Schema): number[] => [
    ...(unions.get(schema) ?? []).map(({cases}) =>
      cases.reduce((all, {branches}) => all + branches.reduce((one, _) => one * (_.whole ? count(_.whole) : 1), 1), 0),
    ),
    ...(Array.isArray(schema.allOf) ? schema.allOf : []).map(count),
    sum(schema.anyOf),
    sum(schema.oneOf),
  ]
  const count = (schema: Schema): number => {
    if (!isPlainObject(schema)) {
      return 1
    }
    if (!known.has(schema)) {
      known.set(schema, 1) // (for one that leads to itself)
      known.set(
        schema,
        factorsOf(schema).reduce((all, _) => all * _, 1),
      )
    }
    return known.get(schema)!
  }
  const isTooMany = (schema: Schema) => {
    const factors = factorsOf(schema).filter(_ => _ > 1)
    return factors.length > 1 && factors.reduce((all, _) => all * _, 1) > MAX_COMBINATIONS
  }
  for (const schema of unions.size ? schemas : []) {
    const all = new Set([schema])
    for (const one of isTooMany(schema) ? all : []) {
      if (unions.delete(one)) {
        known = new Map()
        if (!isTooMany(schema)) {
          break
        }
      }
      membersOf(one).forEach(_ => all.add(_))
    }
  }
}
