/**
 * Random schemas with values to try on them, for values.js. Everything comes from a few names and
 * literals, so that the parts of a schema say something about the same properties and values.
 *
 * We reject some valid values on purpose, and those would drown out everything else. So the schemas
 * keep to what `isFair` says.
 */
const {makeRng} = require('./schemaGen')

const KEYS = ['a', 'b', 'c', 'x-1']
const STRINGS = ['x', 'y', 'z']
const ODD_PATTERN = '^[ab]$' // one that TypeScript can't express
const ROOT = '#'
const DRAFT_7 = 'http://json-schema.org/draft-07/schema#'
const DRAFT_2020 = 'https://json-schema.org/draft/2020-12/schema'

/** Returns a schema, and the values to try on its root and on each of its definitions */
function generateCase(seed) {
  const random = makeRng(seed)
  const g = new Generator(random)
  const definitions = ['Def0', 'Other1', 'Third2'].slice(0, g.upTo(4))
  g.definitions = Object.fromEntries(definitions.map(name => [name, true]))
  for (const name of definitions) {
    g.definitions[name] = g.chance(0.6) ? g.object(1) : g.schema(1)
    g.ready.push(name)
  }

  const root = g.chance(0.6) ? g.object(0) : g.schema(0)
  const schema = {$schema: DRAFT_2020, ...(typeof root === 'object' ? root : {})}
  if (definitions.length) schema.$defs = g.definitions
  g.root = root

  const values = {'': g.values(schema)}
  for (const name of definitions) values[name] = g.values(g.definitions[name])
  return {schema: g.chance(0.3) ? toDraft7(schema) : schema, values}
}

class Generator {
  constructor(random) {
    this.random = random
    this.definitions = {}
    this.ready = [] // the definitions that are made already
    this.isInside = false // whether what is made now is for a property or an item, not for the whole value
  }
  chance(p) {
    return this.random() < p
  }
  /** A whole number below `n` */
  upTo(n) {
    return Math.floor(this.random() * n)
  }
  pick(list) {
    return list[this.upTo(list.length)]
  }
  /** Some of a list, at least `min` of them */
  some(list, min = 0) {
    const some = list.filter(() => this.chance(0.5))
    return some.length < min ? list.slice(0, min) : some
  }
  list(length, make) {
    return Array.from({length}, make)
  }

  // ------------------------------------------------------------------------- schemas

  schema(depth) {
    const n = this.random()
    if (depth > 3 || n < 0.35) return this.simple()
    if (n < 0.6) return this.object(depth)
    if (n < 0.75) return this.array(depth)
    if (n < 0.9) return this.combination(depth)
    return this.ref() ?? this.simple()
  }

  /** A schema for a property or an item */
  inside(depth) {
    const {isInside} = this
    this.isInside = true
    const schema = this.schema(depth)
    this.isInside = isInside
    return schema
  }

  simple() {
    switch (this.upTo(8)) {
      case 0:
        return {type: 'string'}
      case 1:
        return {type: this.pick(['number', 'integer', 'boolean', 'null'])}
      case 2:
        return {type: this.pick([['string', 'null'], ['string', 'number'], ['boolean', 'null']])}
      case 3:
        return {const: this.pick([...STRINGS, 1, null])}
      case 4:
        return {enum: ['x', 1, null].slice(this.upTo(2))}
      case 5:
        return this.pick([true, {}, {type: ['string', 'null'], not: {type: 'null'}}, {enum: STRINGS, not: {const: 'x'}}])
      default:
        return {enum: this.some(STRINGS, 1)}
    }
  }

  object(depth) {
    const schema = {type: this.chance(0.1) ? ['object', 'null'] : 'object'}
    const keys = this.some(KEYS)
    if (keys.length) schema.properties = Object.fromEntries(keys.map(key => [key, this.inside(depth + 1)]))
    if (this.chance(0.5)) schema.required = this.some(KEYS, 1)
    if (this.chance(0.3)) schema.additionalProperties = this.chance(0.5) ? false : this.inside(depth + 2)
    else if (this.chance(0.15)) schema.unevaluatedProperties = this.chance(0.5) ? false : this.inside(depth + 2)
    if (this.chance(0.1)) schema.patternProperties = {[this.pick(['^x-', ODD_PATTERN])]: this.inside(depth + 2)}
    if (schema.patternProperties?.[ODD_PATTERN] !== undefined) schema.additionalProperties = false
    if (this.chance(0.05)) schema.propertyNames = {enum: this.some(KEYS, 2)}
    if (this.chance(0.1)) schema.dependentRequired = {[this.pick(KEYS)]: this.some(KEYS, 1)}
    if (this.chance(0.05)) schema.minProperties = 1 + this.upTo(2)
    if (this.chance(0.05)) schema.not = {required: this.some(KEYS, 1)}
    if (this.chance(0.12)) Object.assign(schema, this.condition(schema, depth))
    if (this.chance(0.1)) schema.dependentSchemas = {[this.pick(KEYS)]: this.branch(depth)}
    if (this.chance(0.1)) schema[this.pick(['allOf', 'anyOf', 'oneOf'])] = this.list(1 + this.upTo(3), () => this.object(depth + 2))
    return schema
  }

