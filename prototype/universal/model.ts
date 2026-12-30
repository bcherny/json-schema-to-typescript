/**
 * The model in the middle: what a schema says, without a word about the language that it is for.
 *
 * Each target asks two things of it, and may never mix them up:
 *
 * - `shapeOf`: which type a value has. It may be too wide, and never too narrow, so that decoding loses no valid value.
 * - the schemas themselves: which values are valid. A target writes a check for each keyword that its types don't express.
 *
 * What a target can do neither for goes in `losses`, with the place in the schema, instead of disappearing.
 */
import {createRequire} from 'node:module'

const {linkReferences} = createRequire(import.meta.url)('../../dist/src/references.js')

export type Schema = Record<string, any>
export type Kind = 'null' | 'boolean' | 'integer' | 'number' | 'string' | 'array' | 'object'
/** All that has to hold for one value: a `$ref` with keywords beside it, or an `allOf`, is several schemas */
export type Node = Schema[]

export interface Shape {
  /** What the value can be; `integer` is left out if there is `number` */
  kinds: Set<Kind>
  /** The kinds that no schema says, but whose keywords are there: `properties` without `"type": "object"` */
  isImplied: boolean
  /** The only values there are */
  values?: unknown[]
  /** Every schema that applies, without `$ref` and `allOf` */
  flat: Schema[]
  /** One type for each, each with all that is said beside the union */
  union?: Node[]
  /** The schema with the `anyOf` or `oneOf` that the union is of */
  unionOf?: Schema
  /** The property whose value says which member of the union it is, and the value for each */
  tag?: {name: string; values: unknown[][]}
  properties: Map<string, {node: Node; isRequired: boolean}>
  /** Of the keys that aren't in `properties`; none if there can't be such keys */
  others?: Node
  /** Whether some keys have types by a pattern, which `others` doesn't say */
  hasPatterns: boolean
  items?: Node
  /** The first items, if these have types of their own */
  first?: Node[]
}

export interface Loss {
  at: string
  keyword: string
  /** `unchecked`: invalid data gets through. `type`: it is checked, but the type doesn't show it */
  what: 'unchecked' | 'type'
  why: string
}

const KINDS: Kind[] = ['null', 'boolean', 'number', 'string', 'array', 'object']
export const FAMILIES: Record<string, Kind> = Object.fromEntries(
  (
    [
      [
        'object',
        'properties patternProperties additionalProperties required propertyNames minProperties maxProperties',
      ],
      ['object', 'dependencies dependentRequired dependentSchemas unevaluatedProperties'],
      ['array', 'items prefixItems additionalItems contains minItems maxItems uniqueItems unevaluatedItems'],
      ['string', 'minLength maxLength pattern format'],
      ['number', 'minimum maximum exclusiveMinimum exclusiveMaximum multipleOf'],
    ] as [Kind, string][]
  ).flatMap(([kind, keys]) => keys.split(' ').map(_ => [_, kind])),
)
/** More members than this are one type that fits all */
const MAX_MEMBERS = 64

export const isObject = (_: unknown): _ is Schema => typeof _ === 'object' && _ !== null && !Array.isArray(_)

export function kindOf(value: unknown): Kind {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value as Kind
}

export async function readModel(schema: unknown): Promise<Model> {
  const root = structuredClone(schema)
  const read = () => Promise.reject(new Error('The prototype only reads schemas in one file'))
  const linked = await linkReferences(root, 'file:///schema.json', read, false, undefined, undefined, {
    isDynamicKept: true,
  })
  return new Model(root, linked)
}

export class Model {
  readonly losses: Loss[] = []
  readonly root: Node
  /** Whether nothing beside a `$ref` counts */
  readonly isOldRef: boolean
  private readonly linked: any
  private readonly ids = new Map<unknown, number>()
  private readonly shapes = new Map<string, Shape>()
  private readonly nodes = new Map<string, Node>()
  private readonly origins = new WeakMap<object, object>()
  private readonly variants = new Map<string, Schema>()

  constructor(root: any, linked: any) {
    this.linked = linked
    this.root = [root]
    this.isOldRef = /draft-0[3-7]/.test(root?.$schema ?? 'draft-07')
  }

  lose(schema: unknown, keyword: string, what: Loss['what'], why: string): void {
    const at = this.pointerOf(schema)
    if (!this.losses.some(_ => _.at === at && _.keyword === keyword && _.what === what)) {
      this.losses.push({at, keyword, what, why})
    }
  }

  pointerOf(schema: unknown): string {
    const path = this.linked.pointerOf(this.origins.get(schema as object) ?? schema)
    return path ? ['#', ...path].join('/') : '#?'
  }

