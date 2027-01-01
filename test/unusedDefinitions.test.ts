import {expect, test, describe} from 'bun:test'
import {mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import {compile, compileAll, compileToOneFile, DEFAULT_OPTIONS, JSONSchema, Options} from '../src'
import {reports} from '../src/unused'

const compiled = (schema: object, options: Partial<Options> = {}) =>
  compile(schema as JSONSchema, 'Root', {bannerComment: '', ...options})

describe('definitions that nothing refers to', () => {
  const used = {properties: {a: {$ref: '#/definitions/Used'}}}
  const good = {Used: {type: 'string'}, Unused: {enum: ['u']}}

  test('get a type, unless the option says no', async () => {
    const schema = {...used, definitions: good}
    expect(await compiled(schema)).toContain('export type Unused = "u"')
    expect(await compiled(schema)).toBe(await compiled(schema, {unreachableDefinitions: true}))
    expect(await compiled(schema, {unreachableDefinitions: false})).not.toContain('Unused')
    expect(await compiled({type: 'string', $defs: {Unused: {enum: ['u']}}})).toContain('export type Unused = "u"')
  })

  test('are left out one by one if they are malformed, unless the option asks for all', async () => {
    const schema = {...used, definitions: {...good, Bad: {type: 'object', properties: 'nothing'}}}
    const output = await compiled(schema)
    expect(output).toContain('export type Unused = "u"')
    expect(output).toContain('export type Used = string')
    expect(output).not.toContain('Bad')
    expect(await compiled(schema, {unreachableDefinitions: false})).not.toContain('Unused')
    await expect(compiled(schema, {unreachableDefinitions: true})).rejects.toThrow('properties must be an object')
    const written = {...used, definitions: {...good, Bad: {tsType: 3}}}
    expect(await compiled(written)).toBe(output)
    await expect(compiled(written, {unreachableDefinitions: true})).rejects.toThrow('tsType must be a string')
  })

  test('are left out if they have no end', async () => {
    const Endless = {anyOf: [{type: 'string'}, {$ref: '#/definitions/Endless'}]}
    const output = await compiled({...used, definitions: {...good, Endless}})
    expect(output).toContain('export type Unused = "u"')
    expect(output).not.toContain('Endless')
    // (through an object it has one)
    const Tree = {type: 'object', properties: {next: {$ref: '#/definitions/Tree'}}}
    expect(await compiled({...used, definitions: {...good, Tree}})).toContain('  next?: Tree;')
  })

  test('are left out with those that lead to them', async () => {
    const definitions = {
      ...good,
      // (before and after the one that they lead to)
      Before: {type: 'object', properties: {x: {type: 'array', items: {$ref: '#/definitions/Bad'}}}},
      Bad: {type: 'strng'},
      After: {type: 'object', properties: {x: {$ref: '#/definitions/Before'}}},
    }
    expect(await compiled({...used, definitions})).toBe(await compiled({...used, definitions: good}))
  })

  test.each([
    ['A', {A: {anyOf: [{type: 'string'}, {$ref: '#/definitions/A'}]}}],
    ['a list', {A: {items: [{}], additionalItems: {type: 'array', items: {$ref: '#/definitions/A'}}}}],
    ['extends', {A: {type: 'object', extends: {$ref: '#/definitions/A'}, properties: {x: {type: 'string'}}}}],
  ])('are left out if TypeScript would refuse them: %s', async (_, endless) => {
    const holder = {Holder: {type: 'object', properties: {x: {$ref: '#/definitions/A'}}}}
    const output = await compiled({...used, definitions: {...good, ...endless, ...holder}})
    expect(output).toBe(await compiled({...used, definitions: good}))
  })

  test('are left out if they take a name that the output has for something else', async () => {
    const object = {type: 'object', properties: {x: {type: 'string'}}}
    const date = {properties: {at: {type: 'string', format: 'date-time'}}}
    const options = {formatTypes: {'date-time': 'Date'}}
    expect(await compiled({...date, definitions: {Date: object}}, options)).toBe(await compiled(date, options))
    expect(await compiled({...date, definitions: {Date: object}})).toContain('export interface Date {')

    const own = {properties: {at: {tsType: 'Foo'}}}
    const withFoo = {...own, definitions: {Foo: object}}
    const imports = {bannerComment: "import type {Foo} from './foo'"}
    expect(await compiled(withFoo, imports)).toBe(await compiled(own, imports))
    // (without the import, it means the definition)
    expect(await compiled(withFoo)).toContain('export interface Foo {')
    // (a comment, a path or the name before an `as` is no name)
    const unusedFoo = {...used, definitions: {...good, Foo: object}}
    for (const bannerComment of ['// Foo', "import type {Bar} from './Foo'", "import {Foo as Bar} from './bar'"]) {
      expect(await compiled(unusedFoo, {bannerComment})).toContain('export interface Foo {')
    }
    expect(await compiled(unusedFoo, {bannerComment: undefined})).toContain('export interface Foo {')

    const person = {title: 'Person', type: 'object', definitions: {PersonSchema: object}}
    const exported = await compiled(person, {exportSchema: true})
    expect(exported).toContain('export const PersonSchema:')
    expect(exported).not.toContain('export interface PersonSchema')
  })

  test('leave a schema of another file its name, in one output', async () => {
    const object = {type: 'object', properties: {x: {type: 'string'}}}
    const files = {
      'common.json': {title: 'Common', ...object, definitions: {UserSchema: object}},
      'user.json': {title: 'User', ...object},
    }
    const cwd = mkdtempSync(join(tmpdir(), 'unused-'))
    Object.entries(files).forEach(([name, schema]) => writeFileSync(join(cwd, name), JSON.stringify(schema)))
    const names = Object.keys(files).map(_ => join(cwd, _))
    const output = await compileToOneFile(names, {exportSchema: true})
    rmSync(cwd, {recursive: true})
    expect(output).toContain('export const UserSchema:')
    expect(output).toContain('export interface CommonUserSchema {')

    const text = {type: 'string', enum: ['a']}
    const all = (schemas: object) => compileAll(schemas as never, {exportSchema: true})
    // (a name that it gets here is no better)
    const schemas = {User: {...object, definitions: {Schema: text}}, Order: {...object, definitions: {Schema: {}}}}
    expect(await all(schemas)).toContain('export const UserSchema:')
    // (what is in use somewhere keeps its name)
    const both = {
      A: {...object, definitions: {UserSchema: text}},
      B: {properties: {x: {$ref: '#/definitions/UserSchema'}}, definitions: {UserSchema: text}},
      User: object,
    }
    expect(await all(both)).toContain('export type UserSchema = "a"')
  })

  test('take no name from a `tsType` in another file, in one output', async () => {
    const Response = {type: 'object', properties: {x: {type: 'string'}}}
    const output = await compileAll({A: {properties: {r: {tsType: 'Response'}}}, B: {definitions: {Response}}} as never)
    expect(output).toContain('r?: Response;')
    expect(output).toContain('export interface BResponse {')
  })

  test('are kept if only TypeScript could think that they have no end', async () => {
    const list = {A: {type: 'array', items: [{type: 'string'}], additionalItems: {$ref: '#/definitions/A'}}}
    expect(await compiled({...used, definitions: {...good, ...list}})).toContain('export type A = ')
    // (`string | A | unknown` is `unknown`)
    const any = {A: {anyOf: [{type: 'string'}, {$ref: '#/definitions/A'}, {}]}}
    expect(await compiled({...used, definitions: {...good, ...any}})).toContain('export type A = unknown')
  })

  test('take no validator from a type in use', async () => {
    const used = {title: 'Name', type: 'string', minLength: 1}
    const schema = {properties: {a: used}, definitions: {Other: {title: 'Name', type: 'string', maxLength: 9}}}
    const output = await compiled(schema, {validators: true})
    expect(output).toContain('export const Name')
    expect(output).not.toContain('No validator for Name')
  })

  test('are reported if they are left out, with those that lead to them, and no others', async () => {
    const found: unknown[] = []
    const before = reports.listener
    reports.listener = (_, names, why) => found.push([names.sort(), why])
    const object = (x: object) => ({type: 'object', properties: {x}})
    const definitions = {
      ...good,
      Bad: {type: 'strng'},
      LeadsToBad: object({$ref: '#/definitions/Bad'}),
      // (a keyword that gives no type)
      Ignores: {type: 'array', contains: {$ref: '#/definitions/Bad'}},
      Endless: {anyOf: [{type: 'string'}, {$ref: '#/definitions/Endless'}]},
      LeadsToEndless: object({$ref: '#/definitions/Endless'}),
    }
    try {
      const output = await compiled({...used, definitions})
      expect(output).toContain('export type Ignores = unknown[]')
      expect(output).not.toMatch(/Bad|Endless/)
      expect(found).toEqual([
        [['Bad', 'LeadsToBad'], expect.stringContaining('strng')],
        [['Endless', 'LeadsToEndless'], expect.stringContaining('without an end')],
      ])
    } finally {
      reports.listener = before
    }
  })

  test('are reported if a type of theirs is one that the banner imports', async () => {
    const found: unknown[] = []
    const before = reports.listener
    reports.listener = (_, names) => found.push(names)
    const Foo = {type: 'object', properties: {x: {type: 'string'}}}
    const definitions = {...good, Foo, Wrapper: {properties: {foo: {$ref: '#/definitions/Foo'}}}}
    try {
      await compiled({...used, definitions}, {bannerComment: "import type {Foo} from './foo'"})
    } finally {
      reports.listener = before
    }
    expect(found).toEqual([['Wrapper']])
  })

  test('are left out if they need a type of another file, which has to be imported by hand', async () => {
    const files = {order: 1, canRead: /ext/, read: () => ({title: 'Ext', type: 'object'})}
    const schema = {properties: {}, definitions: {...good, Needs: {properties: {x: {$ref: 'ext.json'}}}}}
    const $refOptions = {resolve: {files}}
    expect(await compiled(schema, {$refOptions})).toContain('export interface Needs {')
    const output = await compiled(schema, {$refOptions, declareExternallyReferenced: false})
    expect(output).toContain('export type Unused = "u"')
    expect(output).not.toMatch(/Needs|Ext/)
  })

  test('are left out with the default options, also if somebody passes those', async () => {
    const schema = {...used, definitions: {...good, Bad: {type: 'strng'}}}
    expect(await compiled(schema, {...DEFAULT_OPTIONS, bannerComment: ''})).toBe(await compiled(schema))
  })

  test('can hold things that are no schemas', async () => {
    const definitions = {...good, nothing: null, text: 'a', list: [1], number: 1}
    const output = await compiled({...used, definitions})
    expect(output).toBe(await compiled({...used, definitions: good}))
    expect(output).toBe(await compiled({...used, definitions}, {unreachableDefinitions: true}))
  })

  test('with a mistake that only a validator would show have none', async () => {
    const definitions = {...good, Bad: {type: 'string', pattern: '('}}
    const output = await compiled({...used, definitions}, {validators: true})
    expect(output).toContain('No validator for Bad')
    expect(output).toContain('export const Unused')
    const strict = {validators: true, unreachableDefinitions: true}
    await expect(compiled({...used, definitions}, strict)).rejects.toThrow('regular expression')
    const usesBad = {properties: {a: {$ref: '#/definitions/Bad'}}, definitions}
    await expect(compiled(usesBad, {validators: true})).rejects.toThrow('regular expression')
  })

  test('take no name that several types in use wanted, and none got', async () => {
    const object = (key: string, rest: object = {}) => ({
      type: 'object',
      properties: {[key]: {type: 'string'}},
      ...rest,
    })
    const address = (key: string) => object(key, {title: 'Address'})
    const schema = {properties: {home: address('a'), work: address('b')}, definitions: {Other: address('c')}}
    const output = await compiled(schema)
    expect(output).toContain('export interface HomeAddress {')
    expect(output).toContain('export interface WorkAddress {')
    expect(output).not.toContain('export interface Address {')
    // (nor does an `enum`, which takes the name of a definition that is the same)
    const levels = {title: 'Address', type: 'string', enum: ['a', 'b']}
    const withEnum = await compiled({...schema, definitions: {Other: levels}}, {inferStringEnumKeysFromValues: true})
    expect(withEnum).toContain('export const enum Other {')
    // (that with the key does)
    const byKey = await compiled({...schema, definitions: {Address: object('c')}})
    expect(byKey).toContain('export interface Address {\n  c?: string;')
  })
})
