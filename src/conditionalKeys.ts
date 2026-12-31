import {Options} from './'
import {findParts, isClosedObject, membersOf} from './members'
import {saidTypes} from './saidTypes'
import {isBoolean, LinkedJSONSchema} from './types/JSONSchema'
import {isShapeless} from './typesOfSchema'
import {hasOwn, isPlainObject} from './utils'

type Schema = LinkedJSONSchema

/** Which properties some objects can have, though the type may not say so */
interface Found {
  names: Set<string>
  patterns: Set<string>
  /** Whether a condition says something of all other properties too */
  isOpen: boolean
}

/**
 * With the option `additionalProperties: false`, an object can only have the properties that its type lists. So this lists
 * the ones that only a condition names:
 *
 *     {properties: {version: {enum: [1, 2]}}, if: {properties: {version: {const: 2}}}, then: {properties: {lint: …}}}
 *     {properties: {version: {enum: [1, 2]}, lint: {}}, if: …}
 *
 * `readConditions` then says what they are, where it can. Returns whether it changed anything.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2
 */
export function listConditionalKeys(rootSchema: Schema, schemas: Schema[], options: Options): boolean {
  if (options.additionalProperties !== false || !schemas.some(isConditional)) {
    return false
  }
  const known = new Map<Schema, boolean>()
  // (one that says so itself has no others)
  const isClosed = (_: Schema) => isClosedObject(_, {...options, additionalProperties: true}, known)
  const parts = findParts(rootSchema, schemas, isClosed)
  const isObject = (_: Schema) => saidTypes(_)?.types.every(_ => _ === 'object') ?? false
  const listed = new Map<object, Record<string, Schema>>()
  let hasChanged = false
  for (const schema of schemas) {
    if (!isObject(schema) || isClosed(schema) || parts.has(schema)) {
      continue
    }
    const members = new Set([schema])
    members.forEach(one => membersOf(one).forEach(_ => members.add(_)))
    // (a member that is an object itself lists its own)
    const own = new Set([schema])
    own.forEach(one => membersOf(one).forEach(_ => isObject(_) || own.add(_)))
    if (![...own].some(isConditional)) {
      continue
    }
    const found = findKeys(own)
    const names = [...found.names].filter(name => ![...members].some(_ => hasKey(_.properties, name)))
    const patterns = [...found.patterns].filter(name => ![...members].some(_ => hasKey(_.patternProperties, name)))
    if (found.isOpen || (!names.length && !patterns.length && ![...members].some(namesKeys))) {
      if (schema.additionalProperties === undefined) {
        schema.additionalProperties = true
        hasChanged = true
      }
      continue
    }
    if (!names.length && !patterns.length) {
      continue
    }
    hasChanged = true
    // (what a pattern says of the same property may not go with its type in TypeScript)
    const canType = !patterns.length && ![...members].some(_ => _.patternProperties !== undefined || typesOthers(_))
    const wholes = new Set([schema])
    wholes.forEach(one => (Array.isArray(one.allOf) ? one.allOf : []).forEach(_ => isPlainObject(_) && wholes.add(_)))
    const describe = (name: string) =>
      (canType && [...wholes].map(_ => alwaysSaid(_, name)).find(_ => _ !== undefined)) || ({} as Schema)
    const add = (to: Record<string, Schema> | undefined, keys: string[], describe: (key: string) => Schema) => ({
      ...to,
      ...Object.fromEntries(keys.map(_ => [_, describe(_)])),
    })
    const hasInterface =
      schema.additionalProperties === undefined &&
      schema.patternProperties === undefined &&
      (schema.type === 'object' || schema.properties !== undefined)
    if (hasInterface && !patterns.length) {
      // (a `$ref` with something beside it is a copy of its target, and `readConditions` knows it by its `properties`)
      const {properties} = schema
      const all = (properties && listed.get(properties)) ?? add(properties, names, describe)
      if (properties) {
        listed.set(properties, all)
      }
      schema.properties = all
    } else {
      const member = {type: 'object', properties: add(undefined, names, describe)} as Schema
      if (patterns.length) {
        member.patternProperties = add(undefined, patterns, () => ({}) as Schema)
      }
      schema.allOf = [...(schema.allOf ?? []), member]
    }
  }
  return hasChanged
}

