/** Go: structs and unions that keep every value whole, and a check of all that the schema says. */
import {isObject, Names, type Model, type Node, type Schema, type Shape} from './model.ts'
import {RUNTIME} from './goRuntime.ts'

const RESERVED = 'Extra Validate MarshalJSON UnmarshalJSON Nullable'.split(' ')
/** (a text of JSON is one of Go, but for half a surrogate pair) */
const text = (_: unknown) => JSON.stringify(_).replace(/\\ud[89a-f][\da-f]{2}/gi, '\\ufffd')
const RAW = 'json.RawMessage'

export function toGo(model: Model, name: string, packageName: string): string {
  return new Go(model, name).print(packageName)
}

class Go {
  private readonly names = new Names(RESERVED)
  private readonly types = new Map<string, string>()
  private readonly checks = new Map<unknown, string>()
  private readonly declarations: string[] = []
  private readonly functions: string[] = []
  private readonly patterns = new Map<string, string>()
  /** The checks that let something through, so that `not` can't use them: it would reject what is valid */
  private readonly unsure = new Set<string>()
  /** The types being written */
  private readonly open = new Set<string>()
  private readonly model: Model
  private readonly root: string

  constructor(model: Model, name: string) {
    this.model = model
    this.root = this.names.take(name)
    this.types.set(model.keyOf(model.resolve(model.root)), this.root)
  }

  print(packageName: string): string {
    const {root, model} = this
    const type = this.define(model.resolve(model.root), root, true)
    const check = this.check(model.root[0])
    const patterns = [...this.patterns].map(([source, name]) => `var ${name} = regexp.MustCompile(${text(source)})`)
    return [
      `// Code generated from a JSON Schema. DO NOT EDIT.`,
      `package ${packageName}`,
      `import (\n${['bytes', 'encoding/json', 'fmt', 'math/big', 'regexp', 'strings', 'unicode/utf8'].map(_ => `\t"${_}"`).join('\n')}\n)`,
      `// Parse${root} checks everything that the schema says, then decodes. The error lists every mistake with its place.\nfunc Parse${root}(data []byte) (value ${type}, err error) {\n\tif err = validate(data, ${check}); err == nil {\n\t\terr = json.Unmarshal(data, &value)\n\t}\n\treturn\n}`,
      ...this.declarations,
      ...patterns,
      ...this.functions,
      RUNTIME,
    ].join('\n\n')
  }

  // ---- types

  /** How to write the type of a value where it is used. `null` makes it a pointer */
  private use(node: Node, hint: string): {type: string; isNullable: boolean} {
    const resolved = this.model.resolve(node)
    const shape = this.model.shapeOf(resolved)
    if (shape.union) {
      const others = shape.union.filter(_ => !this.isNull(_))
      if (others.length < shape.union.length) {
        if (others.length !== 1) return {type: this.define(resolved, hint, false, others), isNullable: true}
        const {type} = this.use(others[0], hint)
        return {type, isNullable: type !== RAW}
      }
      return {type: this.define(resolved, hint), isNullable: false}
    }
    const isNullable = shape.kinds.has('null') && shape.kinds.size > 1
    const type = this.define(resolved, hint)
    return {type, isNullable: isNullable && type !== RAW}
  }

  private isNull(node: Node): boolean {
    const {kinds, union} = this.model.shapeOf(node)
    return !union && kinds.size === 1 && kinds.has('null')
  }

