import {describe, expect, test} from 'bun:test'
import {compile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

/** The members of the root interface: what each property's `$ref` became, by name or as the literal it is */
async function members(schema: JSONSchema): Promise<string[]> {
  const input = {title: 'Root', type: 'object', additionalProperties: false, ...schema} as JSONSchema
  const output = await compile(input, 'Root', {bannerComment: '', cwd: 'test/resources/References/'})
  const literals = new Map([...output.matchAll(/^export type (\S+) = (\d+);$/gm)].map(_ => [_[1], _[2]]))
  return /interface Root \{\n([^]*?)\n\}/
    .exec(output)![1]
    .split('\n')
    .map(_ => _.trim().replace(/(?<=: )[^;]+/, type => literals.get(type) ?? type))
}

const closed = (name: string): JSONSchema => ({
  title: name,
  type: 'object',
  properties: {[name.toLowerCase()]: {type: 'string'}},
  additionalProperties: false,
})

// What the specification says is in specReferences.test.ts; this is what it takes to get there
suite('references to another file', () => {
  test('a $dynamicRef in a file leads to the anchor of the schema that refers to the file', async () => {
    const schema = {
      properties: {list: {$ref: 'list.json'}},
      $defs: {item: {$dynamicAnchor: 'item', title: 'Mine', type: 'string'}},
    }
    const output = await compile(schema as JSONSchema, 'Root', {cwd: 'test/resources/References/'})
    expect(output).toContain('type Mine = string;')
    expect(output).toContain('type List = Mine[];')
  })

  test('an anchor beside the $ref of a file', async () => {
    const properties = {beside: {$ref: 'besideRootRef.json#inner'}, whole: {$ref: 'besideRootRef.json'}}
    expect(await members({properties})).toEqual(['beside?: Inner;', 'whole?: Address;'])
  })

  test('anchors in a file that go through a $ref with siblings', async () => {
    const properties = {definition: {$ref: 'composed.json#inner'}, property: {$ref: 'composed.json#property'}}
    expect(await members({properties})).toEqual(['definition?: Inner;', 'property?: boolean;'])
  })

  test('an anchor in a file that stands in for the definitions', async () => {
    const schema = {properties: {a: {$ref: '#here'}}, definitions: {$ref: 'definitions.json'}}
    expect(await members(schema as unknown as JSONSchema)).toEqual(['a?: Here;'])
  })

  test('anchors in a file that is a list of schemas', async () => {
    const schema = {allOf: {$ref: 'schemas.json'}} as unknown as JSONSchema
    const output = await compile(schema, 'Root', {cwd: 'test/resources/References/'})
    expect(output).toContain('  a?: Zed;\n')
  })

  test('a $ref named like the $id beside it is to the file', async () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: {home: {$id: 'address.json', $ref: 'address.json'}},
    }
    expect(await members(schema)).toEqual(['home?: Address;'])
  })
})

suite('references within a document', () => {
  test('to keys that a URL would have changed', async () => {
    const keys = ['^\\d+$', '^a%20b$', '^\ttab$', '^é "x"$', '^100%$']
    for (const file of [{}, {file: {$ref: 'address.json'}}]) {
      const output = await members({
        properties: {...Object.fromEntries(keys.map((_, i) => [`k${i}`, {$ref: `#a${i}`}])), ...file} as JSONSchema,
        definitions: Object.fromEntries(keys.map((_, i) => [_, {$anchor: `a${i}`, const: i}])),
      })
      expect(output.slice(0, keys.length)).toEqual(keys.map((_, i) => `k${i}?: ${i};`))
    }
  })

  test('to such a key by a pointer', async () => {
    const schema = {properties: {a: {$ref: '#/definitions/%5Cd%2520'}}, definitions: {'\\d%20': {const: 1}}}
    expect(await members(schema as JSONSchema)).toEqual(['a?: 1;'])
  })

  test('to an anchor beside a $ref, where both have a definition of that name', async () => {
    const schema = {
      properties: {mine: {$ref: '#mine'}, narrow: {$ref: '#/$defs/Narrow'}},
      $defs: {
        Narrow: {
          $ref: '#/$defs/Wide',
          additionalProperties: false,
          $defs: {item: {$anchor: 'mine', ...closed('Mine')}},
        },
        Wide: {type: 'object', properties: {w: {type: 'string'}}, $defs: {item: closed('Other')}},
      },
    }
    const output = await compile(schema as JSONSchema, 'Root', {bannerComment: ''})
    expect(output).toContain('export interface Mine {\n  mine?: string;\n}')
    expect(output).toContain('export interface Wide {\n  w?: string;\n}') // (closed)
  })

  test('$dynamicRef beside a $ref to a list of schemas', async () => {
    const schema = {
      properties: {
        both: {allOf: {$ref: '#/$defs/list/allOf'}, $dynamicRef: '#dynamic'},
        first: {$ref: '#/properties/both/allOf/0'},
      },
      $defs: {
        list: {allOf: [{$ref: '#/$defs/Member'}]},
        Member: closed('Member'),
        Dynamic: {$dynamicAnchor: 'dynamic', ...closed('Dynamic')},
      },
    }
    expect(await members(schema as unknown as JSONSchema)).toEqual(['both?: Dynamic & Member;', 'first?: Member;'])
  })

  test('to an anchor that is an alias of another', async () => {
    const schema: JSONSchema = {
      properties: {a: {$ref: '#alias'}},
      definitions: {alias: {$id: '#alias', $ref: '#real'}, real: {$id: '#real', const: 1}},
    }
    expect(await members(schema)).toEqual(['a?: 1;'])
  })

  test('a $dynamicRef to itself says nothing', async () => {
    const schema = {properties: {a: {$dynamicAnchor: 'a', $dynamicRef: '#a'}}} as unknown as JSONSchema
    expect(await members(schema)).toEqual(['a?: unknown;'])
  })
})
