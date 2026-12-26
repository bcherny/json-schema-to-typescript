import {memoize} from './memoize'
import {typeName} from './names'
import {DereferencedPaths} from './resolver'
import {isPrimitive, LinkedJSONSchema, markShared, Shared} from './types/JSONSchema'
import {isShapeless} from './typesOfSchema'
import {hasOwn as hasOwnKey, isPlainObject, setOwn, testPattern, traverse} from './utils'

/**
 * `if`, `then` and `else`: https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2
 *
 * TypeScript has no conditions on values, but it has unions. This is what a schema with some `if`s becomes:
 *
 * 1. The `if`s that ask for the value of one property (or whether it is there) become one union, with a member for each
 *    group of values that the same branches apply to: `{kind: 'a'; size: number} | {kind: 'b' | 'c'}`. It grows with the
 *    number of `if`s, and doesn't multiply. For this, the schema has to list the values that the property can have.
 * 2. For any other `if` with both a `then` and an `else`: `Then | Else`.
 * 3. Otherwise, the properties that only the branches declare become optional ones of the schema.
 */

type Schema = LinkedJSONSchema | boolean
/** What a property can be: one of the values that the schema lists or an `if` asks for, another one, or not there */
type State = {value: unknown} | 'other' | 'absent'
interface Plan {
  /** The members of each union */
  unions: LinkedJSONSchema[][]
  /** The `if`s that no union stands for */
  rest: LinkedJSONSchema[]
}

/** TypeScript multiplies the unions in an intersection, and fails if there are too many combinations */
const MAX_COMBINATIONS = 1000

const ANNOTATIONS = ['$comment', 'title', 'description', 'default', 'examples', 'errorMessage']

function isObject(schema: unknown): schema is LinkedJSONSchema {
  return isPlainObject(schema)
}

function hasOwn(value: unknown, key: string): boolean {
  return isObject(value) && hasOwnKey(value, key)
}

function hasOnly(schema: object, keywords: string[]): boolean {
  return Object.keys(schema).every(_ => keywords.includes(_) || ANNOTATIONS.includes(_))
}

function hasCondition(schema: unknown): boolean {
  return hasOwn(schema, 'if') && (hasOwn(schema, 'then') || hasOwn(schema, 'else'))
}

function list(value: unknown): LinkedJSONSchema[] {
  return [value ?? []].flat().filter(isObject)
}

/** The schemas, and those that they apply with some keywords, and so on */
function closure(schemas: Iterable<LinkedJSONSchema>, keywords: string[]): Set<LinkedJSONSchema> {
  const all = new Set(schemas)
  for (const schema of all) {
    keywords.forEach(keyword => list(schema[keyword]).forEach(_ => all.add(_)))
  }
  return all
}

const ALWAYS = ['allOf', 'extends']
const MAYBE = [...ALWAYS, 'anyOf', 'oneOf']
const BRANCHES = [...MAYBE, 'then', 'else']

/**
 * The values that a property can have, if its schema lists them, and whether it is a TypeScript enum: `Kind.A` isn't
 * `'a'`, so then there is no telling the values apart in a type
 */
function valuesOf(
  schema: unknown,
  hasEnumNames: boolean,
  inside: unknown[] = [],
): {values?: unknown[]; isEnum: boolean} {
  if (!isObject(schema) || inside.includes(schema)) {
    return {isEnum: false}
  }
  inside = [...inside, schema]
  const {type, nullable} = schema
  const types: unknown[] = [type].flat()
  let isEnum =
    'tsType' in schema || 'tsEnumNames' in schema || (hasEnumNames && Array.isArray(schema.enum) && type === 'string')
  let values: unknown[] | undefined
  if (hasOwn(schema, 'const')) {
    values = [schema.const]
  } else if (Array.isArray(schema.enum)) {
    values = schema.enum
  } else if (types.every(_ => _ === 'boolean' || _ === 'null')) {
    values = types.flatMap(_ => (_ === 'null' ? [null] : [true, false]))
  }
  for (const member of list(schema.allOf)) {
    const known = valuesOf(member, hasEnumNames, inside)
    values ??= known.values
    isEnum ||= known.isEnum
  }
  for (const members of [schema.anyOf, schema.oneOf]) {
    const known = list(members).map(_ => valuesOf(_, hasEnumNames, inside))
    if (known.length && known.length === members?.length && known.every(_ => _.values)) {
      values ??= known.flatMap(_ => _.values!)
    }
    isEnum ||= known.some(_ => _.isEnum)
  }
  return {
    values: values?.every(_ => isPrimitive(_ as LinkedJSONSchema))
      ? [...values, ...(nullable === true ? [null] : [])]
      : undefined,
    isEnum,
  }
}