  private define(node: Node, hint: string, isRoot = false, members = this.model.shapeOf(node).union): string {
    const {model} = this
    const shape = model.shapeOf(node)
    const key = model.keyOf(node)
    const known = this.types.get(key)
    if (known && !isRoot) return known
    if (this.open.has(key) && !isRoot) {
      // a list or map of itself, which has no name yet
      const own = this.names.take(model.nameOf(node) ?? hint)
      this.types.set(key, own)
      return own
    }
    const wish = model.nameOf(node) ?? hint
    const name = () => {
      if (isRoot) return this.root
      const taken = this.names.take(wish)
      this.types.set(key, taken)
      return taken
    }
    const kinds = [...shape.kinds].filter(_ => _ !== 'null')
    // `type Root T` has T's fields but not its methods, so the root is an alias of anything that isn't its own type
    const alias = (type: string) => {
      if (isRoot) this.declarations.push(`type ${this.root} = ${type}`)
      return isRoot ? this.root : type
    }
    if (members) return this.defineUnion(node, name(), members)
    if (shape.values) {
      const strings = shape.values.filter(_ => _ !== null)
      if (strings.length && strings.every(_ => typeof _ === 'string')) return this.defineEnum(node, name(), strings)
    }
    if (kinds.length > 1) {
      if (shape.kinds.size >= 6 || shape.values) {
        if (shape.values) model.lose(shape.flat[0], 'enum', 'type', 'Go has no type for some values of different types')
        return alias(RAW)
      }
      return this.defineUnion(
        node,
        name(),
        kinds.map(_ => [...node, {type: _}]),
      )
    }
    switch (kinds[0]) {
      case 'string':
        return alias('string')
      case 'boolean':
        return alias('bool')
      case 'integer':
        return alias('int64')
      case 'number':
        return alias('float64')
      case 'array':
        return shape.values ? alias(RAW) : this.closed(key, isRoot, () => this.listOf(shape, wish))
      case 'object':
        if (shape.values) return alias(RAW)
        return shape.properties.size
          ? this.defineObject(shape, name())
          : this.closed(key, isRoot, () => this.mapOf(shape, wish))
      default:
        return alias(RAW)
    }
  }

  private describe(shape: Shape, name: string): string {
    const said = shape.flat.map(_ => _.description ?? _.title).find(_ => typeof _ === 'string')
    return said ? `// ${name}: ${said.trim().replace(/\s*[\r\n]+\s*/g, '\n// ')}\n` : ''
  }

  private defineEnum(node: Node, name: string, values: string[]): string {
    const names = values.map(_ => this.names.take(`${name} ${_ || 'empty'}`))
    this.declarations.push(
      `${this.describe(this.model.shapeOf(node), name)}type ${name} string\n\nconst (\n${values.map((_, i) => `\t${names[i]} ${name} = ${text(_)}`).join('\n')}\n)`,
    )
    return name
  }

  /** Writes a list or map in place, or declares it if it is the root or refers to itself */
  private closed(key: string, isRoot: boolean, write: () => string): string {
    this.open.add(key)
    const type = write()
    this.open.delete(key)
    const name = isRoot ? this.root : this.types.get(key)
    if (name) this.declarations.push(`type ${name} ${type}`)
    return name ?? type
  }

  private listOf(shape: Shape, wish: string): string {
    if (shape.first) {
      this.model.lose(shape.flat[0], 'prefixItems', 'type', 'Go has no tuples')
      return `[]${RAW}`
    }
    return `[]${this.pointer(this.use(shape.items ?? [], `${wish} Item`))}`
  }

  private mapOf(shape: Shape, wish: string): string {
    const patterns = shape.flat.flatMap(_ => Object.values(_.patternProperties ?? {}) as Schema[])
    const isOnePattern = patterns.length === 1 && shape.flat.some(_ => _.additionalProperties === false)
    if (patterns.length && !isOnePattern) this.losePatterns(shape)
    const node = isOnePattern ? patterns : (shape.others ?? [])
    return `map[string]${this.pointer(this.use(node, `${wish} Value`))}`
  }

  private pointer({type, isNullable}: {type: string; isNullable: boolean}): string {
    return isNullable ? `*${type}` : type
  }

