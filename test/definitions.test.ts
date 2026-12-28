import {describe, expect, test} from 'bun:test'
import {compile} from '../src'
import {mergeDefinitions} from '../src/definitions'
import {JSONSchema} from '../src/types/JSONSchema'

/** `count` definitions that all refer to all of them */
function tangle(count: number) {
  const names = Array.from({length: count}, (_, i) => `D${i}`)
  const properties = () => Object.fromEntries(names.map(_ => [_, {$ref: `#/definitions/${_}`}]))
  return Object.fromEntries(names.map(_ => [_, {type: 'object' as const, properties: properties()}]))
}

test('merges `definitions` and `$defs` that refer to each other a lot without comparing along every path', async () => {
  const schema = {$ref: '#/$defs/D0', definitions: tangle(30), $defs: {...tangle(30), Other: {type: 'string' as const}}}
  const output = await compile(schema as any, 'Root', {unreachableDefinitions: true})
  expect(output).toContain('export type Other = string')
}, 10_000)

test('compares definitions that differ in one place as fast', async () => {
  const chain = (type: 'string' | 'number') =>
    Object.fromEntries(
      Array.from({length: 4000}, (_, i) => [
        `D${i}`,
        {
          type: 'object',
          properties: {
            next: {$ref: `#/definitions/D${Math.min(2 * i + 1, 3999)}`},
            up: {$ref: `#/definitions/D${i >> 1}`},
            leaf: {type: i === 3999 ? type : 'string'},
          },
        },
      ]),
    )
  const nested = mergeable(chain('string'), chain('number'))
  mergeDefinitions(nested, new WeakMap())
  expect(Object.keys(nested.$defs!).length).toBeGreaterThan(4000)
}, 2_000)

/** With each `$ref` replaced by the definition of that name in its own map, as the resolver leaves it */
function mergeable(definitions: Record<string, any>, $defs: Record<string, any>): JSONSchema {
  for (const map of [definitions, $defs]) {
    for (const {properties} of Object.values(map)) {
      for (const key of ['next', 'up']) {
        properties[key] = map[properties[key].$ref.split('/').pop()]
      }
    }
  }
  return {definitions, $defs}
}

test('tells dates apart', async () => {
  const on = (date: string) => ({D: {enum: [new Date(date)]}})
  const schema = {definitions: on('2020-01-01'), $defs: on('2021-01-01')} as unknown as JSONSchema
  mergeDefinitions(schema, new WeakMap())
  expect(Object.keys(schema.$defs!)).toEqual(['D', 'D1'])
})

test('names a definition by its `$defs` key rather than by an old alias', async () => {
  const output = await compile(
    {
      type: 'object',
      properties: {a: {$ref: '#/$defs/New'}},
      definitions: {Old: {$ref: '#/$defs/New'}},
      $defs: {New: {enum: ['x', 'y']}},
    } as any,
    'Root',
    {},
  )
  expect(output).toContain('export type New = "x" | "y"')
  expect(output).not.toContain('Old')
})

test('merges the two when they meet in one schema only through a `$ref`', async () => {
  const output = await compile(
    {
      $ref: '#/definitions/Foo',
      definitions: {
        Foo: {type: 'object', properties: {kind: {$ref: '#/definitions/Kind'}}, $defs: {Bar: {type: 'string'}}},
        Kind: {enum: ['k']},
      },
    } as any,
    'Root',
    {unreachableDefinitions: true},
  )
  expect(output).toContain('export type Kind = "k"')
  expect(output).toContain('export type Bar = string')
})

test('handles thousands of definitions that all differ', () => {
  const map = (type: string) => {
    const base = {type}
    return Object.fromEntries(Array.from({length: 130_000}, (_, i) => [`D${i}`, i ? {items: base} : base]))
  }
  const schema = {definitions: map('string'), $defs: map('number')} as unknown as JSONSchema
  mergeDefinitions(schema, new WeakMap())
  expect(Object.keys(schema.$defs!).length).toBe(260_000)
}, 5_000)

