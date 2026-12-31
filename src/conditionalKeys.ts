import {Options} from './'
import {keysOfPattern} from './keyPatterns'
import {emitsWhatItEvaluates, findParts, isClosedObject, membersOf} from './members'
import {patternsFor} from './patterns'
import {forgetSaidTypes, saidTypes} from './saidTypes'
import {LinkedJSONSchema, Referenced, Shared} from './types/JSONSchema'
import {isShapeless} from './typesOfSchema'
import {allowedNames, isPlainObject} from './utils'

type Schema = LinkedJSONSchema

/** Where a schema is: `holder[key]` */
interface Place {
  holder: Record<string, unknown>
  key: string
  schema: Schema
}

/** What some schemas say of an object */
interface Said {
  names: Set<string>
  patterns: Set<string>
  /** What they say of a value in it, by where that is, such as `properties/a` */
  values: Map<string, Place[]>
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
  const isClosed = (_: Schema) => isClosedObject(_, {...options, additionalProperties: true}, known)
  const parts = findParts(rootSchema, schemas, isClosed)
  const canOpen = (_: Schema) => !isClosed(_) && !parts.has(_) && !closesItself(_)
  const isObject = (_: Schema) => saidTypes(_)?.types.every(_ => _ === 'object') ?? false
  const patterns = patternsFor(options)
  const matches = (pattern: string, name: string) => {
    try {
      return patterns.test(pattern, name, 'u')
    } catch {
      return false
    }
  }

