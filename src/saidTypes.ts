/**
 * Which types a schema without a `type` is for, by what it does say. `properties` are read as "this is an object" and
 * `items` as "this is an array", though a string is valid too. But not if the schema, or one that goes with it, names
 * other types: `{properties: {…}, anyOf: [{type: 'string'}, {type: 'object'}]}` is for strings as well.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-7.6.1
 */

import {JSONSchema4TypeName} from 'json-schema'
import {isShapeless} from './typesOfSchema'
import {isCompound, LinkedJSONSchema} from './types/JSONSchema'
import {isPlainObject, narrowType, TYPE_NAMES, unwrapType} from './utils'

type TypeName = JSONSchema4TypeName

export interface SaidTypes {
  types: readonly TypeName[]
  /** Only read into keywords such as `properties`, which allow all other types */
  isImplied: boolean
}

let said = new WeakMap<LinkedJSONSchema, SaidTypes | undefined>()

/** For after a change to the schemas */
export function forgetSaidTypes(): void {
  said = new WeakMap()
}

/** The types that a value can have if `schema` holds, or `undefined` if it says nothing about that */
export function saidTypes(schema: unknown): SaidTypes | undefined {
  if (!isPlainObject(schema)) {
    return undefined
  }
  const known = schema as LinkedJSONSchema
  let types = said.get(known)
  if (types === undefined && !said.has(known)) {
    if (isCompound(known)) {
      said.set(known, undefined) // (what it says about itself, if it is in itself)
    }
    types = findSaidTypes(known)
    said.set(known, types)
  }
  return types
}

function findSaidTypes(schema: LinkedJSONSchema): SaidTypes | undefined {
  if (schema.tsType !== undefined || schema.$ref !== undefined) {
    return undefined
  }
  const types = namedTypes(schema)
  if (types) {
    const isNullable = schema.type !== undefined && schema.nullable === true && !types.includes('null')
    return {types: isNullable ? [...types, 'null'] : types, isImplied: false}
  }
  if (!isCompound(schema) && !schema.required) {
    const types = impliedTypes(schema)
    return types.length ? {types, isImplied: true} : undefined
  }
  const implied: TypeName[] = [
    ...impliedTypes(schema),
    ...(Array.isArray(schema.required) && schema.required.length ? (['object'] as const) : []),
    ...(Array.isArray(schema.allOf) ? schema.allOf : []).flatMap(_ => saidTypes(_)?.types ?? []),
    ...[schema.anyOf, schema.oneOf].flatMap(list => {
      const members = Array.isArray(list) ? list.map(saidTypes) : []
      return members.every(_ => _ !== undefined) ? members.flatMap(_ => _.types) : [] // (else one allows any type)
    }),
  ]
  return implied.length ? {types: [...new Set(implied)], isImplied: true} : undefined
}

/** The types that `schema` names, in its `type` or elsewhere */
export function namedTypes(schema: LinkedJSONSchema): readonly TypeName[] | undefined {
  if (typeof schema.type === 'string' && !schema.enum) {
    return schema.type !== 'any' && TYPE_NAMES.has(schema.type) ? [schema.type] : undefined
  }
  const type = unwrapType(schema.type)
  if (type !== undefined) {
    const types = [type].flat()
    const isReadable = types.every(_ => typeof _ === 'string' && _ !== 'any' && TYPE_NAMES.has(_))
    // (the normalizer takes `null` from a `type` that is next to an `enum` with a `null`)
    const hasNull = Array.isArray(schema.enum) && schema.enum.includes(null)
    return isReadable ? [...types, ...(hasNull && !types.includes('null') ? (['null'] as const) : [])] : undefined
  }
  if (!('const' in schema) && !schema.enum && !isCompound(schema)) {
    return undefined // (as most schemas without a `type`)
  }
  const values: unknown = 'const' in schema ? [schema.const] : schema.enum
  const all = [
    Array.isArray(values) ? [...new Set(values.map(typeOfValue))] : undefined,
    ...(Array.isArray(schema.allOf) ? schema.allOf : []).map(_ => {
      const member = saidTypes(_)
      return member?.isImplied ? undefined : member?.types
    }),
    ...[schema.anyOf, schema.oneOf].map(_ => typesOfAny(_, impliedTypes(schema))),
  ].filter(_ => _ !== undefined)
  return all.length ? all.reduce(common) : undefined
}

