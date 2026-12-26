import {describe, expect, test} from 'bun:test'
import {JSONSchema4, JSONSchema6, JSONSchema7} from 'json-schema'
import {compile} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

// Regression test for https://github.com/bcherny/json-schema-to-typescript/issues/359:
// compile()'s `schema` parameter must accept JSONSchema4, JSONSchema6, and JSONSchema7.
// Draft-06+ types exclusiveMinimum/exclusiveMaximum as numbers, which isn't assignable
// to draft-04's boolean type -- if compile()'s signature regresses to JSONSchema4 only,
// this file fails `npm run typecheck` even before any assertion below runs.
suite('compile() accepts schemas from any supported JSON Schema draft', () => {
  test('JSONSchema4', async () => {
    const schema: JSONSchema4 = {type: 'number', exclusiveMaximum: true, maximum: 10}
    expect(await compile(schema, 'Test')).toContain('export type Test = number')
  })

  test('JSONSchema6', async () => {
    const schema: JSONSchema6 = {type: 'number', exclusiveMaximum: 10}
    expect(await compile(schema, 'Test')).toContain('export type Test = number')
  })

  test('JSONSchema7', async () => {
    const schema: JSONSchema7 = {type: 'number', exclusiveMaximum: 10}
    expect(await compile(schema, 'Test')).toContain('export type Test = number')
  })
})

// Draft 6 replaced `id` with `$id`: https://json-schema.org/draft-06/json-schema-release-notes.
// In later drafts an `id` is an unknown keyword: https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.1
suite('a schema can have both `id` and `$id`', () => {
  const compileProperty = (a: object, rest = {}) =>
    compile({type: 'object', properties: {a}, ...rest} as any, 'Test', {format: false})

  test('and is named after `$id`', async () => {
    const both = {id: 'Old', $id: 'New', type: 'object'}
    expect(await compile(both as any, 'Test')).toContain('export interface New ')
    expect(await compileProperty(both)).toContain('a?: New;')
    expect(await compileProperty({$ref: '#/definitions/a'}, {definitions: {a: both}})).toContain('a?: New;')
    expect(await compileProperty({id: 'Old', $id: 'New', enum: ['a', 'b']})).toContain('export type New = "a" | "b"')
  })

  test('without a type, it still allows anything', async () => {
    expect(await compileProperty({id: 'Old', $id: 'New'})).toMatch(/a\?: (New|unknown);/)
  })

  test.each([
    ['const', {const: {x: {id: '1', $id: '2'}}}],
    ['const, at its top level', {const: {id: '1', $id: '2'}}],
    ['const, under the name of a keyword', {const: {default: {id: '1', $id: '2'}}}],
    ['enum', {enum: [{id: '1', $id: '2'}]}],
    ['enum, elsewhere', {enum: {$ref: '#/values'}}],
  ])('but in a value they are two keys: %s', async (_, schema) => {
    const output = await compileProperty(schema, {values: [{id: '1', $id: '2'}]})
    expect(output).toMatch(/\bid: "1"/)
    expect(output).toMatch(/\$id: "2"/)
  })

  test('and in a map of properties, two properties', async () => {
    const components = {props: {id: {type: 'string'}, $id: true}}
    const output = await compileProperty({type: 'object', properties: {$ref: '#/components/props'}}, {components})
    expect(output).toMatch(/\bid\?: string/)
    expect(output).toMatch(/\$id\?: unknown/)
  })
})