/** An `if` that is only about one property: that it has one of some values, or that it is there */
interface Condition {
  property: string
  values?: unknown[]
  isRequired: boolean
  /** `{"not": …}` */
  isNegated: boolean
}

function conditionOf(schema: LinkedJSONSchema, required: Set<string>): Condition | undefined {
  const isNegated = hasOwn(schema.if, 'not') && hasOnly(schema.if as object, ['not'])
  const condition = (isNegated ? (schema.if as LinkedJSONSchema).not : schema.if) as Schema
  if (!isObject(condition) || !hasOnly(condition, ['type', 'properties', 'required'])) {
    return
  }
  const {type = 'object', properties = {}, required: needed = []} = condition
  if (type !== 'object' || !isObject(properties) || !Array.isArray(needed)) {
    return
  }
  const names = new Set([...Object.keys(properties), ...needed.filter(_ => !required.has(_))])
  if (names.size !== 1) {
    return
  }
  const [property] = names
  const isRequired = (needed as string[]).includes(property)
  if (!hasOwn(properties, property)) {
    return {property, isRequired, isNegated}
  }
  const asked: unknown = properties[property]
  if (isObject(asked) && hasOnly(asked, ['type', 'enum', 'const', 'nullable'])) {
    const {values} = valuesOf(asked, false)
    const types: unknown[] = [asked.type ?? []].flat()
    if (values && (!types.length || values.every(_ => types.some(type => isOfType(_, type))))) {
      return {property, values, isRequired, isNegated}
    }
  }
}

function isOfType(value: unknown, type: unknown): boolean {
  return type === (value === null ? 'null' : typeof value) || (typeof value === 'number' && type === 'integer')
}

const withoutCondition = memoize((schema: LinkedJSONSchema): LinkedJSONSchema => {
  const {if: _if, then: _then, else: _else, ...rest} = schema
  return rest as LinkedJSONSchema
})

/** Changes the schemas in place. This has to see them as they were written, so it runs before the normalizer's rules */
export function applyConditionals(rootSchema: LinkedJSONSchema, paths: DereferencedPaths, hasEnumNames: boolean): void {
  /** By schema with some `if`s, in it or in its `allOf` */
  const conditionals = new Map<LinkedJSONSchema, LinkedJSONSchema[]>()
  /** The schemas that the one around them takes care of */
  const taken = new Set<LinkedJSONSchema>()
  /** The schemas around one that apply to the same value */
  const outer = new Map<LinkedJSONSchema, LinkedJSONSchema[]>()
  const isNamed = (schema: LinkedJSONSchema) =>
    paths.has(schema) || !!typeName(schema.title) || '$id' in schema || 'id' in schema || !!schema[Shared]
  traverse(rootSchema, schema => {
    if (!isObject(schema)) {
      return
    }
    for (const keyword of BRANCHES) {
      for (const inner of schema[keyword] === undefined ? [] : list(schema[keyword])) {
        if (!isNamed(inner) && !outer.has(inner)) {
          outer.set(inner, [schema, ...(outer.get(schema) ?? [])])
        }
      }
    }
    if (!taken.has(schema)) {
      const members = Array.isArray(schema.allOf) ? list(schema.allOf).filter(_ => hasCondition(_) && !isNamed(_)) : []
      members.forEach(_ => taken.add(_))
      const all = [...(hasCondition(schema) ? [schema] : []), ...members]
      if (all.length) {
        conditionals.set(schema, all)
      }
    }
  })
  if (!conditionals.size) {
    return
  }

  const planner = new Planner(conditionals, outer, isNamed, hasEnumNames)
  for (const schema of conditionals.keys()) {
    planner.planOf(schema)
  }
  planner.dropTooMany(rootSchema)
  // (all planned before any changes)
  const changes = [...conditionals.keys()].map(schema => planner.changesTo(schema))
  changes.forEach(_ => _())
  planner.markShared()
}

