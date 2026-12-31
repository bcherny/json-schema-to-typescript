#!/usr/bin/env node
/**
 * Makes random schemas with values, and compares the validators that we generate with Ajv on each. Then puts each
 * definition into a file of its own, and compares the validators of those files with that of the whole. See README.md.
 *
 *   bun run build:server
 *   node test/fuzz/validators.js [--start 1] [--seeds 1500]
 */
const Ajv = require('ajv')
const Ajv2020 = require('ajv/dist/2020')
const minimist = require('minimist')
const {mkdtempSync, rmSync, writeFileSync} = require('fs')
const {tmpdir} = require('os')
const {join} = require('path')
const {loadModules, loadValidators} = require('../loadValidators')
const {makeRng} = require('./schemaGen')
const {compile, compileFiles, compileToOneFile} = require('../../dist/src')

const KEYS = ['a', 'b', 'c', 'x-1', 'constructor', 'toString', 'with "q" */ </script>', '日本', '0a']
const PATTERNS = ['^a', 'b$', '^[a-z]+$', '^x-', '\\d', '"', '^$', '.']
const VALUES = [null, true, false, 0, 1, 2, -1, 1.5, '', 'a', 'ab', '"\\\n\u2028', {}, {a: 1}, [], [1], [1, 'a'], {b: [1]}]
const OTHER_VALUES = [0.3, 100, 'abc', '😀', '😀😀', 'x-1']
const TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object']
const VALUES_PER_SCHEMA = 30
/** Random `$ref`s often lead back to themselves. fuzz.js looks for crashes of the compiler */
const UNUSABLE = /refers to itself|Failed to resolve \$ref|Maximum call stack/

const {start, seeds} = minimist(process.argv.slice(2), {default: {start: 1, seeds: 1500}})
const directory = mkdtempSync(join(tmpdir(), 'json2ts-fuzz-'))
process.on('exit', () => rmSync(directory, {recursive: true}))

async function main() {
  const counts = {schemas: 0, values: 0, valid: 0, wrong: 0, importing: 0}
  for (let seed = Number(start); seed < Number(start) + Number(seeds); seed++) {
    const cases = new Cases(seed)
    const schema = cases.root()
    let validator
    try {
      validator = Object.values(loadValidators(await compile(structuredClone(schema), 'Root', {validators: true})))[0]
    } catch (e) {
      if (UNUSABLE.test(e.message)) continue
      report(counts, seed, schema, `threw ${e.stack}`)
      continue
    }
    const values = Array.from({length: VALUES_PER_SCHEMA}, () => cases.valueFor(schema, schema))
    await compareFiles(counts, seed, schema, values, validator)
    const options = {strict: false, logger: false, ownProperties: true}
    let isValid
    try {
      isValid = new (cases.is2020 ? Ajv2020 : Ajv)(options).compile(schema)
    } catch {
      continue // (Ajv takes a few of the schemas for a mistake)
    }
    counts.schemas++
    for (const value of values) {
      let expected
      try {
        expected = isValid(value)
      } catch {
        break // (the code that Ajv makes for some schemas crashes)
      }
      const errors = validator.errors(value)
      counts.values++
      counts.valid += expected
      if (validator.is(value) !== expected || (errors.length === 0) !== expected) {
        const said = `is() ${validator.is(value)}, errors() ${JSON.stringify(errors)}, Ajv ${expected}`
        report(counts, seed, schema, `${said} for ${JSON.stringify(value)}`)
        break
      }
    }
  }
  console.log(JSON.stringify(counts))
  process.exitCode = counts.wrong || !counts.values ? 1 : 0
}