  condition(schema, depth) {
    const key = this.pick(KEYS)
    if (this.chance(0.7)) schema.properties = {...schema.properties, [key]: {enum: STRINGS}}
    const condition = {if: {properties: {[key]: this.chance(0.7) ? {const: this.pick(STRINGS)} : {enum: this.some(STRINGS, 1)}}}}
    if (this.chance(0.6)) condition.if.required = [key]
    if (this.chance(0.8)) condition.then = this.branch(depth)
    if (this.chance(0.5)) condition.else = this.branch(depth)
    return condition
  }

  branch(depth) {
    return this.chance(0.4) ? {required: this.some(KEYS, 1)} : this.object(depth + 2)
  }

  array(depth) {
    const schema = {type: 'array'}
    if (this.chance(0.4)) schema.prefixItems = this.list(1 + this.upTo(3), () => this.inside(depth + 1))
    if (this.chance(0.7)) schema.items = schema.prefixItems && this.chance(0.4) ? false : this.inside(depth + 1)
    else if (this.chance(0.1)) schema.unevaluatedItems = this.chance(0.5) ? false : this.inside(depth + 2)
    if (this.chance(0.3)) schema.minItems = this.upTo(3)
    if (this.chance(0.3)) schema.maxItems = (schema.minItems ?? 0) + this.upTo(3)
    if (this.chance(0.05)) schema.contains = this.simple()
    return schema
  }

  combination(depth) {
    const keyword = this.pick(['allOf', 'anyOf', 'oneOf'])
    const sameKind = this.chance(0.7) && this.pick(['object', 'array', 'simple'])
    return {[keyword]: this.list(2 + this.upTo(2), () => (sameKind ? this[sameKind](depth + 1) : this.schema(depth + 1)))}
  }

  ref() {
    // One that leads back to itself without a property or an item in between says nothing
    const names = this.isInside ? [...Object.keys(this.definitions), ROOT] : this.ready
    if (!names.length) return
    const name = this.pick(names)
    const schema = {$ref: name === ROOT ? ROOT : `#/$defs/${name}`}
    if (this.chance(0.2)) schema.description = 'This one'
    if (this.chance(0.15)) Object.assign(schema, this.object(3))
    return schema
  }

  // -------------------------------------------------------------------------- values

  /** Values that may be valid: most are made to fit the schema, and half of them are then changed a little */
  values(schema) {
    const values = this.list(30, (_, n) => (n % 2 ? this.change(this.fit(schema, 0)) : this.fit(schema, 0)))
    return [...new Map(values.map(value => [JSON.stringify(value), value])).values()]
  }

  any(depth) {
    const n = this.upTo(depth > 2 ? 7 : 10)
    if (n < 3) return this.pick(STRINGS)
    if (n < 7) return ['other', 1, true, null][n - 3]
    if (n < 8) return this.list(this.upTo(3), () => this.any(depth + 1))
    return Object.fromEntries(this.some(KEYS).map(key => [key, this.any(depth + 1)]))
  }

  /** A value that follows most of a schema, as far as one can tell from reading it once */
  fit(schema, depth) {
    if (typeof schema !== 'object' || depth > 8) return this.any(depth)
    if (schema.$ref) {
      const {$ref, ...rest} = schema
      return this.merge([$ref === ROOT ? this.root : this.definitions[$ref.split('/').pop()], rest], depth)
    }
    const {allOf, anyOf, oneOf, if: _if, then, else: otherwise, dependentSchemas, ...own} = schema
    const parts = [...(allOf ?? [])]
    if (anyOf) parts.push(this.pick(anyOf))
    if (oneOf) parts.push(this.pick(oneOf))
    if (_if) parts.push(...(this.chance(0.5) ? [_if, then] : [otherwise]).filter(Boolean))
    for (const [key, one] of Object.entries(dependentSchemas ?? {})) {
      if (this.chance(0.5)) parts.push({type: 'object', required: [key]}, one)
    }
    if (parts.length) return this.merge([...parts, own], depth)
    if ('const' in schema) return schema.const
    if (schema.enum) return this.pick(schema.enum)
    switch (Array.isArray(schema.type) ? this.pick(schema.type) : schema.type) {
      case 'string':
        return this.pick([...STRINGS, 'other'])
      case 'number':
        return this.pick([0, 1, 1.5])
      case 'integer':
        return this.upTo(3)
      case 'boolean':
        return this.chance(0.5)
      case 'null':
        return null
      case 'array':
        return this.fitArray(schema, depth)
      case 'object':
        return this.fitObject(schema, depth)
      default:
        return schema.properties || schema.required ? this.fitObject(schema, depth) : this.any(depth)
    }
  }