  /** Where a `$ref` leads: undefined if nowhere that is known before the value is */
  target(schema: Schema): unknown {
    const dynamic = this.linked.dynamicLinks.get(schema)
    if (dynamic) return dynamic.node
    const link = this.linked.links.get(schema.$ref)
    if (!link?.target) throw link?.error ?? new Error(`Can't follow ${schema.$ref}`)
    return link.target.node
  }

  hasRef(schema: Schema): boolean {
    return typeof schema.$ref === 'string' || this.linked.dynamicLinks.has(schema)
  }

  /** What says that two nodes are the same */
  keyOf(node: Node): string {
    const id = (_: unknown) => this.ids.get(_) ?? (this.ids.set(_, this.ids.size), this.ids.size - 1)
    return [...new Set(node.map(id))].sort((a, b) => a - b).join()
  }

  /** The same object for what is the same after following each `$ref`, for a target to name it once */
  resolve(node: Node): Node {
    const flat = this.flatten(node)
    const key = this.keyOf(flat)
    return this.nodes.get(key) ?? (this.nodes.set(key, flat), flat)
  }

  /** Every schema that applies to the same value, without `$ref` and `allOf` */
  private flatten(node: Node): Schema[] {
    const seen = new Set<any>(node)
    const flat: Schema[] = []
    for (const schema of seen) {
      if (!isObject(schema)) {
        if (schema === false) flat.push(schema as any)
        continue
      }
      const isRef = this.hasRef(schema)
      if (isRef) seen.add(this.target(schema))
      if (isRef && this.isOldRef) continue
      if (Array.isArray(schema.allOf)) schema.allOf.forEach(_ => seen.add(_))
      // (without what was followed, or following it again would bring back a union that `without` took out)
      const own = ['$ref', '$dynamicRef', '$recursiveRef', 'allOf'].reduce(
        (_, key) => (key in _ ? this.without(_, key) : _),
        schema,
      )
      if (Object.keys(own).length) flat.push(own)
    }
    return flat
  }

  private without(schema: Schema, keyword: string): Schema {
    const key = `${this.keyOf([schema])} ${keyword}`
    let variant = this.variants.get(key)
    if (!variant) {
      variant = {...schema}
      delete variant[keyword]
      this.origins.set(variant, this.origins.get(schema) ?? schema)
      this.variants.set(key, variant)
    }
    return variant
  }

  shapeOf(node: Node, depth = 0): Shape {
    const key = this.keyOf(node)
    let shape = this.shapes.get(key)
    if (!shape) this.shapes.set(key, (shape = this.makeShape(this.flatten(node), depth)))
    return shape
  }

  private makeShape(flat: Schema[], depth: number): Shape {
    const shape: Shape = {kinds: new Set(KINDS), isImplied: false, flat, properties: new Map(), hasPatterns: false}
    const limit = (kinds: Kind[]) => {
      const has = (_: Kind) => kinds.includes(_) || (_ === 'integer' && kinds.includes('number'))
      const isInteger = kinds.includes('integer') && !kinds.includes('number')
      const next = [...shape.kinds].map(_ => (_ === 'number' && isInteger ? 'integer' : _)).filter(has)
      shape.kinds = new Set(next)
    }
    let isSaid = false
    const implied = new Set<Kind>()
    for (const schema of flat) {
      if ((schema as unknown) === false) {
        limit([])
        isSaid = true
        continue
      }
      const values = 'const' in schema ? [schema.const] : Array.isArray(schema.enum) ? schema.enum : undefined
      if (values) {
        const texts = values.map(_ => JSON.stringify(_))
        shape.values = shape.values ? shape.values.filter(_ => texts.includes(JSON.stringify(_))) : values
        limit([...new Set(values.map(kindOf))])
        isSaid = true
      }
      if (schema.type !== undefined) {
        limit([].concat(schema.type))
        isSaid = true
      }
      Object.keys(schema).forEach(_ => FAMILIES[_] && implied.add(FAMILIES[_]))
    }
    shape.values = shape.values?.filter(_ => {
      const kind = kindOf(_)
      return shape.kinds.has(kind) || (kind === 'integer' && shape.kinds.has('number'))
    })
    if (shape.kinds.has('object') && !shape.values) this.addProperties(shape)
    if (shape.kinds.has('array') && !shape.values) this.addItems(shape)
    if (!shape.values) this.addUnion(shape, depth)
    // (`title` and the like imply nothing. A union says more than the keywords beside it)
    // `minimum` alone says less of what is meant than `properties` does, and json2ts reads it the same way.
    if (!isSaid && implied.size && !shape.union && [...implied].every(_ => _ === 'object' || _ === 'array')) {
      shape.isImplied = true
      limit([...implied])
    }
    return shape
  }