class Planner {
  private plans = new Map<LinkedJSONSchema, Plan>()
  /** How many members of a union each branch is in */
  private uses = new Map<LinkedJSONSchema, number>()

  constructor(
    private conditionals: ReadonlyMap<LinkedJSONSchema, LinkedJSONSchema[]>,
    private outer: ReadonlyMap<LinkedJSONSchema, LinkedJSONSchema[]>,
    private isNamed: (schema: LinkedJSONSchema) => boolean,
    private hasEnumNames: boolean,
  ) {}

  planOf(schema: LinkedJSONSchema): Plan {
    let plan = this.plans.get(schema)
    if (!plan) {
      plan = {unions: [], rest: []}
      this.plans.set(schema, plan)
      this.fill(plan, schema)
    }
    return plan
  }

  private fill(plan: Plan, schema: LinkedJSONSchema): void {
    const scope = new Scope(schema, this.outer.get(schema) ?? [])
    const byProperty = new Map<string, LinkedJSONSchema[]>()
    const others: LinkedJSONSchema[] = []
    for (const conditional of this.conditionals.get(schema) ?? []) {
      // A type can't be a union of itself and others
      const inside = closure(list([conditional.then, conditional.else]), BRANCHES)
      if (
        [schema, ...(this.outer.get(schema) ?? [])].some(_ => inside.has(_)) ||
        [...closure(list([conditional.then, conditional.else]), ['then', 'else'])].some(_ => this.clashes(_, scope))
      ) {
        plan.rest.push(conditional)
        continue
      }
      // (every condition on properties holds for a string)
      const property = scope.isOnlyObjects ? conditionOf(conditional, scope.required)?.property : undefined
      if (property === undefined) {
        others.push(conditional)
      } else {
        byProperty.set(property, [...(byProperty.get(property) ?? []), conditional])
      }
    }

    for (const [property, conditionals] of byProperty) {
      const union = this.unionByProperty(property, conditionals, scope)
      if (union) {
        plan.unions.push(union)
      } else {
        others.push(...conditionals)
      }
    }
    for (const conditional of others) {
      const members = ([conditional.then, conditional.else] as Schema[])
        .filter(_ => _ !== false)
        .map(_ => {
          if (isObject(_)) {
            return scope.isOnlyObjects ? this.memberOf([_], scope) : isTyped(_) ? _ : undefined
          }
        })
      // (a branch that says nothing allows whatever the other one does)
      if (members.length && members.every(_ => _ !== undefined)) {
        plan.unions.push(members as LinkedJSONSchema[])
      } else {
        plan.rest.push(conditional)
      }
    }
    plan.unions = plan.unions.filter(_ => _.length)
  }

  /** Whether a branch has other values for a property that is a TypeScript enum, or the reverse: nothing is both */
  private clashes(branch: LinkedJSONSchema, scope: Scope): boolean {
    if (this.isPlain(branch)) {
      return false // `memberOf` leaves out the property
    }
    const declared = new Map<string, Set<unknown>>()
    for (const {properties} of closure([branch, ...scope.always], MAYBE)) {
      Object.entries(properties ?? {}).forEach(([name, value]) =>
        declared.set(name, (declared.get(name) ?? new Set()).add(value)),
      )
    }
    return [...declared.values()].some(schemas => {
      const known = schemas.size > 1 ? [...schemas].map(_ => valuesOf(_, this.hasEnumNames)) : []
      return known.some(_ => _.isEnum) && known.filter(_ => _.isEnum || _.values).length > 1
    })
  }