  fitArray({prefixItems = [], items = true, minItems = 0, maxItems = minItems + 3}, depth) {
    const most = items === false ? Math.min(maxItems, prefixItems.length) : maxItems
    const length = Math.min(minItems + this.upTo(3), Math.max(most, 0))
    return this.list(length, (_, n) => this.fit(prefixItems[n] ?? items, depth + 1))
  }

  fitObject({properties = {}, required = [], additionalProperties = true, patternProperties = {}}, depth) {
    const value = {}
    for (const key of KEYS) {
      if (!required.includes(key) && this.chance(0.5)) continue
      const [pattern] = Object.keys(patternProperties).filter(_ => new RegExp(_).test(key))
      const schema = properties[key] ?? patternProperties[pattern] ?? additionalProperties
      if (schema !== false || required.includes(key)) value[key] = this.fit(schema, depth + 1)
    }
    return value
  }

  /** Has the properties of a value for each schema. If they aren't all objects, it's the value for one of them */
  merge(schemas, depth) {
    const said = schemas.filter(schema => typeof schema === 'object' && Object.keys(schema).some(_ => _ !== 'description'))
    const values = said.map(schema => this.fit(schema, depth + 1))
    if (!values.length) return this.any(depth)
    const areObjects = values.every(value => value && typeof value === 'object' && !Array.isArray(value))
    return areObjects ? Object.assign({}, ...values) : this.pick(values)
  }

  change(value) {
    if (value === null || typeof value !== 'object' || this.chance(0.1)) return this.any(1)
    const changed = Array.isArray(value) ? [...value] : {...value}
    const key = Array.isArray(value) ? this.upTo(value.length + 1) : this.pick(KEYS)
    if (key in changed && this.chance(0.4)) Array.isArray(changed) ? changed.pop() : delete changed[key]
    else changed[key] = key in changed && this.chance(0.5) ? this.change(changed[key]) : this.any(1)
    return changed
  }
}

/** The same schema in the words of draft 7, without what that can't say */
function toDraft7(schema) {
  const convert = node => {
    if (Array.isArray(node)) return node.map(convert)
    if (node === null || typeof node !== 'object') return node
    const {$defs, prefixItems, items, unevaluatedItems, unevaluatedProperties, ...others} = node
    const {dependentRequired, dependentSchemas, ...rest} = others
    if (prefixItems) {
      rest.items = prefixItems
      if (items !== undefined) rest.additionalItems = items
    } else if (items !== undefined) rest.items = items
    if (dependentRequired || dependentSchemas) rest.dependencies = {...dependentRequired, ...dependentSchemas}
    if ($defs) rest.definitions = $defs
    if (rest.$ref) rest.$ref = rest.$ref.replace('$defs', 'definitions')
    return Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, convert(value)]))
  }
  return {...convert(schema), $schema: DRAFT_7}
}

/**
 * Whether we mean to accept all valid values of a schema:
 * - We read `properties` without a `type` as "this is an object", and `items` as "this is an array".
 * - With a pattern that TypeScript can't express, we expect all keys to match it.
 */
function isFair(node, isCondition = false) {
  if (node === null || typeof node !== 'object') return true
  if (Array.isArray(node)) return node.every(one => isFair(one))
  const isMissingType = !isCondition && !node.type && !node.$ref && TYPED_KEYWORDS.some(key => key in node)
  const isOpen = node.patternProperties?.[ODD_PATTERN] !== undefined && node.additionalProperties !== false
  if (isMissingType || isOpen) return false
  return Object.entries(node).every(([key, value]) => {
    if (key === 'const' || key === 'enum') return true
    if (MAPS.includes(key)) return Object.values(value).every(one => isFair(one, DEPENDENTS.includes(key)))
    return isFair(value, ['if', 'then', 'else', 'not'].includes(key))
  })
}

const DEPENDENTS = ['dependentSchemas', 'dependencies']
const MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentRequired', ...DEPENDENTS]
const TYPED_KEYWORDS = [
  ...['properties', 'required', 'additionalProperties', 'patternProperties', 'propertyNames', 'dependentRequired'],
  ...['dependencies', 'minProperties', 'unevaluatedProperties'],
  ...['items', 'prefixItems', 'additionalItems', 'minItems', 'maxItems', 'unevaluatedItems', 'contains'],
]

module.exports = {generateCase, isFair, DRAFT_7}
