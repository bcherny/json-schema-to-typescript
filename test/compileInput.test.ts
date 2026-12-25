import {describe, expect, test} from 'bun:test'
import {compile} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

// compile("nope") used to throw EISDIR about the current directory: a non-schema
// was cloned as-is and then opened as a `$ref` path. An array compiled to an empty file.
suite('compile() rejects a value that is not a JSON Schema', () => {
  test.each([
    ['a string', 'nope'],
    ['a number', 3],
    ['null', null],
    ['undefined', undefined],
    ['an array', []],
  ])('%s', async (_label, input) => {
    await expect(compile(input as never, 'T')).rejects.toThrow(/Expected a JSON Schema object or boolean/)
  })

  test('an object schema still compiles', async () => {
    expect(await compile({type: 'string'}, 'T', {bannerComment: ''})).toContain('export type T = string')
  })
})
