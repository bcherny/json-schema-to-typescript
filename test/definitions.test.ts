import {expect, test} from 'bun:test'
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
  const output = await compile(schema as any, 'Root', {format: false, unreachableDefinitions: true})
  expect(output.match(/^export interface \w+/gm)?.length).toBeLessThan(33)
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
    {format: false},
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
    {format: false, unreachableDefinitions: true},
  )
  expect(output).toContain('export type Kind = "k"')
  expect(output).toContain('export type Bar = string')
})
