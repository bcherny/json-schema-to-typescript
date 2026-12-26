import {memoize} from './memoize'
import {typeName} from './names'
import {DereferencedPaths} from './resolver'
import {isPrimitive, LinkedJSONSchema} from './types/JSONSchema'
import {isShapeless} from './typesOfSchema'
import {hasOwn as hasOwnKey, isPlainObject, testPattern, traverse} from './utils'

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
interface Union {
  /** The members of the union, each as the schemas that together make it up */
  members: LinkedJSONSchema[]
}
interface Plan {
  unions: Union[]
  /** The `if`s that no union stands for */
  rest: LinkedJSONSchema[]
}

/** TypeScript multiplies the unions in an intersection, and fails if there are too many combinations */
const MAX_COMBINATIONS = 256

const NO_CONSTRAINT = new Set(['$comment', 'title', 'description', 'errorMessage'])

function isObject(schema: unknown): schema is LinkedJSONSchema {
  return isPlainObject(schema)
}

function hasOwn(value: unknown, key: string): boolean {
  return isObject(value) && hasOwnKey(value, key)
}

function hasCondition(schema: unknown): boolean {
  return hasOwn(schema, 'if') && (hasOwn(schema, 'then') || hasOwn(schema, 'else'))
}

function list(value: unknown): LinkedJSONSchema[] {
  return [value ?? []].flat().filter(isObject)
}

/** The schema and those that apply along with it */
function together(schema: LinkedJSONSchema): Set<LinkedJSONSchema> {
  const schemas = new Set([schema])
  for (const {allOf, extends: bases} of schemas) {
    list(allOf).forEach(_ => schemas.add(_))
    list(bases).forEach(_ => schemas.add(_))
  }
  return schemas
}

/** `anyOf` and `oneOf` too, whose properties may be there */
function declares(schema: LinkedJSONSchema, name: string): boolean {
  const schemas = new Set([schema])
  for (const _ of schemas) {
    if (hasOwn(_.properties, name)) {
      return true
    }
    ;[_.allOf, _.extends, _.anyOf, _.oneOf].forEach(_ => list(_).forEach(_ => schemas.add(_)))
  }
  return false
}

function isOnlyObjects(schema: LinkedJSONSchema): boolean {
  return [...together(schema)].some(
    ({type, properties}) =>
      type === 'object' ||
      (Array.isArray(type) && type.length === 1 && type[0] === 'object') ||
      (type === undefined && isObject(properties)),
  )
}

function requiredOf(schema: LinkedJSONSchema): Set<string> {
  return new Set([...together(schema)].flatMap(_ => (Array.isArray(_.required) ? _.required : [])))
}

/** The values that a schema lists. None for a TypeScript enum: `Kind.A` isn't `'a'` */
function valuesOf(schema: unknown): unknown[] | undefined {
  if (!isObject(schema) || 'tsType' in schema || 'tsEnumNames' in schema) {
    return
  }
  const values = hasOwn(schema, 'const')
    ? [schema.const]
    : Array.isArray(schema.enum)
      ? schema.enum
      : schema.type === 'boolean'
        ? [true, false]
        : undefined
  return values?.every(isPrimitive) ? values : undefined
}

/** An `if` that is only about one property: that it has one of some values, or that it is there */
interface Condition {
  property: string
  values?: unknown[]
  isRequired: boolean
}