  private isPlain(branch: LinkedJSONSchema): boolean {
    return (
      !this.isNamed(branch) &&
      hasOnly(branch, ['type', 'properties', 'required', 'additionalProperties']) &&
      (branch.type === undefined || branch.type === 'object') &&
      (branch.required === undefined || Array.isArray(branch.required)) &&
      !isObject(branch.additionalProperties)
    )
  }

  private unionByProperty(
    property: string,
    conditionals: LinkedJSONSchema[],
    scope: Scope,
  ): LinkedJSONSchema[] | undefined {
    const {required} = scope
    const asked = new Set<unknown>()
    const ask = (schema: LinkedJSONSchema) => {
      conditionOf(schema, required)?.values?.forEach(_ => asked.add(_))
      list([schema.then, schema.else]).forEach(_ => this.isElseIf(_, property, required) && ask(_))
    }
    conditionals.forEach(ask)
    const declared = scope.declarationsOf(property)
    const known = declared.map(_ => valuesOf(_, this.hasEnumNames))
    if (asked.size && known.some(_ => _.isEnum)) {
      return
    }

    const listed = known.find(_ => _.values)?.values
    const states: State[] = [
      ...(required.has(property) ? [] : (['absent'] as const)),
      ...[...new Set(listed ?? asked)].map(value => ({value})),
      ...(listed ? [] : (['other'] as const)),
    ]

    // The branches that apply in each state, and the states with the same ones
    const groups: {branches: LinkedJSONSchema[]; states: State[]}[] = []
    for (const state of states) {
      const branches = conditionals.flatMap(_ => this.branchesFor(_, state, property, required))
      if (branches.includes(false)) {
        continue // there is nothing that this value goes with
      }
      const said = (branches as LinkedJSONSchema[]).filter(_ => this.memberOf([_], scope) !== undefined)
      const group = groups.find(_ => _.branches.length === said.length && _.branches.every((_, i) => _ === said[i]))
      if (group) {
        group.states.push(state)
      } else {
        groups.push({branches: said, states: [state]})
      }
    }
    if (!groups.some(_ => _.branches.length) && groups.flatMap(_ => _.states).length === states.length) {
      return [] // the branches say nothing
    }
    // TypeScript can't say "any other string", so this one would allow what the others are there to forbid
    if (asked.size && groups.length > 1 && groups.some(_ => _.states.includes('other') && !_.branches.length)) {
      return
    }

    const isPresent = states.filter(_ => _ !== 'absent').length
    const isReadOnly = declared.some(_ => isObject(_) && _.readOnly === true)
    return groups.map(({branches, states}) => {
      const values = states.flatMap(_ => (typeof _ === 'object' ? [_.value] : []))
      const isAny = states.includes('other') || values.length === isPresent
      const value = values.length ? {enum: values, ...(isReadOnly && {readOnly: true})} : false
      const discriminant = closed(isAny ? {} : {[property]: value}, [
        ...(states.includes('absent') || (isAny && required.has(property)) ? [] : [property]),
      ])
      branches.forEach(_ => this.uses.set(_, (this.uses.get(_) ?? 0) + 1))
      return this.memberOf(branches, scope, discriminant, property, values) ?? discriminant
    })
  }

  /** `else: {if: …}` about the same property */
  private isElseIf(branch: LinkedJSONSchema, property: string, required: Set<string>): boolean {
    return hasCondition(branch) && !this.isNamed(branch) && conditionOf(branch, required)?.property === property
  }

  /** `false`, for one that nothing fits */
  private branchesFor(schema: LinkedJSONSchema, state: State, property: string, required: Set<string>): Schema[] {
    const {values, isRequired, isNegated} = conditionOf(schema, required)!
    const holds =
      state === 'absent' ? !isRequired : !values || (typeof state === 'object' && values.includes(state.value))
    const branch = (holds !== isNegated ? schema.then : schema.else) as Schema | undefined
    if (!isObject(branch)) {
      return branch === false ? [false] : []
    }
    return this.isElseIf(branch, property, required)
      ? [withoutCondition(branch), ...this.branchesFor(branch, state, property, required)]
      : [branch]
  }