  private addProperties(shape: Shape): void {
    const required = new Set<string>()
    const others: Node = []
    let isClosed = false
    for (const schema of shape.flat) {
      if (Array.isArray(schema.required)) schema.required.forEach(_ => required.add(_))
      const patterns = Object.keys(isObject(schema.patternProperties) ? schema.patternProperties : {})
      shape.hasPatterns ||= patterns.length > 0
      if (schema.additionalProperties === false && !patterns.length) isClosed = true
      if (isObject(schema.additionalProperties)) others.push(schema.additionalProperties)
    }
    for (const schema of shape.flat) {
      if (!isObject(schema.properties)) continue
      for (const [name, value] of Object.entries(schema.properties)) {
        const known = shape.properties.get(name)
        if (known) known.node.push(value)
        else shape.properties.set(name, {node: [value], isRequired: required.has(name)})
      }
    }
    for (const name of required) {
      if (!shape.properties.has(name)) shape.properties.set(name, {node: [], isRequired: true})
    }
    // (with more than one schema, `additionalProperties` of one is also about the `properties` of the other)
    if (!isClosed) shape.others = shape.hasPatterns ? [] : others
  }

  private addItems(shape: Shape): void {
    for (const schema of shape.flat) {
      const first = schema.prefixItems ?? (Array.isArray(schema.items) ? schema.items : undefined)
      if (first) shape.first ??= first.map((_: Schema) => [_])
      else if (isObject(schema.items)) (shape.items ??= []).push(schema.items)
    }
  }

  private addUnion(shape: Shape, depth: number): void {
    for (const schema of shape.flat) {
      for (const keyword of ['oneOf', 'anyOf']) {
        const members = schema[keyword]
        if (!Array.isArray(members) || !members.length) continue
        const rest = [...shape.flat.filter(_ => _ !== schema), this.without(schema, keyword)]
        // such as `anyOf: [{required: ['a']}, {required: ['b']}]`: no other type, only another check
        if (rest.some(_ => _.type || _.properties) && members.every(_ => this.isOnlyCheck(_))) {
          this.lose(schema, keyword, 'type', 'its members only differ in rules, not in types')
          continue
        }
        if (members.length > MAX_MEMBERS || depth > 3) {
          this.lose(schema, keyword, 'type', 'too many combinations for a type')
          continue
        }
        const nodes = members.map((_: Schema) => this.resolve([_, ...rest]))
        const possible = nodes.filter(_ => {
          const {kinds, values} = this.shapeOf(_, depth + 1)
          return kinds.size && values?.length !== 0
        })
        shape.union = [...new Map(possible.map(_ => [this.keyOf(_), _])).values()]
        shape.unionOf = schema
        shape.tag = this.findTag(shape.union)
        return
      }
    }
  }

  private isOnlyCheck(schema: unknown): boolean {
    if (!isObject(schema)) return true
    const silent = ['required', 'not', 'title', 'description', '$comment', 'minProperties', 'maxProperties']
    return Object.keys(schema).every(_ => silent.includes(_))
  }

  private findTag(members: Node[]): Shape['tag'] {
    const shapes = members.map(_ => this.shapeOf(_))
    if (members.length < 2 || !shapes.every(_ => _.kinds.size === 1 && _.kinds.has('object') && !_.union)) return
    for (const [name, {isRequired}] of shapes[0].properties) {
      if (!isRequired) continue
      const values = shapes.map(_ => {
        const property = _.properties.get(name)
        return (property?.isRequired && this.shapeOf(property.node).values) || []
      })
      const all = values.flat()
      if (values.every(_ => _.length) && all.every(_ => typeof _ === 'string') && new Set(all).size === all.length) {
        return {name, values}
      }
    }
    return
  }

  /** What to call it, if the schema says so */
  nameOf(node: Node): string | undefined {
    for (const schema of node) {
      if (!isObject(schema)) continue
      const path: string[] | undefined = this.linked.pointerOf(this.origins.get(schema) ?? schema)
      if (path && /^(definitions|\$defs)$/.test(path.at(-2) ?? '')) return path.at(-1)
    }
    return
  }
}

/** The names of things in the output, each used once */
export class Names {
  private readonly taken: Set<string>
  constructor(reserved: Iterable<string>) {
    this.taken = new Set(reserved)
  }
  take(wish: string): string {
    const words = wish.match(/[\p{L}\p{N}]+/gu) ?? ['Value']
    const base = words
      .map(_ => _[0].toUpperCase() + _.slice(1))
      .join('')
      .replace(/^(?!\p{Lu})/u, 'X')
    let name = base
    for (let i = 2; this.taken.has(name); i++) name = `${base}${i}`
    this.taken.add(name)
    return name
  }
}
