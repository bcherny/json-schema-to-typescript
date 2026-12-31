import {expect, test, describe} from 'bun:test'
import {compile, JSONSchema, Options} from '../src'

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