  /** One schema for some branches together: nothing if they say nothing that the schemas around them don't */
  private memberOf(
    branches: LinkedJSONSchema[],
    scope: Scope,
    discriminant?: LinkedJSONSchema,
    property?: string,
    values: unknown[] = [],
  ): LinkedJSONSchema | undefined {
    const properties: Record<string, unknown> = {...discriminant?.properties}
    const needed = new Set<string>((discriminant?.required as string[]) ?? [])
    const others: LinkedJSONSchema[] = []
    let isDiscriminated = false
    for (const branch of branches) {
      const own = Object.entries(branch.properties ?? {}).filter(([name, value]) => {
        const isIn = valuesOf(value, this.hasEnumNames)
        if (name === property && hasOwn(properties, name)) {
          // (the values here are at least as exact, unless the branch allows fewer)
          return isIn.values
            ? !values.every(_ => isIn.values!.includes(_))
            : isObject(value) && !hasOnly(value, ['type'])
        }
        const declared = scope.declarationsOf(name)
        const saysNothing = (value as Schema) === true || (isObject(value) && isShapeless(value))
        return !(
          declared.includes(value) ||
          (saysNothing && scope.declares(name)) ||
          // (some of the values of a TypeScript enum)
          ((isIn.values || isIn.isEnum) && declared.some(_ => valuesOf(_, this.hasEnumNames).isEnum))
        )
      })
      const isPlain =
        this.isPlain(branch) && own.every(([name, value]) => !hasOwn(properties, name) || properties[name] === value)
      if (isPlain) {
        own.forEach(([name, value]) => setOwn(properties, name, value))
        ;((branch.required as string[] | undefined) ?? []).forEach(_ => scope.required.has(_) || needed.add(_))
      } else if (this.isNamed(branch) || !isShapeless(branch) || this.saysSomething(branch)) {
        others.push(branch)
        const allowed = property === undefined ? undefined : valuesOf(branch.properties?.[property], false).values
        isDiscriminated ||=
          !!allowed?.every(_ => values.includes(_)) &&
          (!needed.has(property!) || (Array.isArray(branch.required) && branch.required.includes(property!)))
      }
    }
    if (isDiscriminated) {
      delete properties[property!]
      needed.delete(property!)
    }
    if (Object.keys(properties).length || needed.size) {
      others.unshift(closed(properties, [...needed]))
    }
    return others.length > 1 ? ({allOf: others} as unknown as LinkedJSONSchema) : others[0]
  }

  private saysSomething(branch: LinkedJSONSchema): boolean {
    return this.conditionals.has(branch) && this.planOf(branch).unions.length > 0
  }

  /** Does without the unions that are too many together, also those of other schemas in an `allOf` or `extends` */
  dropTooMany(rootSchema: LinkedJSONSchema): void {
    const tooMany = new Set<LinkedJSONSchema>()
    traverse(rootSchema, schema => {
      if (!isObject(schema) || !(this.plans.has(schema) || schema.allOf || schema.extends)) {
        return
      }
      const planned = [...closure([schema], ALWAYS)].filter(_ => this.plans.get(_)?.unions.length)
      if (planned.length) {
        const sizes = this.alternatives(schema, new Set()).filter(_ => _ > 1)
        if (sizes.length > 1 && product(sizes) > MAX_COMBINATIONS) {
          planned.forEach(_ => tooMany.add(_))
        }
      }
    })
    for (const schema of tooMany) {
      this.plans.set(schema, {unions: [], rest: this.conditionals.get(schema)!})
    }
  }

  /** The sizes of the unions that a schema is an intersection of */
  private alternatives(schema: LinkedJSONSchema, inside: Set<LinkedJSONSchema>): number[] {
    if (inside.has(schema)) {
      return []
    }
    inside.add(schema)
    const sizeOf = (members: unknown) =>
      list(members).reduce((sum, _) => sum + product(this.alternatives(_, inside)), 0) || 1
    const dependencies = Object.values({...schema.dependencies, ...(schema.dependentRequired as object)})
    const sizes = [
      ...[schema.anyOf, schema.oneOf, ...(this.plans.get(schema)?.unions ?? [])].map(sizeOf),
      ...dependencies.filter(Array.isArray).map(() => 2),
      ...ALWAYS.flatMap(keyword => list(schema[keyword]).flatMap(_ => this.alternatives(_, inside))),
    ]
    inside.delete(schema)
    return sizes
  }

