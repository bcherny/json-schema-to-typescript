import {expect, test} from 'bun:test'
import {compile} from '../src'

const string = {type: 'string'}
const nullable = {type: ['string', 'null']}
const colors = (...names: string[]) => ({enum: names, tsEnumNames: names})
const object = (properties: object) => ({type: 'object', properties, required: Object.keys(properties)})

// `EnumA & EnumB` and `Date & string` have no values. As an interface it doesn't compile either, but TypeScript says why,
// and with `skipLibCheck` the type is of use
test.each([
  ['an enum of its own', {a: colors('Red', 'Blue'), b: string}, {a: colors('Red'), b: nullable}],
  ['a tsType of its own', {a: string, b: string}, {a: {tsType: 'Date'}, b: nullable}],
])('a schema stays an interface if it has %s for an inherited property', async (_, base, own) => {
  const schema = {title: 'Child', ...object(own), extends: {title: 'Base', ...object(base)}}
  expect(await compile(schema, 'Child')).toContain('export interface Child extends Base {')
})

test.each([
  ['enums', colors('Red'), {enum: ['Red', 'Blue']}],
  ['tsTypes', {tsType: 'Date'}, string],
])('a schema stays an interface if its bases have different %s for a property', async (_, a, b) => {
  const bases = [
    {title: 'A', ...object({a})},
    {title: 'B', ...object({a: b})},
  ]
  expect(await compile({title: 'Child', type: 'object', extends: bases}, 'Child')).toContain(
    'export interface Child extends A, B {',
  )
})
