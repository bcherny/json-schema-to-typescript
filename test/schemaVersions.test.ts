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

// Draft 6 renamed `id` to `$id`. In a schema with both, only its own draft's spelling is a keyword
suite('a schema with both `id` and `$id`', () => {
  const nameIn = async ($schema?: string) => {
    const schema = {
      ...($schema && {$schema}),
      type: 'object',
      properties: {a: {id: 'Old', $id: 'New', type: 'object'}},
    }
    return (await compile(schema as any, 'Test')).match(/a\?: (\w+)/)![1]
  }

  test.each([
    // https://json-schema.org/draft-04/json-schema-core#rfc.section.7.2
    ['http://json-schema.org/draft-03/schema#', 'Old'],
    ['http://json-schema.org/draft-04/schema#', 'Old'],
    // https://json-schema.org/draft-07/json-schema-core#rfc.section.8.2
    ['http://json-schema.org/draft-05/schema#', 'Old'],
    ['http://json-schema.org/draft-06/schema#', 'New'],
    ['http://json-schema.org/draft-07/schema#', 'New'],
    // https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.1
    ['https://json-schema.org/draft/2019-09/schema', 'New'],
    ['https://json-schema.org/draft/2020-12/schema', 'New'],
    [undefined, 'New'],
  ])('$schema %s: named %s', async ($schema, name) => {
    expect(await nameIn($schema)).toBe(name)
  })

  test('by the `$schema` of the root', async () => {
    const both = {id: 'Old', $id: 'New', type: 'object'}
    expect(await compile({$schema: 'http://json-schema.org/draft-04/schema#', ...both} as any, 'Test')).toContain(
      'export interface Old ',
    )
    expect(await compile(both as any, 'Test')).toContain('export interface New ')
  })

  test('by the closest `$schema`', async () => {
    const both = {id: 'Old', $id: 'New', type: 'object'}
    const schema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {a: both, b: {$ref: '#/definitions/embedded/properties/b'}},
      definitions: {
        embedded: {$schema: 'http://json-schema.org/draft-04/schema#', type: 'object', properties: {b: {...both}}},
      },
    }
    const output = await compile(schema as any, 'Test')
    expect(output).toContain('a?: New;')
    expect(output).toContain('b?: Old;')
  })

  test('when the root is a `$ref` to a named anchor', async () => {
    const schema = {
      $schema: 'http://json-schema.org/draft-04/schema#',
      $ref: '#foo',
      definitions: {
        foo: {$id: '#foo', type: 'object', properties: {a: {id: 'Old', $id: 'New', type: 'object'}}},
      },
    }
    expect(await compile(schema as any, 'Test')).toContain('a?: Old;')
  })

  test.each([
    ['$id', 'id'],
    ['id', '$id'],
  ])('an %s beside a `$ref` wins over the `%s` of its target', async (beside, inTarget) => {
    const target = {[inTarget]: 'Target', type: 'object'}
    const inProperty = {
      type: 'object',
      properties: {a: {$ref: '#/definitions/a', [beside]: 'Mine'}, b: {$ref: '#/definitions/a'}},
      definitions: {a: target},
    }
    const output = await compile(inProperty as any, 'Test')
    expect(output).toContain('a?: Mine;')
    expect(output).toContain('b?: Target;')
    const atRoot = {[beside]: 'Mine', $ref: '#/definitions/a', definitions: {a: target}}
    expect(await compile(atRoot as any, 'Test')).toContain('export interface Mine ')
  })

  test('a value with both keeps both', async () => {
    const schema = {type: 'object', properties: {a: {const: {x: {id: '1', $id: '2'}}}}}
    const output = await compile(schema as any, 'Test')
    expect(output).toContain('id: "1"')
    expect(output).toContain('$id: "2"')
  })

  test('two properties with those names stay two properties', async () => {
    const schema = {
      type: 'object',
      properties: {a: {$ref: '#/components/A'}},
      components: {A: {type: 'object', properties: {id: {type: 'string'}, $id: {type: 'number'}}}},
    }
    const output = await compile(schema as any, 'Test')
    expect(output).toContain('id?: string')
    expect(output).toContain('$id?: number')
  })
})