  changesTo(schema: LinkedJSONSchema): () => void {
    const {unions, rest} = this.planOf(schema)
    const scope = new Scope(schema, this.outer.get(schema) ?? [])
    const own = new Map<string, unknown>()
    if (scope.isOnlyObjects && schema.additionalProperties !== false && !isObject(schema.additionalProperties)) {
      const patterns = scope.always.flatMap(_ => Object.keys(_.patternProperties ?? {}))
      for (const [name, schemas] of propertiesOfBranches(rest)) {
        if (!scope.declares(name) && !patterns.some(_ => testPattern(_, name))) {
          own.set(name, schemas.size === 1 ? [...schemas][0] : {anyOf: [...schemas]})
        }
      }
    }
    return () => {
      const isAlone = schema.type === 'object' && !list(schema.allOf).some(_ => !hasCondition(_))
      if (own.size || (unions.length && isAlone)) {
        // (without `properties`, only the `allOf` would count)
        const {properties = {}} = schema as {properties?: object & {[Shared]?: true}}
        schema.properties = (properties[Shared] ? {...properties} : properties) as LinkedJSONSchema['properties']
        own.forEach((value, name) => setOwn(schema.properties!, name, value))
      }
      if (unions.length) {
        const members = unions.map(_ => (_.length === 1 ? _[0] : {anyOf: _}))
        schema.allOf = [...(schema.allOf ?? []), ...members] as LinkedJSONSchema['allOf']
      }
    }
  }

  /** So that the parser doesn't type a branch that is in several members after the first one it is in */
  markShared(): void {
    this.uses.forEach((count, branch) => count > 1 && !branch[Shared] && markShared(branch))
  }
}

/** What applies to a value along with some `if`s */
class Scope {
  readonly always: LinkedJSONSchema[]
  readonly required: Set<string>
  /** (`properties` without a `type` are for an object: see `hasObjectShape`) */
  readonly isOnlyObjects: boolean
  private readonly maybe: LinkedJSONSchema[]

  constructor(schema: LinkedJSONSchema, outer: LinkedJSONSchema[]) {
    this.always = [...closure([schema, ...outer], ALWAYS)]
    this.maybe = [...closure([schema, ...outer], MAYBE)]
    this.required = new Set(this.always.flatMap(_ => (Array.isArray(_.required) ? _.required : [])))
    this.isOnlyObjects = this.always.some(
      ({type, properties}) => [type].flat().join() === 'object' || (type === undefined && isObject(properties)),
    )
  }

  declarationsOf(name: string): unknown[] {
    return this.always.flatMap(_ => (hasOwn(_.properties, name) ? [_.properties![name]] : []))
  }

  /** `anyOf` and `oneOf` too, whose properties may be there */
  declares(name: string): boolean {
    return this.maybe.some(_ => hasOwn(_.properties, name))
  }
}

/** (whether other properties are allowed is for the schema around it to say) */
function closed(properties: object, required: string[]): LinkedJSONSchema {
  return {properties, required, additionalProperties: false} as unknown as LinkedJSONSchema
}

function isTyped(schema: LinkedJSONSchema): boolean {
  return ['type', 'enum', 'const'].some(_ => _ in schema)
}

function product(numbers: number[]): number {
  return numbers.reduce((a, b) => a * b, 1)
}

/** The properties in the `then` and `else` of some schemas, and in what those consist of */
function propertiesOfBranches(schemas: LinkedJSONSchema[]): Map<string, Set<unknown>> {
  const found = new Map<string, Set<unknown>>()
  for (const branch of closure(
    schemas.flatMap(_ => list([_.then, _.else])),
    ['allOf', 'anyOf', 'oneOf', 'then', 'else'],
  )) {
    for (const [name, property] of Object.entries(branch.properties ?? {})) {
      if ((property as Schema) !== false) {
        found.set(name, (found.get(name) ?? new Set()).add(property))
      }
    }
  }
  return found
}