  private defineObject(shape: Shape, own: string): string {
    const names = new Names(RESERVED)
    const fields = [...shape.properties].map(([key, {node, isRequired}]) => {
      const used = this.use(node, `${own} ${key}`)
      const {isNullable} = used
      const type = used.type
      const isOptional = !isRequired && type !== RAW
      const full = isOptional && isNullable ? `Nullable[${type}]` : isOptional || isNullable ? `*${type}` : type
      return {key, name: names.take(key), type: full, isRequired, node}
    })
    if (shape.hasPatterns) this.losePatterns(shape)
    const isOpen = shape.others !== undefined || shape.hasPatterns
    const extra = isOpen ? this.pointer(this.use(shape.others ?? [], `${own} Extra`)) : RAW
    const extraField = `\n\n\t// Extra has all other keys, so that writing the value again loses nothing\n\tExtra map[string]${extra} \`json:"-"\``
    const lines = fields.map(({key, name, type, isRequired, node}) => {
      const said = this.model
        .shapeOf(node)
        .flat.map(_ => _.description)
        .find(_ => typeof _ === 'string')
      const comment = said ? said.trim().replace(/^/gm, '\t// ') + '\n' : ''
      const tag = /^[\w$%/:. -]+$/.test(key)
        ? ` \`json:"${key}${isRequired ? '' : ',omitempty'}"\``
        : ` // ${text(key)}`
      return `${comment.replace(/\r/g, '')}\t${name} ${type}${tag}`
    })
    const known = fields.map(_ => text(_.key)).join(', ')
    this.declarations.push(
      `${this.describe(shape, own)}type ${own} struct {\n${lines.join('\n')}\n\t// Extra has all other keys, so that writing the value again loses nothing\n\tExtra map[string]${extra} \`json:"-"\`\n}`,
      `func (x *${own}) UnmarshalJSON(data []byte) error {\n\treturn readObject(data, []string{${known}}, []any{${fields.map(_ => `&x.${_.name}`).join(', ')}}, ${isOpen ? '&x.Extra' : `new(map[string]${RAW})`})\n}`,
      `func (x ${own}) MarshalJSON() ([]byte, error) {\n\treturn writeObject([]member{${fields
        .map(_ => `{${text(_.key)}, x.${_.name}, ${_.isRequired ? 'false' : isUnset(`x.${_.name}`, _.type)}}`)
        .join(', ')}}, ${isOpen ? 'x.Extra' : `map[string]${RAW}{}`})\n}`,
    )
    return own
  }

  private losePatterns(shape: Shape): void {
    const schema = shape.flat.find(_ => _.patternProperties)!
    this.model.lose(
      schema,
      'patternProperties',
      'type',
      'keys with a pattern are in Extra or a map, without their type',
    )
  }

  private defineUnion(node: Node, name: string, members: Node[]): string {
    const names = new Names(RESERVED)
    let hasNull =
      members.length < (this.model.shapeOf(node).union?.length ?? 0) || this.model.shapeOf(node).kinds.has('null')
    const cases = members.map((member, i) => {
      const {type, isNullable} = this.use(member, `${name} ${this.describeMember(member, i)}`)
      hasNull ||= isNullable || this.allowsNull(member)
      const isNamed = /^[A-Z]\w*$/.test(type)
      return {field: names.take(isNamed ? type : this.describeMember(member, i)), type, check: this.checkAll(member)}
    })
    this.declarations.push(
      `${this.describe(this.model.shapeOf(node), name)}// ${name} is one of these: the field that isn't nil\ntype ${name} struct {\n${cases.map(_ => `\t${_.field} *${_.type}`).join('\n')}\n}`,
      `func (x *${name}) UnmarshalJSON(data []byte) error {\n\t*x = ${name}{}\n${hasNull ? '\tif string(data) == "null" {\n\t\treturn nil\n\t}\n' : ''}\tswitch {\n${cases
        .map(_ => `\tcase fits(data, ${_.check}):\n\t\treturn json.Unmarshal(data, &x.${_.field})`)
        .join('\n')}\n\t}\n\treturn fmt.Errorf("no type of ${name} fits")\n}`,
      `func (x ${name}) MarshalJSON() ([]byte, error) {\n\tswitch {\n${cases
        .map(_ => `\tcase x.${_.field} != nil:\n\t\treturn json.Marshal(x.${_.field})`)
        .join('\n')}\n\t}\n\treturn ${hasNull ? '[]byte("null"), nil' : `nil, fmt.Errorf("${name} is empty")`}\n}`,
    )
    return name
  }

  private allowsNull(node: Node): boolean {
    const {union, kinds} = this.model.shapeOf(node)
    return union ? union.some(_ => this.allowsNull(_)) : kinds.has('null')
  }

  private describeMember(node: Node, i: number): string {
    const shape = this.model.shapeOf(node)
    const kinds = [...shape.kinds]
    const name = this.model.nameOf(node)
    if (name) return name
    for (const [key, {node: property}] of shape.properties) {
      const values = this.model.shapeOf(property).values
      if (values?.length === 1 && typeof values[0] === 'string') return `${values[0] || key}`
    }
    return kinds.length === 1 && kinds[0] !== 'object' ? kinds[0] : `Option ${i + 1}`
  }

  // ---- checks

