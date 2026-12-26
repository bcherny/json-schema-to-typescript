import {describe, expect, test} from 'bun:test'
import {compile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

const BREAKOUT = '*/ */ export const escaped = 1; /*'

// Text from the schema that ends its comment early is read as code
suite('text from the schema stays inside the comment it is printed in', () => {
  test.each<[string, object]>([
    ['description', {type: 'object', description: BREAKOUT}],
    ['description of a property', {type: 'object', properties: {a: {type: 'string', description: BREAKOUT}}}],
    ['description that is a list, of an array item', {type: 'array', items: {type: 'string', description: [BREAKOUT]}}],
    ['minItems', {type: 'array', items: {type: 'string'}, minItems: BREAKOUT}],
    ['maxItems', {type: 'array', items: {type: 'string'}, maxItems: BREAKOUT}],
    ['patternProperties key', {type: 'object', patternProperties: {[BREAKOUT]: {type: 'string'}}}],
  ])('%s', async (_, schema) => {
    const output = await compile({...schema, title: 'Test'} as JSONSchema, 'Test', {bannerComment: ''})
    expect(output).toContain('export const escaped')
    expect(new Bun.Transpiler({loader: 'ts'}).scan(output).exports).not.toContain('escaped')
    expect(output.replace(/\/\*[^]*?\*\//g, '')).not.toContain('escaped')
  })

  test('a pattern with several `*/` compiles', async () => {
    const schema = {
      title: 'Test',
      type: 'object',
      additionalProperties: false,
      patternProperties: {'^a*/b*/c$': {type: 'string'}},
    }
    expect(await compile(schema as JSONSchema, 'Test')).toContain('via the `patternProperty` "^a*\\/b*\\/c$".')
  })
})
