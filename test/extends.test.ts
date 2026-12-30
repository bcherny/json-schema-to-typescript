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
  ['one is a tsType', object({a: {tsType: 'Date'}}), object({a: string})],
  ['one is an enum', object({a: colors}), object({a: letters})],
  ['lists of different types', object({list: {...list, minItems: 1}}), object({list: {type: 'array', items: letters}})],
  ['a type for all other properties', object({}, {additionalProperties: letters}), object({mode: string})],
])('stays an interface: %s', async (_, first, second) => {
  const bases = [first, second, optional, needed].map((base, i) => ({title: `Base${i}`, ...base}))
  expect(await compile({title: 'Child', type: 'object', extends: bases}, 'Child')).toContain('interface Child extends')
})