function conditionOf(schema: LinkedJSONSchema, required: Set<string>): Condition | undefined {
  const condition = schema.if as Schema
  if (!isObject(condition)) {
    return
  }
  if (!Object.keys(condition).every(_ => ['type', 'properties', 'required'].includes(_) || NO_CONSTRAINT.has(_))) {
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
  const values = hasOwn(properties, property) ? valuesOf(properties[property]) : undefined
  return values || !hasOwn(properties, property)
    ? {property, values, isRequired: (needed as string[]).includes(property)}
    : undefined
}

const withoutCondition = memoize((schema: LinkedJSONSchema): LinkedJSONSchema => {
  const {if: _if, then: _then, else: _else, ...rest} = schema
  return rest as LinkedJSONSchema
})

export const applyConditionals = (
  schema: LinkedJSONSchema,
  rootSchema: LinkedJSONSchema,
  dereferencedPaths: DereferencedPaths,
  hasEnumNames: boolean,
): void => {
  if (!isObject(schema) || !(hasCondition(schema) || list(schema.allOf).some(hasCondition))) {
    return
  }
  const plan = plansOf(rootSchema, dereferencedPaths, hasEnumNames).get(schema)
  if (!plan) {
    return
  }
  const {rest} = plan
  const unions = plan.unions.filter(_ => _.members.length)
  const own = new Map<string, LinkedJSONSchema | undefined>()
  if (isOnlyObjects(schema) && schema.additionalProperties !== false && !isObject(schema.additionalProperties)) {
    const patterns = [...together(schema)].flatMap(_ => Object.keys(_.patternProperties ?? {}))
    for (const [name, schemas] of propertiesOfBranches(rest)) {
      if (!declares(schema, name) && !patterns.some(_ => testPattern(_, name))) {
        own.set(name, (schemas.size === 1 ? [...schemas][0] : {anyOf: [...schemas]}) as LinkedJSONSchema)
      }
    }
  }
  if (!unions.length && !own.size) {
    return
  }
  const others = list(schema.allOf).filter(_ => !hasCondition(_))
  if (own.size || (schema.type === 'object' && !others.length)) {
    // (without `properties`, only the `allOf` would count)
    schema.properties = {...schema.properties, ...Object.fromEntries(own)} as LinkedJSONSchema['properties']
  }
  if (unions.length) {
    const members = unions.map(({members}) => (members.length === 1 ? members[0] : {anyOf: members}))
    schema.allOf = [...(schema.allOf ?? []), ...members] as LinkedJSONSchema['allOf']
  }
}

/** The properties in the `then` and `else` of some schemas, and in what those consist of */
function propertiesOfBranches(schemas: LinkedJSONSchema[]): Map<string, Set<unknown>> {
  const found = new Map<string, Set<unknown>>()
  const branches = new Set(schemas.flatMap(_ => list([_.then, _.else])))
  for (const branch of branches) {
    for (const [name, property] of Object.entries(branch.properties ?? {})) {
      if ((property as Schema) !== false) {
        found.set(name, (found.get(name) ?? new Set()).add(property))
      }
    }
    ;[branch.allOf, branch.anyOf, branch.oneOf, branch.then, branch.else].forEach(_ =>
      list(_).forEach(_ => branches.add(_)),
    )
  }
  return found
}

const plansOf = memoize((rootSchema: LinkedJSONSchema, dereferencedPaths: DereferencedPaths, hasEnumNames: boolean) => {
  const plans = new Map<LinkedJSONSchema, Plan>()
  /** The ones that the schema around them takes care of */
  const taken = new Set<LinkedJSONSchema>()
  const isNamed = (schema: LinkedJSONSchema) =>
    dereferencedPaths.has(schema) || !!typeName(schema.title) || '$id' in schema || 'id' in schema
  traverse(rootSchema, schema => {
    if (!isObject(schema) || taken.has(schema)) {
      return
    }
    const members = list(schema.allOf).filter(_ => hasCondition(_) && !isNamed(_))
    members.forEach(_ => taken.add(_))
    const conditionals = [...(hasCondition(schema) ? [schema] : []), ...members]
    if (conditionals.length) {
      plans.set(schema, planOf(schema, conditionals, isNamed, hasEnumNames))
    }
  })
  const tooMany = new Set<Plan>()
  for (const schema of plans.keys()) {
    const all = [...together(schema)].flatMap(_ => plans.get(_) ?? [])
    const sizes = all.flatMap(_ => _.unions.map(_ => _.members.length)).filter(_ => _ > 1)
    if (sizes.length > 1 && sizes.reduce((a, b) => a * b) > MAX_COMBINATIONS) {
      all.forEach(_ => tooMany.add(_))
    }
  }
  for (const [schema, plan] of plans) {
    if (tooMany.has(plan)) {
      plan.unions = []
      plan.rest = [schema, ...list(schema.allOf)].filter(hasCondition)
    }
  }
  return plans
})

function planOf(
  schema: LinkedJSONSchema,
  conditionals: LinkedJSONSchema[],
  isNamed: (schema: LinkedJSONSchema) => boolean,
  hasEnumNames: boolean,
): Plan {
  const plan: Plan = {unions: [], rest: []}
  const required = requiredOf(schema)
  const isObjects = isOnlyObjects(schema)
  const byProperty = new Map<string, LinkedJSONSchema[]>()
  const others: LinkedJSONSchema[] = []
  for (const conditional of conditionals) {
    // (every condition on properties holds for a string)
    const property = isObjects ? conditionOf(conditional, required)?.property : undefined
    if (property === undefined) {
      others.push(conditional)
    } else {
      byProperty.set(property, [...(byProperty.get(property) ?? []), conditional])
    }
  }

  const context: Context = {schema, required, isNamed}
  for (const [property, conditionals] of byProperty) {
    const union = unionByProperty(property, conditionals, context, hasEnumNames)
    if (union) {
      plan.unions.push(union)
    } else {
      others.push(...conditionals)
    }
  }
  for (const conditional of others) {
    const branches = [conditional.then, conditional.else] as Schema[]
    const members = branches
      .filter(_ => _ !== false)
      .map(_ => (!isObject(_) ? undefined : isObjects ? memberOf([_], context) : isTyped(_) ? _ : undefined))
    // (a branch that says nothing allows whatever the other one does)
    if (members.length && members.every(_ => _ !== undefined)) {
      plan.unions.push({members: members as LinkedJSONSchema[]})
    } else {
      plan.rest.push(conditional)
    }
  }
  return plan
}

function isTyped(schema: LinkedJSONSchema): boolean {
  return ['type', 'enum', 'const'].some(_ => _ in schema)
}

interface Context {
  schema: LinkedJSONSchema
  required: Set<string>
  isNamed: (schema: LinkedJSONSchema) => boolean
}

function unionByProperty(
  property: string,
  conditionals: LinkedJSONSchema[],
  context: Context,
  hasEnumNames: boolean,
): Union | undefined {
  const {required} = context
  const declared = [...together(context.schema)].flatMap(_ =>
    hasOwn(_.properties, property) ? [_.properties![property] as unknown] : [],
  )
  const asked = new Set<unknown>()
  const ask = (schema: unknown) => {
    const condition = hasCondition(schema) ? conditionOf(schema as LinkedJSONSchema, required) : undefined
    if (condition?.property === property) {
      condition.values?.forEach(_ => asked.add(_))
      ask((schema as LinkedJSONSchema).then)
      ask((schema as LinkedJSONSchema).else)
    }
  }
  conditionals.forEach(ask)
  const isEnum = declared.some(
    _ => isObject(_) && ('tsType' in _ || 'tsEnumNames' in _ || (hasEnumNames && Array.isArray(_.enum))),
  )
  if (asked.size && isEnum) {
    return
  }

  const listed = declared.map(valuesOf).find(_ => _ !== undefined)
  const states: State[] = [...(required.has(property) ? [] : (['absent'] as const))]
  states.push(...[...new Set(listed ?? asked)].map(value => ({value})), ...(listed ? [] : (['other'] as const)))

  // The branches that apply in each state, and the states with the same ones
  const groups: {branches: LinkedJSONSchema[]; states: State[]}[] = []
  for (const state of states) {
    const branches = conditionals.flatMap(_ => branchesFor(_, state, property, context))
    if (branches.includes(false)) {
      continue // there is nothing that this value goes with
    }
    const said = (branches as LinkedJSONSchema[]).filter(_ => memberOf([_], context) !== undefined)
    const group = groups.find(_ => _.branches.length === said.length && _.branches.every((_, i) => _ === said[i]))
    if (group) {
      group.states.push(state)
    } else {
      groups.push({branches: said, states: [state]})
    }
  }
  if (!groups.some(_ => _.branches.length)) {
    return {members: []} // the branches say nothing
  }
  // TypeScript can't say "any other string", so this one would allow what the others are there to forbid
  if (groups.length > 1 && groups.some(_ => _.states.includes('other') && !_.branches.length)) {
    return
  }

  const present = states.filter(_ => _ !== 'absent')
  return {
    members: groups.map(({branches, states}) => {
      const values = states.flatMap(_ => (typeof _ === 'object' ? [_.value] : []))
      const isOptional = states.includes('absent') || required.has(property)
      const isAny = states.includes('other') || values.length === present.length
      const isNever = !isAny && !values.length
      const discriminant: LinkedJSONSchema = {
        properties: isAny ? {} : {[property]: isNever ? false : {enum: values}},
        required: isOptional && !required.has(property) ? [] : isAny && required.has(property) ? [] : [property],
        additionalProperties: false,
      } as unknown as LinkedJSONSchema
      return memberOf(branches, context, discriminant, property, values) ?? discriminant
    }),
  }
}

/** `false`, for one that nothing fits */
function branchesFor(schema: LinkedJSONSchema, state: State, property: string, context: Context): Schema[] {
  const {values, isRequired} = conditionOf(schema, context.required)!
  const holds =
    state === 'absent' ? !isRequired : !values || (typeof state === 'object' && values.includes(state.value))
  const branch = (holds ? schema.then : schema.else) as Schema | undefined
  if (!isObject(branch)) {
    return branch === false ? [false] : []
  }
  if (
    hasCondition(branch) &&
    !context.isNamed(branch) &&
    conditionOf(branch, context.required)?.property === property
  ) {
    return [withoutCondition(branch), ...branchesFor(branch, state, property, context)]
  }
  return [branch]
}

const PLAIN_KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', '$comment', 'description'])

/** One schema for some branches together: nothing if they say nothing that the schema around them doesn't */
function memberOf(
  branches: LinkedJSONSchema[],
  {schema, required, isNamed}: Context,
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
      if (name === property && hasOwn(properties, name)) {
        // (the values here are at least as exact, unless the branch allows fewer)
        const allowed = valuesOf(value)
        return allowed ? !values.every(_ => allowed.includes(_)) : isObject(value) && !isTypeOnly(value)
      }
      const said = (value as Schema) === true || (isObject(value) && isShapeless(value))
      const same = [...together(schema)].some(_ => hasOwn(_.properties, name) && _.properties![name] === value)
      return !same && !(said && declares(schema, name))
    })
    const isPlain =
      !isNamed(branch) &&
      Object.keys(branch).every(_ => PLAIN_KEYWORDS.has(_)) &&
      (branch.type === undefined || branch.type === 'object') &&
      (branch.required === undefined || Array.isArray(branch.required)) &&
      !isObject(branch.additionalProperties) &&
      own.every(([name, value]) => !hasOwn(properties, name) || properties[name] === value)
    if (isPlain) {
      own.forEach(([name, value]) => (properties[name] = value))
      ;((branch.required as string[] | undefined) ?? []).forEach(_ => required.has(_) || needed.add(_))
    } else if (isNamed(branch) || !isShapeless(branch) || hasCondition(branch)) {
      others.push(branch)
      const allowed = valuesOf(property !== undefined && branch.properties?.[property])
      isDiscriminated ||=
        !!allowed?.every(_ => values.includes(_)) &&
        (!needed.has(property!) || (Array.isArray(branch.required) && branch.required.includes(property!)))
    }
  }
  if (isDiscriminated) {
    delete properties[property!]
    needed.delete(property!)
  }
  const names = Object.keys(properties)
  if (names.length || needed.size) {
    // (whether other properties are allowed is for the schema around it to say)
    others.unshift({properties, required: [...needed], additionalProperties: false} as unknown as LinkedJSONSchema)
  }
  return others.length > 1 ? ({allOf: others} as unknown as LinkedJSONSchema) : others[0]
}

/** Only says what `{"enum": ["a"]}` does too, if the values are of the type */
function isTypeOnly(schema: LinkedJSONSchema): boolean {
  return isShapeless({...schema, type: undefined} as LinkedJSONSchema) || Object.keys(schema).every(_ => _ === 'type')
}
