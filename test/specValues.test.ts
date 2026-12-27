import {describe, expect, test} from 'bun:test'
import ts from 'typescript'
import {compile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'

/**
 * Which values fit the types of some keywords. The official test suite has the same cases (see `conformance`), but
 * without a `type`, and then the types allow anything: https://github.com/json-schema-org/JSON-Schema-Test-Suite
 */
const suite = hasOnly() ? describe.skip : describe

const VALIDATION = 'https://json-schema.org/draft/2020-12/json-schema-validation'
const CORE = 'https://json-schema.org/draft/2020-12/json-schema-core'

const numbers = {foo: {type: 'number'}, bar: {type: 'number'}, baz: {type: 'number'}}

const CASES: [name: string, schema: object, valid: unknown[], invalid: unknown[]][] = [
  [
    `dependentRequired: ${VALIDATION}#section-6.5.4`,
    {type: 'object', properties: numbers, dependentRequired: {bar: ['foo']}},
    [{}, {foo: 1}, {foo: 1, bar: 2}, {baz: 3, other: 'x'}],
    [{bar: 2}, {bar: 2, baz: 3}],
  ],
  [
    'dependentRequired with several properties, in a closed object',
    {type: 'object', properties: numbers, dependentRequired: {baz: ['foo', 'bar']}, additionalProperties: false},
    [{}, {foo: 1}, {foo: 1, bar: 2}, {foo: 1, bar: 2, baz: 3}],
    [{foo: 1, baz: 2}, {bar: 1, baz: 2}, {baz: 1}, {foo: 1, other: 2}],
  ],
  [
    'dependentRequired without properties',
    {type: 'object', dependentRequired: {bar: ['foo']}},
    [{}, {foo: 1}, {bar: 1, foo: 2}, {other: 1}],
    [{bar: 1}, {bar: 1, other: 2}],
  ],
  [
    'dependentRequired of an object that can be null',
    {type: ['object', 'null'], properties: numbers, dependentRequired: {bar: ['foo']}},
    [null, {}, {foo: 1}, {bar: 1, foo: 2}],
    [1],
  ],
  [
    'dependentRequired of a property that is required',
    {type: 'object', properties: numbers, required: ['foo'], dependentRequired: {foo: ['bar'], bar: ['baz']}},
    [{foo: 1, bar: 2, baz: 3}],
    [{foo: 1}, {foo: 1, bar: 2}],
  ],
  [
    `propertyNames: ${CORE}#section-10.3.2.4`,
    {type: 'object', propertyNames: {enum: ['foo', 'bar']}, additionalProperties: {type: 'number'}},
    [{}, {foo: 1}, {foo: 1, bar: 2}],
    [{baz: 1}, {foo: 1, baz: 1}, {foo: 'x'}],
  ],
  [
    `unevaluatedItems: ${CORE}#section-11.2`,
    {type: 'array', prefixItems: [{type: 'string'}], unevaluatedItems: false},
    [[], ['foo']],
    [['foo', 'bar'], [1]],
  ],
  [
    `additionalProperties, which is also for what an anyOf next to it lists: ${CORE}#section-10.3.2.3`,
    {
      type: 'object',
      properties: numbers,
      additionalProperties: false,
      anyOf: [
        {properties: {foo: {}}, required: ['foo']},
        {properties: {bar: {}}, required: ['bar']},
      ],
    },
    [{foo: 1}, {bar: 1}, {foo: 1, bar: 2, baz: 3}],
    [{baz: 1}, {foo: 1, other: 2}, {foo: 'x'}],
  ],
  [
    'additionalProperties next to an anyOf in an anyOf',
    {
      type: 'object',
      properties: numbers,
      additionalProperties: false,
      allOf: [
        {
          anyOf: [
            {properties: {foo: {}, bar: {}}, required: ['foo']},
            {properties: {bar: {}}, required: ['bar']},
          ],
        },
      ],
    },
    [
      {foo: 1, baz: 3},
      {bar: 1, baz: 3},
    ],
    [{foo: 1, other: 2}],
  ],
  [
    'a member of an anyOf that counts properties, in a closed object',
    {
      type: 'object',
      properties: numbers,
      additionalProperties: false,
      anyOf: [
        {properties: {foo: {}}, minProperties: 1},
        {properties: {bar: {}}, required: ['bar']},
      ],
    },
    [{foo: 1}, {bar: 1}, {baz: 3}],
    [{foo: 'x'}],
  ],
  [
    `minItems in an anyOf, and the items next to it: ${VALIDATION}#section-6.4.2`,
    {
      type: 'object',
      properties: {only: {$ref: '#/definitions/names', description: 'x'}, not: {$ref: '#/definitions/names'}},
      definitions: {names: {type: 'array', items: {enum: ['a', 'b']}}},
      anyOf: [
        {properties: {only: {type: 'array', minItems: 1}, not: {type: 'array', maxItems: 0}}},
        {properties: {only: {type: 'array', maxItems: 0}, not: {type: 'array', minItems: 1}}},
      ],
    },
    [{only: ['a', 'b'], not: []}, {not: ['b']}, {only: ['a']}],
    [{only: ['a'], not: ['b']}, {only: ['c']}, {only: ['a', 'c']}],
  ],
]

suite('values of the keywords in the specification', () => {
  test.each(CASES)('%s', async (_name, schema, valid, invalid) => {
    const types = await compile({title: 'T', ...schema} as JSONSchema, 'T', {bannerComment: ''})
    const lines = [...valid, ...invalid].map((value, i) => `export const v${i}: T = ${JSON.stringify(value)}`)
    const source = [...lines, types].join('\n')
    const options: ts.CompilerOptions = {strict: true, noEmit: true, types: []}
    const host = ts.createCompilerHost(options)
    const {readFile, fileExists} = host
    host.readFile = _ => (_ === 'values.ts' ? source : readFile.call(host, _))
    host.fileExists = _ => _ === 'values.ts' || fileExists.call(host, _)
    const program = ts.createProgram(['values.ts'], options, host)
    const file = program.getSourceFile('values.ts')!
    const wrong = ts.getPreEmitDiagnostics(program, file).map(_ => file.getLineAndCharacterOfPosition(_.start!).line)
    expect([...new Set(wrong)]).toEqual(invalid.map((_, i) => valid.length + i))
  })
})
