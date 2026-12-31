import {describe, expect, test} from 'bun:test'
import {compile, JSONSchema, Options} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

const tupleOf = (length: number, items: object, rest: object = {}) => ({
  type: 'array',
  items: Array(length).fill(items),
  ...rest,
})
const compiled = (schema: object, options: Partial<Options> = {}) =>
  compile(schema as JSONSchema, 'Test', {bannerComment: '', ...options})

// Listing every length of a tuple repeats its items, and tuples in tuples multiply
suite('a tuple whose union of lengths would be too long has optional items instead', () => {
  const matrix = tupleOf(30, tupleOf(30, {type: 'number'}))

  test.each([{}, {ignoreMinAndMaxItems: true}])('nested tuples stay small: %j', async options => {
    expect((await compiled(matrix, options)).length).toBeLessThan(500_000)
  })

  // (docs/options.md recommends the option for schemas that take long)
  test('also with a `maxItems` that `ignoreMinAndMaxItems` keeps', async () => {
    const closed = (length: number, items: object) => tupleOf(length, items, {maxItems: length})
    const options = {ignoreMinAndMaxItems: true}
    expect((await compiled(closed(30, closed(30, {type: 'number'})), options)).length).toBeLessThan(500_000)
    expect((await compiled(closed(2000, {type: 'number'}), options)).length).toBeLessThan(100_000)
  })

  test('the items that must be there are not optional, and the rest item stays', async () => {
    const long = 'x'.repeat(110_000)
    const schema = tupleOf(3, {enum: [long, 1]}, {minItems: 1, additionalItems: {type: 'string'}})
    const output = (await compiled(schema)).split(long).join('x')
    expect(output.replace(/\s+/g, '')).toContain('[(|"x"|1),(|"x"|1)?,(|"x"|1)?,...string[]]')
  })

  test('the `maxItems` option alone limits the tuples listed for a `maxItems`', async () => {
    const schema = {type: 'array', items: {enum: ['x'.repeat(2000)]}, maxItems: 20}
    expect(await compiled(schema)).not.toContain('?')
  })

  test('without a rest item the tuple stays closed', async () => {
    const long = 'x'.repeat(110_000)
    const schema = tupleOf(2, {enum: [long]}, {additionalItems: false})
    const output = (await compiled(schema)).split(long).join('x')
    expect(output.replace(/\s+/g, '')).toContain('["x"?,"x"?]')
  })

  // `undefined` is not a JSON value, and only the union rejects it
  test('a long item that the union would not repeat leaves it a union', async () => {
    const long = 'x'.repeat(110_000)
    const output = (await compiled(tupleOf(1, {enum: [long]}))).split(long).join('x')
    expect(output.replace(/\s+/g, '')).toContain('[]|["x",...unknown[]]')
  })

  test('a `tsType` that ends in a comment', async () => {
    const items = [{enum: ['x'.repeat(110_000)]}, {tsType: 'Foo // note'}]
    const output = await compiled({type: 'array', items, additionalItems: {tsType: 'Bar // note'}})
    expect(output).toContain('(Foo // note\n  )?,')
    expect(output).toContain('...(Bar // note\n  )[]')
  })
})

// The option keeps a list from becoming a tuple, but not what the schema says about one that is a tuple anyway
suite('`ignoreMinAndMaxItems` keeps the length of a tuple', () => {
  const point = {prefixItems: [{type: 'number'}, {type: 'string'}]}
  test.each([
    ['as many items as it lists', {...point, minItems: 2, maxItems: 2}, '[number, string]'],
    ['fewer', {...point, maxItems: 1}, '[] | [number]'],
    ['none', {...point, maxItems: 0}, '[]'],
    ['the older `items`', {items: point.prefixItems, minItems: 2, maxItems: 2}, '[number, string]'],
    ['more, which would be a longer tuple', {...point, minItems: 2, maxItems: 9}, '[number, string, ...unknown[]]'],
    ['no `maxItems`', {...point, minItems: 2}, '[number, string, ...unknown[]]'],
    ['a list', {items: {type: 'number'}, minItems: 1, maxItems: 2}, 'number[]'],
  ])('%s', async (_, schema, type) => {
    const output = await compiled({type: 'array', ...schema}, {ignoreMinAndMaxItems: true})
    expect(output).toContain(`export type Test = ${type};`)
  })

  test('`maxItems: -1` still ignores every `maxItems`', async () => {
    const options = {ignoreMinAndMaxItems: true, maxItems: -1}
    const output = await compiled({type: 'array', ...point, minItems: 2, maxItems: 2}, options)
    expect(output).toContain('[number, string, ...unknown[]]')
  })
})
