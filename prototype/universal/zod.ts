/** Zod 4: a schema that has the type, with a `refine` for each rule that Zod has no method for. */
import {FAMILIES, isObject, kindOf, Names, type Kind, type Model, type Node, type Schema, type Shape} from './model.ts'

const text = (_: unknown) => JSON.stringify(_).replace(/[\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16)}`)
const key = (_: string) => (/^[A-Za-z_$][\w$]*$/.test(_) ? _ : _ === '__proto__' ? '["__proto__"]' : text(_))

const TESTS: Record<string, string> = {
  object: 'isObject(v)',
  array: 'Array.isArray(v)',
  string: "typeof v === 'string'",
  number: "typeof v === 'number'",
}

const HELPERS = `const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const fits = (schema: z.ZodType, v: unknown) => schema.safeParse(v).success
const count = (schemas: z.ZodType[], v: unknown) => schemas.filter(_ => fits(_, v)).length
const same = (a: unknown, b: unknown): boolean =>
  a === b ||
  (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((_, i) => same(_, b[i]))) ||
  (isObject(a) && isObject(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(_ => Object.hasOwn(b, _) && same(a[_], b[_])))
const length = (v: string) => [...v].length
/** (0.3 is a multiple of 0.1, whatever 0.3 / 0.1 says) */
const isMultiple = (v: number, of: number) => Math.abs(v / of - Math.round(v / of)) < 1e-9 * Math.max(1, Math.abs(v / of))`

export function toZod(model: Model, name: string): string {
  return new Zod(model, name).print()
}

class Zod {
  private readonly names = new Names([])
  private readonly known = new Map<string, string>()
  /** The names of the schemas being written, for one in itself to be written as a `z.lazy` */
  private readonly open = new Set<string>()
  private readonly recursive = new Set<string>()
  /** The same for those without a name, and the name if they turned out to need one */
  private readonly inline = new Map<string, string>()
  private readonly declarations: string[] = []
  private readonly model: Model
  private readonly root: string

  constructor(model: Model, name: string) {
    this.model = model
    this.root = this.names.take(name)
  }

  print(): string {
    const node = this.model.resolve(this.model.root)
    this.define(node, this.root, false)
    return [`// Generated from a JSON Schema`, `import {z} from 'zod'`, ...this.declarations, HELPERS].join('\n\n')
  }

  /** A schema for a node. `isExact` is for one in a rule such as `not`, where `properties` alone doesn't mean "an object" */
  private write(node: Node, isExact = false): string {
    const resolved = this.model.resolve(node)
    const id = this.model.keyOf(resolved) + (isExact ? '!' : '')
    const known = this.known.get(id)
    if (known) {
      // (a constant can't be used before it is there)
      if (this.open.has(known)) this.recursive.add(known)
      return this.open.has(known) ? `z.lazy(() => ${known})` : known
    }
    const name = this.model.nameOf(node) ?? this.model.nameOf(resolved)
    // (whatever a `$ref` leads to can lead back to itself)
    if (name !== undefined || node.some(_ => isObject(_) && this.model.hasRef(_))) {
      return this.define(resolved, this.names.take(name ?? `${this.root} part`), isExact)
    }
    // (nor does everything that does have a `$ref` right here: it can be one in an `allOf`)
    if (this.inline.has(id)) {
      const own = this.names.take(`${this.root} part`)
      this.inline.set(id, own)
      this.known.set(id, own)
      this.open.add(own)
      this.recursive.add(own)
      return `z.lazy(() => ${own})`
    }
    this.inline.set(id, '')
    const code = this.expression(resolved, isExact)
    const own = this.inline.get(id)
    this.inline.delete(id)
    if (!own) return code
    this.open.delete(own)
    this.declarations.push(`const ${own}: z.ZodType = ${code}`)
    return own
  }

  private define(node: Node, name: string, isExact: boolean): string {
    this.known.set(this.model.keyOf(node) + (isExact ? '!' : ''), name)
    this.open.add(name)
    const code = this.expression(node, isExact)
    this.open.delete(name)
    const isRecursive = this.recursive.has(name)
    if (isRecursive) {
      this.model.lose(
        node[0],
        '$ref',
        'type',
        'TypeScript infers no type for a Zod schema in itself; json2ts would write it',
      )
    }
    this.declarations.push(
      `export const ${name}${isRecursive ? ': z.ZodType' : ''} = ${code}\nexport type ${name} = z.infer<typeof ${name}>`,
    )
    return name
  }

  private expression(node: Node, isExact: boolean): string {
    const shape = this.model.shapeOf(node)
    // what `minLength` or `properties` says of a string or an object leaves all other values alone
    const families = new Set(shape.flat.flatMap(_ => Object.keys(_).flatMap(key => FAMILIES[key] ?? [])))
    const isLoose = families.size > 0 && (shape.isImplied ? isExact : shape.kinds.size === 6)
    const {kinds} = shape
    const rules = [...new Set(shape.flat.flatMap(_ => this.rules(_, shape)))]
    const said = shape.flat.map(_ => _.description).find(_ => typeof _ === 'string')
    const end = rules.map(_ => `.refine(v => ${_})`).join('') + (said && !isExact ? `.describe(${text(said)})` : '')
    if (shape.union && !shape.values) {
      if (!shape.union.length) return 'z.never()'
      const members = shape.union.map(_ => this.write(_, isExact))
      return (members.length === 1 ? members[0] : `z.union([${members.join(', ')}])`) + end
    }
    if (shape.values) return this.values(shape.values) + end
    if (!kinds.size) return 'z.never()'
    const isAny = !isLoose && kinds.size >= 6
    if (isAny) return 'z.unknown()' + end
    const parts = [...kinds].map(_ => this.kind(_, shape, isExact))
    if (isLoose) {
      const implied = [...families]
      const tests = implied.map(_ => TESTS[_]).join(' || ')
      return `z.union([${[...implied.map(_ => this.kind(_, shape, isExact)), `z.custom<unknown>(v => !(${tests}))`].join(', ')}])${end}`
    }
    return (parts.length === 1 ? parts[0] : `z.union([${parts.join(', ')}])`) + end
  }

  private values(values: unknown[]): string {
    const simple = values.filter(_ => _ === null || typeof _ !== 'object')
    const parts = values
      .filter(_ => _ !== null && typeof _ === 'object')
      .map(_ => `z.unknown().refine(v => same(v, ${text(_)}))`)
    const strings = simple.length > 1 && simple.every(_ => typeof _ === 'string')
    const unique = [...new Set(simple)]
    if (simple.length)
      parts.unshift(
        strings ? `z.enum([${unique.map(text).join(', ')}])` : `z.literal([${unique.map(text).join(', ')}])`,
      )
    return parts.length === 0 ? 'z.never()' : parts.length === 1 ? parts[0] : `z.union([${parts.join(', ')}])`
  }

  private kind(kind: Kind, shape: Shape, isExact: boolean): string {
    const each = (key: string, type: string, write: (_: any, schema: Schema) => string) =>
      shape.flat.map(_ => (typeof _[key] === type ? write(_[key], _) : '')).join('')
    switch (kind) {
      case 'null':
        return 'z.null()'
      case 'boolean':
        return 'z.boolean()'
      case 'string':
        return (
          'z.string()' +
          // (Zod counts UTF-16 units, and the specification counts characters)
          each('minLength', 'number', _ =>
            _ > 1 ? `.refine(v => length(v) >= ${_}, 'must have at least ${_} characters')` : `.min(${_})`,
          ) +
          each('maxLength', 'number', _ => `.refine(v => length(v) <= ${_}, 'must have at most ${_} characters')`) +
          each('pattern', 'string', _ => `.regex(${this.regex(_)})`) +
          each('format', 'string', (_, schema) => {
            this.model.lose(schema, 'format', 'unchecked', `the prototype doesn't check formats (${_})`)
            return ''
          })
        )
      case 'integer':
      case 'number': {
        const limit = (key: string, method: string, exclusive: string) =>
          each(key, 'number', (_, schema) => `.${schema[exclusive] === true ? method.slice(0, 2) : method}(${_})`)
        return (
          // (`z.int()` rejects what is beyond 2^53)
          'z.number()' +
          (kind === 'integer' ? `.refine(Number.isInteger, 'must be an integer')` : '') +
          limit('minimum', 'gte', 'exclusiveMinimum') +
          limit('maximum', 'lte', 'exclusiveMaximum') +
          each('exclusiveMinimum', 'number', _ => `.gt(${_})`) +
          each('exclusiveMaximum', 'number', _ => `.lt(${_})`) +
          each('multipleOf', 'number', _ => `.refine(v => isMultiple(v, ${_}), 'must be a multiple of ${_}')`)
        )
      }
      case 'array': {
        const {first, items} = shape
        const all = first
          ? `z.array(z.unknown())` // the rules check each item: a tuple of Zod can't be shorter
          : `z.array(${items ? this.write(items, isExact) : 'z.unknown()'})`
        if (first) this.model.lose(shape.flat[0], 'prefixItems', 'type', 'the prototype has no tuples')
        return all + each('minItems', 'number', _ => `.min(${_})`) + each('maxItems', 'number', _ => `.max(${_})`)
      }
      case 'object':
        return this.object(shape, isExact)
    }
  }

  private object(shape: Shape, isExact: boolean): string {
    const {properties, others} = shape
    if (shape.hasPatterns) {
      this.model.lose(
        shape.flat.find(_ => _.patternProperties)!,
        'patternProperties',
        'type',
        'keys with a pattern are `unknown`',
      )
    }
    // Zod takes `__proto__` for no key at all
    const fields = [...properties]
      .filter(([name]) => name !== '__proto__')
      .map(([name, {node, isRequired}]) => {
        const code = node.length ? this.write(node, isExact) : 'z.unknown()'
        return `  ${key(name)}: ${this.indent(code)}${isRequired ? '' : '.optional()'},`
      })
    const isOne = shape.flat.filter(_ => isObject(_.properties) || _.additionalProperties !== undefined).length === 1
    const rest = !shape.hasPatterns && isOne && others?.length ? this.write(others, isExact) : undefined
    if (!fields.length) return `z.record(z.string(), ${rest ?? 'z.unknown()'})`
    const isClosed = isOne && !others && !shape.hasPatterns
    const body = `{\n${fields.join('\n')}\n}`
    return isClosed
      ? `z.strictObject(${body})`
      : rest
        ? `z.object(${body}).catchall(${rest})`
        : `z.looseObject(${body})`
  }

  private indent(code: string): string {
    return code.replace(/\n/g, '\n  ')
  }

  private regex(source: string): string {
    let flags = 'u'
    try {
      new RegExp(source, 'u')
    } catch {
      flags = ''
    }
    return `new RegExp(${text(source)}${flags && ", 'u'"})`
  }

  /** What a schema says that `kind` doesn't write, as expressions about `v` */
  private rules(schema: Schema, shape: Shape): string[] {
    if (!isObject(schema)) return []
    const {model} = this
    const rules: string[] = []
    const exact = (_: unknown) => (_ === false ? 'z.never()' : !isObject(_) ? 'z.unknown()' : this.write([_], true))
    const list = (_: string): unknown[] => (Array.isArray(schema[_]) ? schema[_] : [])
    const map = (_: string) => Object.entries(isObject(schema[_]) ? schema[_] : {})
    const has = (_: string) => schema[_] !== undefined
    const objects = (rule: string) => rules.push(`!isObject(v) || ${rule}`)
    const arrays = (rule: string) => rules.push(`!Array.isArray(v) || ${rule}`)

    if (shape.values) {
      // the values are listed, and only those that keep all other rules may stay
      const other = Object.fromEntries(Object.entries(schema).filter(([_]) => FAMILIES[_]))
      if (Object.keys(other).length && shape.values.some(_ => !['boolean', 'null'].includes(kindOf(_)))) {
        model.lose(schema, Object.keys(other)[0], 'unchecked', "the prototype doesn't check rules beside an `enum`")
      }
    }
    const all = (_: unknown[]) => `[${_.map(exact).join(', ')}]`
    // (the members have the same types, or it is a union above; only `oneOf` says more than that)
    if (list('oneOf').length) rules.push(`count(${all(schema.oneOf)}, v) === 1`)
    if (list('anyOf').length && !this.isUnionOf(shape, schema)) rules.push(`count(${all(schema.anyOf)}, v) > 0`)
    if (has('not')) rules.push(`!fits(${exact(schema.not)}, v)`)
    if (has('if') && (has('then') || has('else'))) {
      rules.push(`fits(${exact(schema.if)}, v) ? fits(${exact(schema.then)}, v) : fits(${exact(schema.else)}, v)`)
    }
    if (shape.values) return rules

    const patterns = map('patternProperties')
    const additional = schema.additionalProperties
    const isInType =
      !patterns.length &&
      shape.flat.filter(_ => isObject(_.properties) || _.additionalProperties !== undefined).length === 1 &&
      !shape.hasPatterns
    if (
      patterns.length ||
      (additional !== undefined &&
        additional !== true &&
        (!isInType || (additional === false && !shape.properties.size)))
    ) {
      const known = Object.keys(schema.properties ?? {}).map(text)
      const names = known.length ? [`[${known.join(', ')}].includes(k)`] : []
      const tests = patterns.map(([source]) => `${this.regex(source)}.test(k)`)
      const checks = patterns.map(([, value], i) => `(!${tests[i]} || fits(${exact(value)}, w))`)
      if (additional !== undefined && additional !== true) {
        checks.push(`(${[...names, ...tests, `fits(${exact(additional)}, w)`].join(' || ')})`)
      }
      objects(`Object.entries(v).every(([k, w]) => ${checks.join(' && ')})`)
    }
    // (Zod reads `z.unknown()` as a property that may be missing)
    if (list('required').length) objects(`[${schema.required.map(text).join(', ')}].every(k => Object.hasOwn(v, k))`)
    if (has('minProperties')) objects(`Object.keys(v).length >= ${schema.minProperties}`)
    if (has('maxProperties')) objects(`Object.keys(v).length <= ${schema.maxProperties}`)
    if (has('propertyNames')) objects(`Object.keys(v).every(k => fits(${exact(schema.propertyNames)}, k))`)
    for (const [name, value] of [...map('dependencies'), ...map('dependentRequired'), ...map('dependentSchemas')]) {
      const needs = Array.isArray(value)
        ? `[${value.map(text).join(', ')}].every(k => Object.hasOwn(v, k))`
        : `fits(${exact(value)}, v)`
      objects(`!Object.hasOwn(v, ${text(name)}) || ${needs}`)
    }
    const first = schema.prefixItems ?? (Array.isArray(schema.items) ? schema.items : undefined)
    if (first) {
      const rest = Array.isArray(schema.items) ? schema.additionalItems : schema.items
      arrays(`v.every((w, i) => fits(${all([...first, rest])}[Math.min(i, ${first.length})], w))`)
    }
    if (schema.uniqueItems === true) arrays('v.every((w, i) => !v.slice(0, i).some(_ => same(_, w)))')
    if (has('contains')) {
      arrays(
        `[v.filter(_ => fits(${exact(schema.contains)}, _)).length].every(n => n >= ${schema.minContains ?? 1} && n <= ${schema.maxContains ?? 'Infinity'})`,
      )
    }
    for (const key of ['unevaluatedProperties', 'unevaluatedItems']) {
      if (has(key)) model.lose(schema, key, 'unchecked', "the prototype doesn't check it")
    }
    return rules
  }

  private isUnionOf(shape: Shape, schema: Schema): boolean {
    return shape.union !== undefined && shape.unionOf === schema
  }
}