/** With `imports`, and with one output */
async function compareFiles(counts, seed, schema, values, whole) {
  const {title: _, definitions, $defs, ...root} = schema
  const {$schema} = schema
  const schemas = {root, ...(definitions ?? $defs)}
  const files = Object.entries(schemas).map(([name, _]) => {
    const text = JSON.stringify(typeof _ === 'object' ? {$schema, ..._} : _)
    const filename = join(directory, `${name}.json`)
    writeFileSync(filename, text.replace(/"#\/(?:definitions|\$defs)\/(\w)"/g, '"$1.json"'))
    return {filename, outputPath: join(directory, `${name}.ts`)}
  })
  try {
    const codes = await compileFiles(files, {validators: true})
    const modules = loadModules(Object.fromEntries(codes.map((code, i) => [`./${Object.keys(schemas)[i]}.js`, code])))
    const one = loadValidators(
      await compileToOneFile(
        files.map(_ => _.filename),
        {validators: true},
      ),
    )
    counts.importing += codes.filter(_ => _.includes('["~check"](')).length
    for (const [how, validator] of Object.entries({imports: modules['./root.js'].Root, 'one output': one.Root})) {
      for (const value of values) {
        const [errors, expected] = [validator, whole].map(_ => JSON.stringify([_.is(value), _.errors(value)]))
        if (errors !== expected) {
          report(counts, seed, schema, `${how}: ${errors}, not ${expected} for ${JSON.stringify(value)}`)
          break
        }
      }
    }
  } catch (e) {
    // (here also in a definition that nothing uses)
    if (!UNUSABLE.test(e.message)) report(counts, seed, schema, `threw ${e.stack} for several files`)
  }
}

function report(counts, seed, schema, what) {
  if (++counts.wrong <= 5) console.log(`seed ${seed}: ${what}\n  ${JSON.stringify(schema)}`)
}

class Cases {
  constructor(seed) {
    this.random = makeRng(seed)
    this.is2020 = seed % 2 === 0
    this.definitions = this.is2020 ? '$defs' : 'definitions'
  }

  chance(probability) {
    return this.random() < probability
  }

  below(n) {
    return Math.floor(this.random() * n)
  }

  pick(list) {
    return list[this.below(list.length)]
  }

  /** 1 to 3 of what `make` returns */
  some(make) {
    return Array.from({length: 1 + this.below(3)}, make)
  }

  root() {
    const schema = this.schema(3)
    return {
      ...(typeof schema === 'object' ? schema : {}),
      $schema: this.is2020 ? 'https://json-schema.org/draft/2020-12/schema' : 'http://json-schema.org/draft-07/schema#',
      title: 'Root',
      [this.definitions]: {A: this.schema(2), B: this.schema(2), C: this.schema(1)},
    }
  }