  private checkAll(node: Node): string {
    const checks = node.map(_ => this.check(_))
    return checks.length === 1 ? checks[0] : `all(${checks.join(', ')})`
  }

  /** The function that checks a value by one schema, as its keywords stand there */
  private check(schema: unknown): string {
    if (schema === false) return 'never'
    if (!isObject(schema)) return 'anything'
    const known = this.checks.get(schema)
    if (known) return known
    const name = `check${this.checks.size + 1}`
    this.checks.set(schema, name)
    const lines = this.lines(schema, name)
    if (Object.values(schema).length && this.contains(schema)) this.unsure.add(name)
    this.functions.push(`func ${name}(v any, at string, e *mistakes) {\n${lines.map(_ => `\t${_}\n`).join('')}}`)
    return name
  }

  /** Whether a check in it is unsure */
  private contains(schema: Schema): boolean {
    const target = this.model.hasRef(schema) ? [this.model.target(schema)] : []
    const parts = [...target, ...Object.values(schema)].flatMap(_ =>
      Array.isArray(_) ? _ : isObject(_) ? [_, ...Object.values(_)] : [],
    )
    return parts.some(_ => isObject(_) && this.unsure.has(this.checks.get(_) ?? ''))
  }

  private lines(schema: Schema, own: string): string[] {
    const {model} = this
    const lines: string[] = []
    const lose = (keyword: string, why: string) => {
      model.lose(schema, keyword, 'unchecked', why)
      this.unsure.add(own)
    }
    /** A rule that says that something must not fit, or may fit only once */
    const strict = (keyword: string, parts: unknown[], line: string) => {
      if (parts.some(_ => this.unsure.has(this.check(_)))) lose(keyword, 'a rule in it is not checked either')
      else lines.push(line)
    }
    if (model.hasRef(schema)) {
      lines.push(`${this.check(model.target(schema))}(v, at, e)`)
      if (model.isOldRef) return lines
    }
    const has = (_: string) => schema[_] !== undefined
    const list = (_: string): unknown[] => (Array.isArray(schema[_]) ? schema[_] : [])
    const map = (_: string) => Object.entries(isObject(schema[_]) ? schema[_] : {})
    const all = (_: unknown[]) => _.map(_ => this.check(_)).join(', ')
    const strings = (_: unknown[]) => `[]string{${_.map(text).join(', ')}}`

    if (has('type')) lines.push(`isType(v, at, e, ${[].concat(schema.type).map(text).join(', ')})`)
    if ('const' in schema) lines.push(`isOneOf(v, at, e, ${text(JSON.stringify([schema.const]))})`)
    if (list('enum').length) lines.push(`isOneOf(v, at, e, ${text(JSON.stringify(schema.enum))})`)
    list('allOf').forEach(_ => lines.push(`${this.check(_)}(v, at, e)`))
    if (list('anyOf').length) lines.push(`matches(v, at, e, 1, ${schema.anyOf.length}, ${all(schema.anyOf)})`)
    if (list('oneOf').length) {
      const isUnsure = schema.oneOf.some((_: unknown) => this.unsure.has(this.check(_)))
      if (isUnsure) lose('oneOf', 'a rule in it is not checked, so more than one may fit')
      lines.push(`matches(v, at, e, 1, ${isUnsure ? schema.oneOf.length : 1}, ${all(schema.oneOf)})`)
    }
    if (has('not')) strict('not', [schema.not], `matches(v, at, e, 0, 0, ${this.check(schema.not)})`)
    if (has('if')) {
      const parts = [schema.if, schema.then, schema.else]
      strict('if', [schema.if], `conditional(v, at, e, ${parts.map(_ => this.check(_)).join(', ')})`)
    }

    const numbers = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']
    for (const key of numbers) {
      if (typeof schema[key] !== 'number') continue
      const isExclusive = schema[`exclusive${key[0].toUpperCase()}${key.slice(1)}`] === true
      lines.push(
        `number(v, at, e, ${text(isExclusive ? `exclusive${key[0].toUpperCase()}${key.slice(1)}` : key)}, ${text(String(schema[key]))})`,
      )
    }
    if (has('minLength') || has('maxLength'))
      lines.push(`length(v, at, e, ${schema.minLength ?? 0}, ${schema.maxLength ?? -1})`)
    if (has('pattern')) {
      const pattern = this.pattern(schema.pattern, _ => lose('pattern', _))
      if (pattern) lines.push(`matchesPattern(v, at, e, ${pattern})`)
    }
    if (has('format')) lose('format', `the prototype doesn't check formats (${schema.format})`)

    const properties = map('properties')
    const patterns = map('patternProperties').map(([key, value]) => ({
      pattern: this.pattern(key, _ => lose('patternProperties', _)),
      check: this.check(value),
    }))
    const isBroken = patterns.some(_ => !_.pattern)
    if (properties.length || patterns.length || has('additionalProperties')) {
      const known = `map[string]check{${properties.map(([key, value]) => `${text(key)}: ${this.check(value)}`).join(', ')}}`
      const others = isBroken || !has('additionalProperties') ? 'nil' : this.check(schema.additionalProperties)
      const keys = patterns.filter(_ => _.pattern).map(_ => `{${_.pattern}, ${_.check}}`)
      lines.push(`properties(v, at, e, ${known}, []pattern{${keys.join(', ')}}, ${others})`)
    }
    if (list('required').length) lines.push(`required(v, at, e, ${strings(schema.required)})`)
    if (has('minProperties') || has('maxProperties')) {
      lines.push(`size(v, at, e, "object", ${schema.minProperties ?? 0}, ${schema.maxProperties ?? -1})`)
    }
    if (has('propertyNames')) lines.push(`propertyNames(v, at, e, ${this.check(schema.propertyNames)})`)
    for (const [key, value] of [...map('dependencies'), ...map('dependentRequired'), ...map('dependentSchemas')]) {
      const needs = Array.isArray(value) ? `needs(${strings(value)})` : this.check(value)
      lines.push(`dependent(v, at, e, ${text(key)}, ${needs})`)
    }

    const isTuple = Array.isArray(schema.prefixItems) || Array.isArray(schema.items)
    if (isTuple || has('items')) {
      const first = schema.prefixItems ?? (Array.isArray(schema.items) ? schema.items : [])
      const rest = Array.isArray(schema.items) ? schema.additionalItems : schema.items
      lines.push(`items(v, at, e, []check{${all(first)}}, ${this.check(rest)})`)
    }
    if (has('minItems') || has('maxItems'))
      lines.push(`size(v, at, e, "array", ${schema.minItems ?? 0}, ${schema.maxItems ?? -1})`)
    if (schema.uniqueItems === true) lines.push('unique(v, at, e)')
    if (has('contains')) {
      lines.push(
        `contains(v, at, e, ${this.check(schema.contains)}, ${schema.minContains ?? 1}, ${schema.maxContains ?? -1})`,
      )
    }
    for (const key of ['unevaluatedProperties', 'unevaluatedItems']) {
      if (has(key)) lose(key, "the prototype doesn't check it")
    }
    return lines
  }

