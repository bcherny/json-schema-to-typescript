import {describe, expect, test} from 'bun:test'
import {execFileSync} from 'child_process'
import {inspect} from 'util'
import {runInNewContext} from 'vm'
import {
  cloneDeepPlain,
  isPlainObject,
  isSchemaLike,
  justName,
  parseFileAsJSONSchema,
  stripExtension,
  stripSchemaExtension,
  toSafeString,
} from '../src/utils'
import {compile} from '../src'
import {pathTransform} from '../src/outputPath'
import {hasOnly} from './e2eCases'
import {JSONSchema} from '../src/types/JSONSchema'

const suite = hasOnly() ? describe.skip : describe

suite('utils', () => {
  test('VERBOSE logs carry their labels, colored only where colors belong', () => {
    // The built package under node: what VERBOSE and the color variables do is decided per process
    const script = `require('./dist/src/index.js').compile({type: 'string'}, 'A')`
    const {FORCE_COLOR, NO_COLOR, ...env} = process.env
    const run = (extra: NodeJS.ProcessEnv, setup = '') =>
      execFileSync('node', ['-e', setup + script], {encoding: 'utf-8', env: {...env, VERBOSE: '1', ...extra}})

    const piped = run({})
    expect(piped).toMatch(/^debug parser /m)
    expect(piped).not.toContain('\x1b[')
    // a stand-in for stdout that `util.styleText` refuses
    const standIn = `
      const write = process.stdout.write.bind(process.stdout)
      Object.defineProperty(process, 'stdout', {value: {write, once() {}, removeListener() {}, listenerCount: () => 0}})
    `
    expect(run({}, standIn)).toMatch(/^debug parser /m)
    expect(run({FORCE_COLOR: '1'})).toContain('\x1b[97m\x1b[44mparser\x1b[')
  })
  test('pathTransform', () => {
    expect(pathTransform('types', 'schemas', 'schemas/foo/a.json')).toBe('types/foo')
    expect(pathTransform('./schemas/types', './schemas', 'schemas/foo/bar/a.json')).toBe('schemas/types/foo/bar')
    expect(pathTransform('types', './src/../types/../schemas', 'schemas/foo/a.json')).toBe('types/foo')
  })
  test('toSafeString', () => {
    expect(['a', 'abc', 'ABcd', '$Abc_123', 'Abc-de-f', 'foo_bar', '_foo', 'v1beta'].map(toSafeString)).toEqual(
      ['A', 'Abc', 'ABcd', '$Abc_123', 'AbcDeF', 'FooBar', '_Foo', 'V1Beta'], // prettier-ignore
    )
    expect(toSafeString('მისამართი')).toBe('მისამართი') // its capitals are none in ES5
    // letters of every script are letters: https://tc39.es/ecma262/#prod-IdentifierName
    expect(['呵呵', 'имя пользователя', 'foo_бар', 'हिन्दी', '𠮷野家', 'おはよう!'].map(toSafeString)).toEqual(
      ['呵呵', 'ИмяПользователя', 'FooБар', 'हिन्दी', '野家', 'おはよう'], // prettier-ignore
    )
    // accents go, however they are encoded
    expect(['café', 'cafe\u0301', 'Größe', 'naïve'].map(toSafeString)).toEqual(['Cafe', 'Cafe', 'Grosse', 'Naive'])
    expect(['й'.normalize('NFD'), 'й'].map(toSafeString)).toEqual(['Й', 'Й'])
    // nothing that can start an identifier
    expect(['', '123', '1st', '👍', '\u0301', '---'].map(toSafeString)).toEqual(['', '', 'St', '', '', ''])
  })
  test('justName', () => {
    expect(
      ['a/b/user.json', 'user.v1.json', 'user.shape', 'https://a.b/user.json?v=1.2', 'a.json#/definitions/v1.Foo'].map(
        justName,
      ),
    ).toEqual(['user', 'user.v1', 'user', 'user', 'v1.Foo'])
  })
  test('stripExtension', () => {
    // the last one, also where the same text comes earlier (#898)
    expect(['a.json', 'a.json.json', 'dir.ts/a.ts', 'a'].map(stripExtension)).toEqual(['a', 'a.json', 'dir.ts/a', 'a'])
  })
  test('stripSchemaExtension', () => {
    expect(['user.json', 'user.v1', 'user.ts.json', 'com.acme.User'].map(stripSchemaExtension)).toEqual(
      ['user', 'user.v1', 'user.ts', 'com.acme.User'], // prettier-ignore
    )
  })
  test('isSchemaLike', () => {
    const schema: JSONSchema = {
      title: 'Example Schema',
      type: 'object',
      properties: {
        firstName: {
          type: 'string',
        },
        lastName: {
          id: 'lastName',
          type: 'string',
        },
        enum: {
          type: 'number',
        },
      },
      required: ['firstName', 'lastName'],
    }
    expect(isSchemaLike(schema, null)).toBe(true)
    expect(isSchemaLike([], schema)).toBe(false)
    expect(isSchemaLike(schema.properties, schema)).toBe(false)
    expect(isSchemaLike(schema.required, schema)).toBe(false)
    expect(isSchemaLike(schema.title, schema)).toBe(false)
    expect(isSchemaLike(schema.properties!.firstName, schema)).toBe(true)
    expect(isSchemaLike(schema.properties!.lastName, schema)).toBe(true)
    expect(isSchemaLike(schema.properties!.enum, schema)).toBe(true)
  })
  test('parseFileAsJSONSchema does not apply YAML 1.1 scalar resolution', () => {
    // Under the YAML 1.1 scalar rules, `y`/`n`/`yes`/`no`/`on`/`off` resolve to
    // booleans, `0777` is octal and `12:30` is sexagesimal. js-yaml@4 did not do
    // this, and doing it silently rewrites property names and enum values.
    const schema = parseFileAsJSONSchema(
      'schema.yaml',
      [
        'type: object',
        'properties:',
        '  x: {type: number}',
        '  y: {type: number}',
        '  n: {type: string}',
        'required: [x, y, n]',
        'enum: [yes, no, on, off]',
        'mode: 0777',
        'time: 12:30',
      ].join('\n'),
    )
    expect(Object.keys(schema.properties!)).toEqual(['x', 'y', 'n'])
    expect(schema.required).toEqual(['x', 'y', 'n'])
    expect(schema.enum).toEqual(['yes', 'no', 'on', 'off'])
    expect((schema as any).mode).toBe(777)
    expect((schema as any).time).toBe('12:30')
  })
  test('parseFileAsJSONSchema supports merge keys and timestamps', () => {
    // Both come from js-yaml@4's default schema, and are not in js-yaml@5's.
    const schema = parseFileAsJSONSchema(
      'schema.yaml',
      ['base: &base {type: string}', 'properties:', '  name:', '    <<: *base', '    default: 2001-12-14'].join('\n'),
    )
    expect(schema.properties!.name.type).toBe('string')
    expect(schema.properties!.name.default).toBeInstanceOf(Date)
  })
  test('cloneDeepPlain', () => {
    const shared = {type: 'string', check: () => true, when: new Date(0)}
    const input: any = {
      type: 'object',
      properties: {a: shared, b: shared, list: {enum: [1, [2, {c: 3}]]}},
      definitions: {S: shared},
    }
    input.properties.self = input
    Object.defineProperty(input.properties, '__proto__', {value: {type: 'number'}, enumerable: true})
    const copy = cloneDeepPlain(input)

    // Same data, no array or plain object shared with the input...
    expect(copy).toEqual(input)
    expect(copy).not.toBe(input)
    expect(copy.properties.list.enum[1][1]).not.toBe(input.properties.list.enum[1][1])
    // ...and any other value carried over by reference
    expect(copy.properties.a.when).toBe(shared.when)
    expect(copy.properties.a.check).toBe(shared.check)
    // A node reachable several ways is copied once; a cycle stays a cycle
    expect(copy.properties.a).not.toBe(shared)
    expect(copy.properties.b).toBe(copy.properties.a)
    expect(copy.definitions.S).toBe(copy.properties.a)
    expect(copy.properties.self).toBe(copy)
    // An own `__proto__` key stays an own key, in place
    expect(Object.keys(copy.properties)).toEqual(['a', 'b', 'list', 'self', '__proto__'])
    expect(Object.getPrototypeOf(copy.properties)).toBe(Object.prototype)
    // Leaves that are not objects come back as they are
    expect(cloneDeepPlain('x')).toBe('x')
    expect(cloneDeepPlain(null)).toBe(null)
  })
  test('cloneDeepPlain copies class instances', () => {
    const symbol = Symbol()
    class Schema {
      [symbol] = 1
      constructor(public properties: object) {}
      get type() {
        return 'object'
      }
    }
    const input = {schema: new Schema({a: {default: 1}})}
    // (an own key that shadows an accessor of the class)
    Object.defineProperty(input.schema, 'type', {value: 'string', enumerable: true})
    const {schema} = cloneDeepPlain(input) as any
    expect(schema).not.toBe(input.schema)
    expect(schema).toBeInstanceOf(Schema)
    expect(schema.type).toBe('string')
    expect(schema[symbol]).toBe(1)
    expect(schema.properties).toEqual(input.schema.properties)
    expect(schema.properties.a).not.toBe((input.schema.properties as any).a)
  })
  test('compiling leaves the objects in a schema untouched', async () => {
    class Named {
      required = false
      properties = {a: {type: 'string'}}
      get [Symbol.toStringTag]() {
        return 'Named'
      }
    }
    class Money {
      amount = {type: 1}
      toJSON() {
        return '1 EUR'
      }
    }
    for (const value of [
      new Date(0),
      runInNewContext('new Date(0)'),
      new Set([1]),
      Object.assign(new Map([[1, () => 1]]), {config: {type: 'object'}}),
      /a/,
      Buffer.from('a'),
      new String('a'),
      new URL('http://q'),
      new Named(),
      new Money(),
    ]) {
      const schema: any = {
        type: 'object',
        'x-custom': {value, nested: {items: value, properties: {value}}},
        'x-value': value,
        properties: {
          a: {type: 'string', default: value},
          b: value,
          d: {type: 'object', required: ['a'], allOf: [value]},
          c: {type: 'string', anyOf: [{minLength: 1, 'x-value': value}, {maxLength: 2}]},
        },
      }
      const before = inspect(value, {showHidden: true, depth: 9})
      const output = await compile(schema, 'A')
      expect(await compile(schema, 'A')).toBe(output)
      expect(inspect(value, {showHidden: true, depth: 9})).toBe(before)
    }
    expect(await compile({enum: [new URL('http://q')]} as any, 'A')).toContain('export type A = "http://q/"')
    expect(await compile({const: new Money()} as any, 'A')).toContain('export type A = "1 EUR"')
    expect(await compile({const: Object.assign(new Date(0), {meta: {a: 1}})} as any, 'A')).toContain('A = "1970')
    await expect(compile(new Map() as any, 'A')).rejects.toThrow('"A" is not a JSON Schema')
  })
  test('toSafeString leaves a safe string alone', () => {
    // No capital of their own, an invisible mark, marks after no letter
    const strings = ['ẖet', 'ǰ', 'ΐ', 'a ẖ', 'Settings ⚙️', 'User ❤️ list', '1️⃣ a', 'a_\u05b0b', 'ﬁ', 'ŉ']
    expect(strings.map(toSafeString).slice(0, 6)).toEqual(['Het', 'J', 'Ϊ', 'AH', 'Settings', 'UserList'])
    for (let code = 0; code < 0x20000; code += 7) {
      strings.push(`a${String.fromCodePoint(code)}b ${String.fromCodePoint(code + 1)}`)
    }
    for (const string of strings) {
      const safe = toSafeString(string)
      expect(toSafeString(safe)).toBe(safe)
    }
  })

  test('toSafeString is linear in the length of the name', () => {
    const start = performance.now()
    for (const character of ['-', '$', '1', '_', 'é']) {
      toSafeString(character.repeat(300_000))
    }
    expect(performance.now() - start).toBeLessThan(2_000)
  })
  test('isPlainObject', () => {
    class A {}
    for (const value of [{}, {constructor: 1}, Object.create(null), runInNewContext('({a: 1})')]) {
      expect(isPlainObject(value)).toBe(true)
    }
    for (const value of [null, undefined, 1, 'a', [], runInNewContext('[]'), () => 1, new A(), new Date(), new Map()]) {
      expect(isPlainObject(value)).toBe(false)
    }
  })
  test('toSafeString writes accented Latin letters as basic ones', () => {
    expect(toSafeString('crème brûlée')).toBe('CremeBrulee')
    expect(toSafeString('a -- b')).toBe('AB')
    expect(toSafeString('cre\u0300me')).toBe('Creme') // a letter and a combining accent
    expect(toSafeString('ÆØÅ Straße łódź Đorđe œuvre')).toBe('AeOAStrasseLodzDordeOeuvre')
  })
  test('cloneDeepPlain is linear in the size of the schema', () => {
    // A quadratic clone (such as lodash's cloneDeep under bun) takes ~7 s for this; this takes ~30 ms
    const definitions: Record<string, object> = {}
    for (let i = 0; i < 20_000; i++) {
      definitions[`D${i}`] = {type: 'object', properties: {v: {type: 'string'}}, additionalProperties: false}
    }
    const start = performance.now()
    cloneDeepPlain({definitions})
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})