test('compares through named anchors', async () => {
  const same = {$id: '#same', enum: ['a', 'b']}
  const output = await compile(
    {
      type: 'object',
      properties: {a: {$ref: '#/$defs/Like'}},
      definitions: {Like: {type: 'array', items: {$ref: '#same'}}},
      $defs: {Same: same, Like: {type: 'array', items: {$ref: '#/$defs/Same'}}},
    } as any,
    'Root',
    {unreachableDefinitions: true},
  )
  expect(output).not.toContain('Like1')
})

test('uses `definitions` when `$defs` is not an object', async () => {
  const output = await compileBoth({a: {$ref: '#/definitions/Id'}}, {Id: {enum: ['a', 'b']}}, [])
  expect(output).toContain('export type Id = "a" | "b"')
})

describe('`$defs` keeps a name that both define', () => {
  const old = {type: 'object', properties: {a: {type: 'string'}}, additionalProperties: false}
  const current = {type: 'object', properties: {b: {type: 'number'}}, additionalProperties: false}

  test.each([
    ['foo bar', 'foo%20bar'],
    ['foo/bar', 'foo~1bar'],
  ])('when it is %s, which a `$ref` has to escape', async (name, escaped) => {
    const properties = {old: {$ref: `#/definitions/${escaped}`}, new: {$ref: `#/$defs/${escaped}`}}
    const output = await compileBoth(properties, {[name]: old}, {[name]: current})
    const type = output.match(/new\?: (\w+)/)![1]
    expect(output).toMatch(new RegExp(`interface ${type} \\{\\s*b\\?`))
    expect(output).toMatch(/old\?: \w+1;/)
    expect(type).not.toMatch(/1$/)
  })

  test('when the old one is a file of that name', async () => {
    const properties = {old: {$ref: '#/definitions/ReferencedType'}, new: {$ref: '#/$defs/ReferencedType'}}
    const definitions = {ReferencedType: {$ref: 'test/resources/ReferencedType.json'}}
    const output = await compileBoth(properties, definitions, {ReferencedType: current})
    expect(output).toContain('new?: ReferencedType;')
  })
})

function compileBoth(properties: object, definitions: object, $defs: object): Promise<string> {
  return compile({type: 'object', properties, definitions, $defs} as any, 'Root')
}

test('declares the schemas of an OpenAPI document that are listed as `definitions`, as docs/api.md suggests', async () => {
  const components = {
    schemas: {
      Pet: {
        type: 'object',
        required: ['properties'],
        // names that are also keywords
        properties: {
          items: {type: 'array', items: {$ref: '#/components/schemas/Tag'}},
          properties: {type: 'string', nullable: true},
          parent: {$ref: '#/components/schemas/Pet'},
        },
      },
      Tag: {type: 'string', enum: ['a', 'b']},
      Link: {$ref: '#/paths/~1pets/get/responses/200/content/application~1json/schema'},
      'Error.v1': {allOf: [{$ref: '#/components/schemas/Tag'}]},
    },
  }
  const schema = {type: 'array', items: {$ref: '#/components/schemas/Pet'}}
  const paths = {'/pets': {get: {responses: {200: {content: {'application/json': {schema}}}}}}}
  const document = {openapi: '3.0.3', info: {title: 'Pets', version: '1'}, paths, components}
  const definitions = Object.fromEntries(
    Object.keys(components.schemas).map(name => [name, {$ref: `#/components/schemas/${name}`}]),
  )
  const options = {unreachableDefinitions: true, additionalProperties: false, bannerComment: ''}
  expect(await compile({...document, definitions} as any, 'Api', options)).toMatchInlineSnapshot(`
    "export type Api = unknown;
    export type Tag = "a" | "b";
    export type Schema = Pet[];
    export type ErrorV1 = Tag;

    export interface Pet {
      items?: Tag[];
      properties: string | null;
      parent?: Pet;
    }
    "
  `)
})
