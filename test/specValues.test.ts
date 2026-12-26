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

const kind = {enum: ['a', 'b', 'c']}
const is = (value: unknown) => ({properties: {kind: {const: value}}})
const needs = (name: string) => ({required: [name], properties: {[name]: {type: 'number'}}})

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
    `if, then and else: ${CORE}#section-10.2.2`,
    {type: 'object', properties: {kind}, required: ['kind'], if: is('a'), then: needs('foo'), else: needs('bar')},
    [
      {kind: 'a', foo: 1},
      {kind: 'b', bar: 1},
      {kind: 'c', bar: 1, foo: 'x'},
    ],
    [{kind: 'a'}, {kind: 'a', bar: 1}, {kind: 'b', foo: 1}, {kind: 'd', foo: 1, bar: 1}],
  ],
  [
    'if a property that may be missing has a value',
    {type: 'object', properties: {kind}, if: is('a'), then: needs('foo')},
    [{foo: 1}, {kind: 'a', foo: 1}, {kind: 'b'}],
    [{}, {kind: 'a'}],
  ],
  [
    'if a property is there and has a value',
    {type: 'object', properties: {kind}, if: {...is('a'), required: ['kind']}, then: needs('foo')},
    [{}, {kind: 'a', foo: 1}, {kind: 'b'}],
    [{kind: 'a'}, {kind: 'a', foo: 'x'}],
  ],
  [
    'if a property is there',
    {
      type: 'object',
      properties: numbers,
      if: {required: ['foo']},
      then: {required: ['bar']},
      else: {required: ['baz']},
    },
    [{foo: 1, bar: 1}, {baz: 1}],
    [{}, {foo: 1}, {foo: 1, baz: 1}, {bar: 1}],
  ],
  [
    'several ifs about one property',
    {
      type: 'object',
      properties: {kind},
      required: ['kind'],
      allOf: [
        {if: is('a'), then: needs('foo')},
        {if: is('b'), then: needs('bar')},
        {if: is('c'), then: false},
      ],
    },
    [
      {kind: 'a', foo: 1},
      {kind: 'b', bar: 1},
    ],
    [{kind: 'a', bar: 1}, {kind: 'b', foo: 1}, {kind: 'c'}, {kind: 'c', foo: 1, bar: 1}],
  ],
  [
    'an if inside a branch, about a property around it',
    {
      type: 'object',
      properties: {kind, fast: {type: 'boolean'}, days: {type: 'number'}},
      required: ['kind', 'fast'],
      if: is('a'),
      then: {if: {properties: {fast: {const: true}}}, then: {required: ['days']}},
    },
    [
      {kind: 'a', fast: false},
      {kind: 'a', fast: true, days: 1},
      {kind: 'b', fast: true},
    ],
    [{kind: 'a', fast: true}],
  ],
  [
    'a branch for several values, with a property that another branch narrows',
    {
      type: 'object',
      properties: {kind, size: {type: 'number'}, name: {type: 'string'}},
      required: ['kind'],
      allOf: [
        {if: is('a'), then: {properties: {size: {const: 1}}}},
        {
          if: {properties: {kind: {enum: ['a', 'b']}}},
          then: {anyOf: [{required: ['size']}, {required: ['name']}]},
        },
      ],
    },
    [{kind: 'a', size: 1}, {kind: 'b', size: 2}, {kind: 'c'}],
    [{kind: 'b'}, {kind: 'a', size: 2}],
  ],
  [
    'an if about a property that can be null',
    {
      type: 'object',
      properties: {kind: {type: 'string', enum: ['a', 'b'], nullable: true}},
      required: ['kind'],
      if: is('a'),
      then: needs('foo'),
    },
    [{kind: null}, {kind: 'b'}, {kind: 'a', foo: 1}],
    [{kind: 'a'}],
  ],
  [
    'an if about a property that is a $ref with a description, where the if is one too',
    {
      type: 'object',
      properties: {kind: {$ref: '#/$defs/Kind', description: 'The kind'}},
      required: ['kind'],
      if: {$ref: '#/$defs/IsA'},
      then: needs('foo'),
      $defs: {Kind: kind, IsA: is('a')},
    },
    [{kind: 'a', foo: 1}, {kind: 'b'}],
    [{kind: 'a'}],
  ],
  [
    'an if next to a $ref and additionalProperties',
    {
      type: 'object',
      properties: {
        a: {
          $ref: '#/$defs/Numbers',
          additionalProperties: false,
          if: {required: ['foo']},
          then: {required: ['bar']},
        },
      },
      $defs: {Numbers: {type: 'object', properties: numbers}},
    },
    [{a: {}}, {a: {foo: 1, bar: 1}}],
    [{a: {foo: 1}}, {a: {other: 1}}],
  ],
  [
    'an if with more than values',
    {
      type: 'object',
      properties: {on: {type: 'boolean'}},
      required: ['on'],
      if: {properties: {on: {type: 'boolean', not: {const: true}}}},
      then: needs('foo'),
      else: needs('bar'),
    },
    [
      {on: true, bar: 1},
      {on: false, foo: 1},
    ],
    [{on: true}],
  ],
  [
    'an if with a not',
    {type: 'object', properties: numbers, if: {not: {required: ['foo']}}, then: {required: ['bar']}},
    [{foo: 1}, {bar: 1}],
    [{}, {baz: 1}],
  ],
  [
    'only an else',
    {type: 'object', properties: numbers, if: {required: ['foo']}, else: {required: ['bar']}},
    [{foo: 1}, {bar: 1}],
    [{}, {baz: 1}],
  ],
  [
    'an if about a value of any type',
    {if: {type: 'string'}, then: {type: 'string'}, else: {type: 'number'}},
    ['x', 1],
    [true, {}, null],
  ],
  [
    'an if about a property with unknown values',
    {type: 'object', properties: {kind: {type: 'string'}}, if: is('a'), then: needs('foo')},
    [{}, {kind: 'b'}, {kind: 'a', foo: 1}],
    [{kind: 1}, {kind: 'a', foo: 'x'}],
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
