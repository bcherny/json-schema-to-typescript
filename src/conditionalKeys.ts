import {Options} from './'
import {findParts, isClosedObject, membersOf} from './members'
import {forgetSaidTypes, saidTypes} from './saidTypes'
import {LinkedJSONSchema} from './types/JSONSchema'
import {isShapeless} from './typesOfSchema'
import {isPlainObject} from './utils'

type Schema = LinkedJSONSchema

/** What some schemas say of the properties of an object */
interface Said {
  names: Set<string>
  patterns: Set<string>
  /** What they say of each one, if that is a schema */
  properties: Map<string, Schema[]>
  /** Whether one says something of all other properties too */
  isOpen: boolean
}

/**
 * The option `additionalProperties: false` closes objects to properties that their schema doesn't list. But one that only
 * a condition names is allowed too, and the type can't always say what it is. So such an object stays open, as without
 * the option:
 *
 *     {properties: {type: {enum: ['a', 'b']}}, if: {properties: {type: {const: 'a'}}}, then: {properties: {size: …}}}
 *
 * Returns whether it changed anything.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2
 */
export function openConditionalObjects(rootSchema: Schema, schemas: Schema[], options: Options): boolean {
  if (options.additionalProperties !== false || !schemas.some(_ => conditionsOf(_).length)) {
    return false
  }
  const known = new Map<Schema, boolean>()
  // (one that says so itself has no others)
  const isClosed = (_: Schema) => isClosedObject(_, {...options, additionalProperties: true}, known)
  const parts = findParts(rootSchema, schemas, isClosed)
  const canOpen = (_: Schema) => !isClosed(_) && !parts.has(_)
  const isObject = (_: Schema) => saidTypes(_)?.types.every(_ => _ === 'object') ?? false

  const toOpen = new Set<Schema>()
  const checked = new Map<Schema, Set<Schema>>()
  /** Opens `schema` if one of the `conditions` names a property that it doesn't list. The same for what is in it */
  const check = (schema: Schema, conditions: Schema[]) => {
    const before = checked.get(schema) ?? checked.set(schema, new Set()).get(schema)!
    const news = conditions.filter(_ => !before.has(_))
    news.forEach(_ => before.add(_))
    if (!news.length) {
      return
    }
    const listed = read([schema])
    const said = read(news, true)
    if (
      canOpen(schema) &&
      (said.isOpen ||
        [...said.names].some(_ => !listed.names.has(_)) ||
        [...said.patterns].some(_ => !listed.patterns.has(_)))
    ) {
      toOpen.add(schema)
    }
    for (const [name, all] of said.properties) {
      listed.properties.get(name)?.forEach(_ => check(_, all))
    }
    for (const {items} of news) {
      if (isPlainObject(items) && isPlainObject(schema.items)) {
        check(schema.items as Schema, [items as Schema])
      }
    }
  }

  const inWhole = findInWhole(rootSchema, schemas)
  for (const schema of schemas) {
    if (!inWhole.has(schema)) {
      // (a member of an `anyOf` that is an object itself has its own conditions)
      const own = new Set([schema])
      own.forEach(one => {
        listOf(one.allOf).forEach(_ => own.add(_))
        listOf(one.anyOf, one.oneOf).forEach(_ => isObject(_) || own.add(_))
      })
      check(schema, [...own].flatMap(conditionsOf))
    }
    // what only the `then` types is an object there, of which the `if` may name more
    if (isPlainObject(schema.if)) {
      const tested = read([schema.if as Schema], true).properties
      for (const [name, all] of read(listOf([schema.then, schema.else]), true).properties) {
        all.forEach(_ => check(_, tested.get(name) ?? []))
      }
    }
  }

  const isOpen = (_: Schema) => toOpen.has(_) || _.additionalProperties === true
  const wholes: Schema[] = []
  for (const schema of toOpen) {
    if (schema.additionalProperties !== undefined) {
      continue
    }
    const {type} = schema
    if (type === undefined ? schema.properties || schema.patternProperties : [type].flat().includes('object')) {
      schema.additionalProperties = true
    } else if (type === undefined && isObject(schema)) {
      wholes.push(schema)
    }
  }
  for (const schema of wholes) {
    const members = new Set(listOf(schema.allOf))
    members.forEach(one => listOf(one.allOf).forEach(_ => members.add(_)))
    if (![...members].some(isOpen)) {
      // (an intersection is as open as its members are)
      schema.allOf = [...listOf(schema.allOf), {type: 'object', additionalProperties: true} as Schema]
    }
  }
  forgetSaidTypes() // (`applyNots` can change them)
  return toOpen.size > 0
}

function listOf(...lists: unknown[]): Schema[] {
  return lists.flatMap(_ => (Array.isArray(_) ? _.filter(isPlainObject) : []))
}

function entriesOf(map: unknown): [string, unknown][] {
  return isPlainObject(map) ? Object.entries(map as object) : []
}

/** The schemas that hold for some objects only, and those that say for which */
function conditionsOf(schema: Schema): Schema[] {
  const {if: test, then, else: otherwise, dependencies, dependentRequired, dependentSchemas} = schema
  // (what `{if: {required: ['a']}, then: false}` names isn't allowed)
  const branches = test === undefined ? [] : [(then as unknown) === false ? undefined : test, then, otherwise]
  const dependents = [dependencies, dependentRequired, dependentSchemas].flatMap(entriesOf)
  const names = dependents.flatMap(([key, _]) => [key, ...(Array.isArray(_) ? _ : [])])
  return [
    ...listOf([...branches, ...dependents.map(_ => _[1])]),
    ...(names.length ? [{required: names} as unknown as Schema] : []),
  ]
}

/** What the schemas and their members say of properties, and with `isAll` also what their own conditions and `not`s do */
function read(schemas: Schema[], isAll = false): Said {
  const said: Said = {names: new Set(), patterns: new Set(), properties: new Map(), isOpen: false}
  const all = new Set(schemas)
  for (const one of all) {
    const {additionalProperties, not, patternProperties, properties, required, unevaluatedProperties} = one
    for (const [name, schema] of entriesOf(properties)) {
      said.names.add(name)
      if (isPlainObject(schema)) {
        said.properties.set(name, [...(said.properties.get(name) ?? []), schema as Schema])
      }
    }
    entriesOf(patternProperties).forEach(([pattern]) => said.patterns.add(pattern))
    said.isOpen ||= [additionalProperties, unevaluatedProperties].some(
      _ => _ === true || (isPlainObject(_) && !isShapeless(_ as Schema)),
    )
    ;[...membersOf(one), ...listOf([one.extends].flat())].forEach(_ => all.add(_))
    if (isAll) {
      ;(Array.isArray(required) ? required : []).forEach(_ => said.names.add(_))
      ;[...conditionsOf(one), ...listOf([not])].forEach(_ => all.add(_))
    }
  }
  return said
}

/** The schemas that are only used in an `allOf`, so that what the others in it list counts for them too */
function findInWhole(rootSchema: Schema, schemas: Schema[]): Set<unknown> {
  const inWhole = new Set<unknown>(schemas.flatMap(_ => listOf(_.allOf)))
  inWhole.delete(rootSchema)
  for (const schema of schemas) {
    for (const key of Object.keys(schema)) {
      const held = schema[key]
      if (key !== 'allOf' && typeof held === 'object' && held !== null) {
        inWhole.delete(held)
        Object.values(held).forEach(_ => inWhole.delete(_))
      }
    }
  }
  return inWhole
}