function isConditional(schema: Schema): boolean {
  return branchesOf(schema).length > 0 || dependentKeys(schema).length > 0
}

/** The names in `{dependentRequired: {card: ['address']}}`. Up to draft 7, the keyword is `dependencies` */
function dependentKeys({dependencies, dependentRequired}: Schema): string[] {
  return [dependencies, dependentRequired].flatMap(_ =>
    Object.entries(isPlainObject(_) ? _! : {}).flatMap(([key, others]) =>
      Array.isArray(others) ? [key, ...others] : [],
    ),
  )
}

/** What the `then` and the `else` of `schema` say of a property, if both say something: then one of them always holds */
function alwaysSaid(schema: Schema, name: string, seen: readonly Schema[] = []): Schema | undefined {
  if (schema.if === undefined || seen.includes(schema)) {
    return undefined
  }
  const [one, other] = [schema.then, schema.else].map(branch => {
    if (!isPlainObject(branch)) {
      return undefined
    }
    const {properties} = branch as Schema
    const own = hasKey(properties, name) ? properties![name] : undefined
    return own && !isBoolean(own) && !isShapeless(own) ? own : alwaysSaid(branch as Schema, name, [...seen, schema])
  })
  return one && other && ({description: one.description ?? other.description, anyOf: [one, other]} as Schema)
}

/** Whether `schema` has a type for the properties that it doesn't list */
function typesOthers({additionalProperties, unevaluatedProperties}: Schema): boolean {
  return [additionalProperties, unevaluatedProperties].some(_ => isPlainObject(_) && !isShapeless(_ as Schema))
}

/** The schemas that hold for some objects only, and those that say for which */
function branchesOf({if: test, then, else: otherwise, dependencies, dependentSchemas}: Schema): Schema[] {
  const branches = test === undefined ? [] : [test, then, otherwise]
  const dependents = [dependencies, dependentSchemas].flatMap(_ => Object.values(isPlainObject(_) ? _! : {}))
  return [...branches, ...dependents].filter(isPlainObject) as Schema[]
}

/** What the conditions in `schemas` say of properties, at any depth */
function findKeys(schemas: Iterable<Schema>): Found {
  const found: Found = {names: new Set(), patterns: new Set(), isOpen: false}
  const branches = new Set([...schemas].flatMap(branchesOf))
  const addDependent = (_: Schema) => dependentKeys(_).forEach(_ => found.names.add(_))
  for (const schema of schemas) {
    addDependent(schema)
  }
  for (const branch of branches) {
    const {additionalProperties, not, patternProperties, properties, required, unevaluatedProperties} = branch
    addDependent(branch)
    Object.keys(isPlainObject(properties) ? properties! : {}).forEach(_ => found.names.add(_))
    Object.keys(isPlainObject(patternProperties) ? patternProperties! : {}).forEach(_ => found.patterns.add(_))
    ;(Array.isArray(required) ? required : []).forEach(_ => found.names.add(_))
    if (additionalProperties === true || unevaluatedProperties === true || typesOthers(branch)) {
      found.isOpen = true
    }
    for (const one of [...membersOf(branch), ...branchesOf(branch), not]) {
      if (isPlainObject(one)) {
        branches.add(one as Schema)
      }
    }
  }
  return found
}

function hasKey(map: unknown, key: string): boolean {
  return isPlainObject(map) && hasOwn(map as object, key)
}

const NAMING_KEYWORDS = [
  'properties',
  'patternProperties',
  'required',
  'const',
  'enum',
  'not',
  'extends',
  '$ref',
] as const

/** Whether `schema` says itself which properties there are */
function namesKeys(schema: Schema): boolean {
  return NAMING_KEYWORDS.some(_ => schema[_] !== undefined)
}
