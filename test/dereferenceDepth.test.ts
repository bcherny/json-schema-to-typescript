import {describe, expect, test} from 'bun:test'
import {compile, Options} from '../src'
import {JSONSchema} from '../src/types/JSONSchema'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

// Two `$ref`s with sibling keywords that point at the same container, one from outside it and one from
// inside it. Merging the target into a new object on every visit would nest without end:
// #/properties/outer/inner/inner/inner/…
const cycle: JSONSchema = {
  title: 'Cycle',
  type: 'object',
  properties: {
    outer: {$ref: '#/definitions/container', additionalProperties: false},
  },
  definitions: {
    container: {
      inner: {$ref: '#/definitions/container', additionalProperties: false},
    },
  },
}

// The same, plus a `$ref` in the container that leads to nothing but itself. Found by fuzzing.
const cycleWithNoEnd: JSONSchema = {
  title: 'CycleWithNoEnd',
  type: 'object',
  properties: {
    first: {$ref: '#/definitions/container/self'},
    outer: {$ref: '#/definitions/container', additionalProperties: false},
  },
  definitions: {
    container: {
      self: {$ref: '#/definitions/container/self'},
      inner: {$ref: '#/definitions/container', additionalProperties: false},
    },
  },
}

function nested(depth: number): JSONSchema {
  return depth === 0
    ? {type: 'string'}
    : {type: 'object', properties: {next: nested(depth - 1)}, additionalProperties: false}
}

const withMaxDepth = (maxDepth: number): Partial<Options> => ({$refOptions: {dereference: {maxDepth}}})

suite('dereference', () => {
  test('a schema that leads back to itself through `$ref`s with siblings has an end', async () => {
    expect(await compile(cycle, 'Cycle')).toContain('export interface Cycle {')
    await expect(compile(cycleWithNoEnd, 'CycleWithNoEnd')).rejects.toThrow('Failed to resolve $ref')
  })

  test('schemas that merely nest deeply still compile, up to $refOptions.dereference.maxDepth', async () => {
    expect(await compile(nested(120), 'Deep', {format: false})).toContain('next?: string')
    await expect(compile(nested(120), 'Deep', {format: false, ...withMaxDepth(60)})).rejects.toThrow(
      'deeper than 60 levels',
    )
  })
})
