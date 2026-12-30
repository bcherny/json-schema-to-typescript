import {expect, test} from 'bun:test'
import {compile} from '../src'

const string = {type: 'string'}
const list = {type: 'array', items: string}
const letters = {enum: ['a', 'b']}
const colors = {enum: ['a', 'b'], tsEnumNames: ['A', 'B']}
const object = (properties: object, rest: object = {}): object => ({type: 'object', properties, ...rest})
const optional = object({id: string})
const needed = object({id: string}, {required: ['id']})

// The bases disagree on `id`, but an intersection would be of less use than an interface that TypeScript has an error for
test.each<[name: string, ...bases: object[]]>([
  ['no value is left', object({a: {const: 'x'}}), object({a: {const: 'y'}})],
  ['no value is left of three', object({a: string}), object({a: {const: 'x'}}), object({a: {const: 'y'}})],
  ['one is a tsType', object({a: {tsType: 'Date'}}), object({a: string})],
  ['one is any', object({a: {tsType: 'any'}}), object({a: string})],
  ['one is an enum', object({a: colors}), object({a: letters})],
  ['lists of different types', object({list: {...list, minItems: 1}}), object({list: {type: 'array', items: letters}})],
  ['a type for all other properties', object({}, {additionalProperties: letters}), object({mode: string})],
])('stays an interface: %s', async (_, ...others) => {
  const bases = [...others, optional, needed].map((base, i) => ({title: `Base${i}`, ...base}))
  expect(await compile({title: 'Child', type: 'object', extends: bases}, 'Child')).toContain('interface Child extends')
})

test('stays an interface: schemas that extend each other', async () => {
  const ref = (name: string) => ({$ref: `#/definitions/${name}`})
  const definitions = {
    A: object({a: letters, x: string}, {extends: ref('B')}),
    B: object({a: string, y: string}, {extends: ref('A')}),
  }
  const output = await compile({title: 'Child', type: 'object', extends: ref('A'), definitions} as object, 'Child')
  expect(output).toContain('interface A extends B')
})

test('compares lists of themselves', async () => {
  const listOf = (name: string) => ({type: 'array', items: {$ref: `#/definitions/${name}`}})
  const bases = ['X', 'Y'].map(_ => ({title: `Base${_}`, ...object({a: listOf(_)})}))
  const definitions = {X: listOf('X'), Y: listOf('Y')}
  const output = await compile({title: 'Child', type: 'object', extends: bases, definitions} as object, 'Child')
  expect(output).toContain('interface Child extends BaseX, BaseY')
})
