import {expect, test} from 'bun:test'
import {compile} from '../src'

const string = {type: 'string'}
const nullable = {type: ['string', 'null']}
const date = {tsType: 'Date'}
const colors = (...names: string[]) => ({enum: names, tsEnumNames: names})
const color = {title: 'Color', ...colors('Red')}
const open = {anyOf: [{enum: ['bash']}, string]}
const object = (properties: object, rest: object = {}): object => ({type: 'object', properties, ...rest})
const required = {required: ['a', 'b']}

async function declarationOfChild(own: object, ...bases: object[]): Promise<string | undefined> {
  const titled = bases.map((base, i) => ({title: `Base${i}`, ...base}))
  const output = await compile({title: 'Child', ...own, extends: titled}, 'Child')
  return /export (interface Child extends|type Child =) .*/.exec(output)?.[0]
}

// `EnumA & EnumB` and `Date & string` have no values. An interface doesn't compile either, but TypeScript says why, and
// with `skipLibCheck` the type is of use
test.each<[name: string, own: object, ...bases: object[]]>([
  ['an enum of its own', object({a: colors('Red'), b: nullable}), object({a: colors('Red', 'Blue'), b: string})],
  ['a tsType of its own', object({a: date, b: nullable}), object({a: string, b: string})],
  ['a required tsType', object({a: date, b: nullable}, required), object({a: string, b: string}, required)],
  [
    'a tsType for the other properties',
    object({}, {additionalProperties: date}),
    object({}, {additionalProperties: string}),
  ],
  ['bases with an enum and other values', object({}), object({a: colors('Red')}), object({a: {enum: ['Red', 'Blue']}})],
  ['bases with a tsType and a string', object({}), object({a: date}), object({a: string})],
  ['a tsType in an object', object({}), object({a: object({b: date})}), object({a: object({b: string})})],
])('stays an interface: %s', async (_, own, ...bases) => {
  expect(await declarationOfChild(own, ...bases)).toStartWith('export interface')
})

// It compiles as an intersection
test.each<[name: string, own: object, ...bases: object[]]>([
  ['a tsType that a schema could say', object({}), object({a: {tsType: 'string'}, b: string}), object({b: nullable})],
  ['an enum and more', object({}), object({a: {anyOf: [color, {const: 'x'}]}, b: string}), object({b: nullable})],
  ['an enum of its own that allows more', object({a: {anyOf: [color, {const: 'x'}]}}), object({a: color})],
  ['an enum that allows any string', object({}), object({a: date, b: open}), object({a: string, b: string})],
])('is an intersection: %s', async (_, own, ...bases) => {
  expect(await declarationOfChild(own, ...bases)).toStartWith('export type')
})

test('stays an interface where strictIndexSignatures allows undefined', async () => {
  const rest = {additionalProperties: string}
  const own = object({b: string}, rest)
  const schema = {title: 'Child', ...own, extends: {title: 'Base', ...object({}, rest)}}
  expect(await compile(schema, 'Child', {strictIndexSignatures: true})).toContain('interface Child extends Base')
})

test('allows an own property with a type that is made of itself', async () => {
  const ref = (name: string) => ({$ref: `#/definitions/${name}`})
  const definitions = {A: {allOf: [ref('B'), object({a: string})]}, B: {allOf: [ref('A'), object({b: string})]}}
  const own = object({a: ref('A')}, {definitions})
  expect(await declarationOfChild(own, object({a: object({c: string})}))).toBeDefined()
})