  // `contains`, `unevaluatedItems`, a required "" and a `multipleOf` with digits after the point are left out, since
  // Ajv is wrong about some of them. The official suite has tests for these: see ../conformance/validators.js
  schema(depth) {
    if (this.chance(0.04)) return this.chance(0.6)
    const schema = {}
    const add = (probability, key, make) => {
      if (this.chance(probability)) schema[key] = make()
    }
    const $ref = () => `#/${this.definitions}/${this.pick(['A', 'B', 'C'])}`
    if (this.chance(0.12) && !this.is2020) return {$ref: $ref()} // (draft 7 ignores what is beside it, and we don't)
    add(0.55, 'type', () => (this.chance(0.8) ? this.pick(TYPES) : [...new Set(this.some(() => this.pick(TYPES)))]))
    if (this.is2020) add(0.12, '$ref', $ref)
    add(0.08, 'enum', () => [...new Set(this.some(() => this.pick(VALUES)))])
    add(0.06, 'const', () => this.pick(VALUES))
    add(0.1, 'minLength', () => this.below(3))
    add(0.05, 'maxLength', () => 2 + this.below(3))
    add(0.06, 'pattern', () => this.pick(PATTERNS))
    add(0.08, this.pick(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']), () => this.pick([0, 1, -1, 1.5]))
    add(0.04, 'multipleOf', () => this.pick([1, 2, 0.5]))
    if (depth <= 0) return schema
    const inner = () => this.schema(depth - 1)
    const map = keys => () => Object.fromEntries(this.some(() => [this.pick(keys), inner()]))
    add(0.45, 'properties', map(KEYS))
    add(0.25, 'required', () => [...new Set([this.pick(Object.keys(schema.properties ?? {a: 1})), this.pick(KEYS)])])
    add(0.1, 'patternProperties', map(PATTERNS))
    add(0.2, 'additionalProperties', () => (this.chance(0.5) ? false : inner()))
    add(0.05, 'propertyNames', inner)
    add(0.05, 'minProperties', () => this.below(3))
    add(0.05, 'maxProperties', () => 2 + this.below(2))
    if (this.is2020) {
      add(0.05, 'dependentSchemas', map(KEYS))
      add(0.04, 'dependentRequired', () => ({[this.pick(KEYS)]: [this.pick(KEYS)]}))
      add(0.1, 'prefixItems', () => this.some(inner))
      add(0.2, 'items', inner)
    } else {
      add(0.08, 'dependencies', () => (this.chance(0.5) ? map(KEYS)() : {[this.pick(KEYS)]: [this.pick(KEYS)]}))
      add(0.2, 'items', () => (this.chance(0.7) ? inner() : this.some(inner)))
      if (Array.isArray(schema.items)) add(0.5, 'additionalItems', inner)
    }
    add(0.05, 'minItems', () => this.below(3))
    add(0.05, 'maxItems', () => 2 + this.below(2))
    add(0.05, 'uniqueItems', () => true)
    add(0.1, 'allOf', () => this.some(inner))
    add(0.12, 'anyOf', () => this.some(inner))
    add(0.1, 'oneOf', () => this.some(inner))
    add(0.08, this.pick(['anyOf', 'oneOf']), () => {
      const tag = this.pick(KEYS)
      return ['a', 1, null].map(_ => ({
        type: 'object',
        properties: {b: inner(), [tag]: {const: _}},
        required: [tag],
      }))
    })
    add(0.05, 'not', inner)
    add(0.06, 'if', inner)
    add(0.06, 'then', inner)
    add(0.06, 'else', inner)
    // (beside these, Ajv is wrong about some, too)
    const applicators = ['$ref', 'dependentSchemas', 'allOf', 'anyOf', 'oneOf', 'not', 'if']
    if (this.is2020 && !applicators.some(_ => _ in schema)) {
      add(0.2, 'unevaluatedProperties', () => (this.chance(0.7) ? false : inner()))
    }
    return schema
  }

  /** Any value */
  value(depth) {
    if (depth <= 0 || this.chance(0.35)) return structuredClone(this.pick(this.chance(0.8) ? VALUES : OTHER_VALUES))
    return this.chance(0.3)
      ? Array.from({length: this.below(4)}, () => this.value(depth - 1))
      : Object.fromEntries(Array.from({length: this.below(4)}, () => [this.pick(KEYS), this.value(depth - 1)]))
  }

  /** A value that the schema may well allow */
  valueFor(schema, root, depth = 5) {
    if (typeof schema !== 'object' || depth <= 0 || this.chance(0.08)) return this.value(Math.min(depth, 3))
    const inner = _ => this.valueFor(_, root, depth - 1)
    if (schema.$ref) return inner(root[this.definitions][schema.$ref.split('/')[2]])
    if ('const' in schema) return structuredClone(schema.const)
    if (schema.enum) return structuredClone(this.pick(schema.enum))
    const members = [schema.oneOf, schema.anyOf, schema.allOf].find(_ => _ && this.chance(0.9))
    const base = members && inner(this.pick(members))
    const isObject = typeof base === 'object' && base !== null && !Array.isArray(base)
    if (members && !isObject) return base
    const implied = schema.properties || schema.required ? 'object' : schema.items ? 'array' : this.pick(TYPES)
    const type = isObject ? 'object' : this.pick([schema.type ?? implied].flat())
    if (type === 'object') {
      const object = base ?? {}
      const own = (map, key) => (map && Object.hasOwn(map, key) ? map[key] : true)
      const required = schema.required ?? []
      for (const key of new Set([...Object.keys(schema.properties ?? {}), ...required])) {
        if (!Object.hasOwn(object, key) && (required.includes(key) || this.chance(0.5))) {
          object[key] = inner(own(schema.properties, key))
        }
      }
      return object
    }
    if (type === 'array') {
      const first = schema.prefixItems ?? (Array.isArray(schema.items) ? schema.items : [])
      const rest = Array.isArray(schema.items) ? schema.additionalItems : schema.items
      return Array.from({length: this.below(4)}, (_, i) => inner(first[i] ?? rest ?? true))
    }
    const isType = _ => (type === 'null' ? _ === null : typeof _ === (type === 'integer' ? 'number' : type))
    return this.pick([...VALUES, ...OTHER_VALUES].filter(isType))
  }
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})