/** The types that the members of an `anyOf` or `oneOf` name. One that names none is taken to be for `others` */
function typesOfAny(members: unknown, others: readonly TypeName[]): readonly TypeName[] | undefined {
  if (!Array.isArray(members)) {
    return undefined
  }
  const all = members.filter(_ => _ !== false).map(saidTypes)
  if (all.every(_ => !_ || _.isImplied) || (!others.length && all.includes(undefined))) {
    return undefined
  }
  return [...new Set(all.flatMap(_ => _?.types ?? others))]
}

/** The types that keywords such as `properties` are read as */
export function impliedTypes(schema: LinkedJSONSchema): TypeName[] {
  const rest = schema.additionalProperties
  const isObject =
    schema.properties !== undefined ||
    schema.patternProperties !== undefined ||
    (isPlainObject(rest) && !isShapeless(rest as LinkedJSONSchema))
  const isArray = schema.items !== undefined || schema.prefixItems !== undefined
  return isObject ? (isArray ? ['object', 'array'] : ['object']) : isArray ? ['array'] : []
}

function common(a: readonly TypeName[], b: readonly TypeName[]): readonly TypeName[] {
  if (!a.length || !b.length) {
    return []
  }
  const narrowed = narrowType({type: [...a]}, [...b])
  return narrowed === undefined ? a : narrowed === false ? [] : [narrowed].flat()
}

export function typeOfValue(value: unknown): TypeName {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : (typeof value as TypeName)
}

const madeOfOtherTypes = new WeakMap<
  object,
  {member: LinkedJSONSchema; others: readonly TypeName[]; holder: LinkedJSONSchema}
>()

/** A schema for what `member` is for, and for any value of the `others`, as far as `holder` allows it */
export function orOtherTypes(
  member: LinkedJSONSchema,
  others: readonly TypeName[],
  holder: LinkedJSONSchema,
): LinkedJSONSchema {
  const schema = {anyOf: [member, anyOfTypes(others, holder)]} as LinkedJSONSchema
  madeOfOtherTypes.set(schema, {member, others, holder})
  return schema
}

/**
 * `{type: types}`, with what `holder` says of a value of one of them, so that this doesn't make the items of a list
 * `unknown`. The length isn't repeated, as every length is a member of a union.
 */
export function anyOfTypes(types: readonly TypeName[], holder: LinkedJSONSchema): LinkedJSONSchema {
  const schema: Record<string, unknown> = {type: unwrapType([...types])}
  if (types.includes('object')) {
    schema.additionalProperties = true
  }
  if (types.includes('array')) {
    // (nor are the items of a tuple: each length that it can have is a member too)
    const isTuple = Array.isArray(holder.items) || holder.prefixItems !== undefined
    if (!isTuple && holder.items !== undefined) {
      schema.items = holder.items
    }
  }
  if (types.includes('string') && holder.format !== undefined) {
    schema.format = holder.format // (for the `formatTypes` option)
  }
  arrayHolders.set(schema, holder)
  return schema as LinkedJSONSchema
}

const arrayHolders = new WeakMap<object, LinkedJSONSchema>()

/** The schema that `anyOfTypes` took the `items` of `schema` from, or `schema` itself */
export function arrayHolderOf(schema: LinkedJSONSchema): LinkedJSONSchema {
  return arrayHolders.get(schema) ?? schema
}

/** What `orOtherTypes` made `schema` of, if it did */
export function partsOfOtherTypes(schema: LinkedJSONSchema) {
  return madeOfOtherTypes.get(schema)
}

/** The types in `types` that `others` don't have */
export function without(types: readonly TypeName[], others: readonly TypeName[]): TypeName[] {
  return types.filter(_ => !others.includes(_) && !(_ === 'integer' && others.includes('number')))
}