  /** The name of a regular expression, or undefined if Go can't run it */
  private pattern(source: string, lose: (why: string) => void): string | undefined {
    if (/\(\?(?:[=!]|<[=!])|\\[1-9]|\\k</.test(source)) {
      lose(`Go's regexp has no lookahead or back-references: ${source}`)
      return
    }
    const go = source
      .replace(/\\u\{([\da-f]+)\}|\\u([\da-f]{4})/gi, (_, long, short) => `\\x{${long ?? short}}`)
      .replace(/\\([/\-_#@%&~"'`:;<>=!, ])/g, (_, c) =>
        c === '-' ? '\\-' : c === '_' || /[\w ]/.test(c) ? c : `\\${c}`,
      )
      .replace(/\(\?<(?![=!])/g, '(?P<')
      .replace(/\\c([A-Za-z])/g, (_, c) => `\\x{${(c.charCodeAt(0) % 32).toString(16)}}`)
    if (/\{(\d+,)?(\d{4,})\}/.test(go) || [...go.matchAll(/\{\d*,?(\d+)\}/g)].some(_ => Number(_[1]) > 1000)) {
      lose(`Go's regexp repeats at most 1,000 times: ${source}`)
      return
    }
    let name = this.patterns.get(go)
    if (!name) this.patterns.set(go, (name = `pattern${this.patterns.size + 1}`))
    return name
  }
}

function isUnset(field: string, type: string): string {
  return type === RAW ? `len(${field}) == 0` : type.startsWith('Nullable[') ? `!${field}.IsSet` : `${field} == nil`
}