  const toOpen = new Set<Schema>()
  /** Uses of a definition that stays closed everywhere else */
  const placesToOpen: Place[] = []
  const checked = new Map<object, Map<string, Set<Schema>>>()
  /** Opens `schema` if one of the `conditions` names a property that it doesn't list. The same for what is in it */
  const check = (schema: Schema, conditions: Schema[], place?: Place) => {
    const [holder, key] = place ? [place.holder, place.key] : [schema, '']
    const byKey = checked.get(holder) ?? checked.set(holder, new Map()).get(holder)!
    const before = byKey.get(key) ?? byKey.set(key, new Set()).get(key)!
    const news = conditions.filter(_ => !before.has(_))
    news.forEach(_ => before.add(_))
    if (!news.length) {
      return
    }
    const listed = read([schema])
    const said = read(news, true)
    const isListed = (name: string) =>
      listed.names.has(name) || [...listed.patterns].some(pattern => matches(pattern, name))
    if (
      (said.isOpen ||
        [...said.names].some(_ => !isListed(_)) ||
        [...said.patterns].some(_ => !listed.patterns.has(_))) &&
      canOpen(schema)
    ) {
      if (place && isObject(schema) && (schema[Shared] || schema[Referenced] !== undefined)) {
        placesToOpen.push(place)
      } else {
        toOpen.add(schema)
      }
    }
    for (const [where, all] of said.values) {
      for (const value of listed.values.get(where) ?? []) {
        check(
          value.schema,
          all.map(_ => _.schema),
          value,
        )
      }
    }
    if (!isObject(schema)) {
      // (such as `{anyOf: [{type: 'object', …}, {type: 'null'}]}`)
      for (const one of [...placesIn(schema.anyOf), ...placesIn(schema.oneOf)]) {
        if (isObject(one.schema)) {
          check(one.schema, news, one)
        }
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
    // what only the `then` describes is an object there, of which the `if` may name more
    if (isPlainObject(schema.if)) {
      const tested = read([schema.if as Schema], true).values
      for (const [where, all] of read(listOf([schema.then, schema.else]), true).values) {
        const conditions = (tested.get(where) ?? []).map(_ => _.schema)
        all.forEach(_ => check(_.schema, conditions, _))
      }
    }
  }

  const wholes = new Set<Schema>()
  for (const schema of toOpen) {
    const {additionalProperties, patternProperties, properties, type} = schema
    const isInexact = entriesOf(patternProperties).some(([pattern]) => !keysOfPattern(pattern).isExact)
    if (additionalProperties !== undefined || isInexact) {
      continue // (with such a pattern, its type is the one for all keys)
    }
    const hasOwnShape = properties !== undefined || patternProperties !== undefined
    const isForObjects = type === undefined ? hasOwnShape : [type].flat().includes('object')
    if (isObject(schema) && !hasOwnShape && membersOf(schema).length) {
      wholes.add(schema)
    } else if (isForObjects) {
      schema.additionalProperties = true
    }
  }
  const anyObject = () => ({type: 'object', additionalProperties: true}) as Schema
  for (const schema of wholes) {
    const members = new Set(listOf(schema.allOf))
    members.forEach(one => listOf(one.allOf).forEach(_ => members.add(_)))
    // (an intersection is open if one of its members is)
    if (![...members].some(_ => _.additionalProperties === true)) {
      schema.allOf = [...(schema.allOf ?? []), anyObject()]
    }
  }
  for (const {holder, key, schema} of placesToOpen) {
    if (!toOpen.has(schema)) {
      holder[key] = {allOf: [schema, anyObject()]}
    }
  }
  forgetSaidTypes() // (`applyNots` can change them)
  return toOpen.size > 0 || placesToOpen.length > 0
}

/** Whether `schema` allows no more properties than it lists, or types them, other than by `additionalProperties: false` */
function closesItself(schema: Schema): boolean {
  const bases = new Set(listOf([schema.extends].flat()))
  bases.forEach(one => listOf([one.extends].flat()).forEach(_ => bases.add(_)))
  return (
    schema.maxProperties === 0 ||
    (schema.unevaluatedProperties === false && emitsWhatItEvaluates(schema)) ||
    allowedNames(schema) !== undefined ||
    // (an interface can't have a wider index signature than the one it extends)
    [...bases].some(({additionalProperties: _}) => isPlainObject(_) && !isShapeless(_ as Schema))
  )
}

function listOf(...lists: unknown[]): Schema[] {
  return lists.flatMap(_ => (Array.isArray(_) ? _.filter(isPlainObject) : []))
}

function entriesOf(map: unknown): [string, unknown][] {
  return isPlainObject(map) ? Object.entries(map as object) : []
}

/** The schemas in a list, or in an object like `properties` */
function placesIn(holder: unknown): Place[] {
  return Array.isArray(holder) || isPlainObject(holder)
    ? Object.entries(holder as Place['holder']).flatMap(([key, schema]) =>
        isPlainObject(schema) ? [{holder: holder as Place['holder'], key, schema: schema as Schema}] : [],
      )
    : []
}

/** The schemas that hold for some objects only, and those that say for which */
function conditionsOf(schema: Schema): Schema[] {
  const {if: test, then, else: otherwise, dependencies, dependentRequired, dependentSchemas} = schema
  const isForbidden = (then as unknown) === false && requiresJustOne(test)
  const branches = test === undefined ? [] : [isForbidden ? undefined : test, then, otherwise]
  const dependents = [dependencies, dependentRequired, dependentSchemas].flatMap(entriesOf)
  const names = dependents.flatMap(([key, _]) => [key, ...(Array.isArray(_) ? _ : [])])
  return [
    ...listOf([...branches, ...dependents.map(_ => _[1])]),
    ...(names.length ? [{required: names} as unknown as Schema] : []),
  ]
}

/** Whether `schema` is like `{required: ['a']}`. With `then: false`, no object can have an `a` */
function requiresJustOne(schema: unknown): boolean {
  if (!isPlainObject(schema)) {
    return false
  }
  const {required, ...others} = schema as Schema
  return Array.isArray(required) && required.length === 1 && isShapeless(others as Schema)
}

/** What the schemas and their members say of an object, and with `isAll` also what their own conditions and `not`s do */
function read(schemas: Schema[], isAll = false): Said {
  const said: Said = {names: new Set(), patterns: new Set(), values: new Map(), isOpen: false}
  const all = new Set(schemas)
  const addValue = (where: string, place: Place) => {
    said.values.set(where, [...(said.values.get(where) ?? []), place])
  }
  for (const one of all) {
    const {additionalProperties, patternProperties, properties, required, unevaluatedProperties} = one
    entriesOf(properties).forEach(([name]) => said.names.add(name))
    entriesOf(patternProperties).forEach(([pattern]) => said.patterns.add(pattern))
    if (Array.isArray(required) && (isAll || one.type === 'object' || properties !== undefined)) {
      required.forEach(_ => said.names.add(_))
    }
    said.isOpen ||= [additionalProperties, unevaluatedProperties].some(_ => _ !== undefined && _ !== false)
    for (const keyword of ['properties', 'patternProperties', 'prefixItems', 'items'] as const) {
      placesIn(one[keyword]).forEach(_ => {
        // (`items` can be a schema itself)
        if (keyword !== 'items' || Array.isArray(one.items)) {
          addValue(`${keyword === 'prefixItems' ? 'items' : keyword}/${_.key}`, _)
        }
      })
    }
    for (const keyword of ['additionalProperties', 'items'] as const) {
      if (isPlainObject(one[keyword])) {
        addValue(keyword, {holder: one as unknown as Place['holder'], key: keyword, schema: one[keyword] as Schema})
      }
    }
    ;[...membersOf(one), ...listOf([one.extends].flat())].forEach(_ => all.add(_))
    if (isAll) {
      const values = [one.const, ...(Array.isArray(one.enum) ? one.enum : [])]
      const names = [...values.flatMap(entriesOf).map(([name]) => name), ...(allowedNames(one) ?? [])]
      names.forEach(_ => said.names.add(_))
      ;[...conditionsOf(one), ...listOf([one.not])].forEach(_ => all.add(_))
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
