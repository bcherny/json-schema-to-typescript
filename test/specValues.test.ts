import {describe, expect, test} from 'bun:test'
import ts from 'typescript'
import {compile, JSONSchema, Options} from '../src'
import {hasOnly} from './e2eCases'

/**
 * Which values fit the types of some keywords. The official test suite has the same cases (see `conformance`), but
 * without a `type`, and then the types allow anything: https://github.com/json-schema-org/JSON-Schema-Test-Suite
 */
const suite = hasOnly() ? describe.skip : describe

const VALIDATION = 'https://json-schema.org/draft/2020-12/json-schema-validation'
const CORE = 'https://json-schema.org/draft/2020-12/json-schema-core'

const numbers = {foo: {type: 'number'}, bar: {type: 'number'}, baz: {type: 'number'}}

const text = {type: 'string'}
const address = {definitions: {Base: {title: 'Base', type: 'object', properties: {card: text, address: text}}}}
const seven = [0, 1, 2, 3, 4, 5, 6].map(_ => `o${_}`)

const CASES: [name: string, schema: object, valid: unknown[], invalid: unknown[], options?: Partial<Options>][] = [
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
    'propertyNames and a pattern that leads back to the schema',
    {type: 'object', propertyNames: {enum: ['a', 'b']}, patternProperties: {'^a': {$ref: '#'}}},
    [{}, {a: {a: {}}}],
    [{a: 1}, {c: 1}],
  ],
  [
    'a required property and a pattern that leads back to the schema',
    {type: 'object', required: ['b'], patternProperties: {'^(a|b)$': {oneOf: [{$ref: '#'}, {type: 'null'}]}}},
    [{b: null}, {b: {b: null}, a: null}],
    [{}, {b: 1}],
  ],
  [
    'dependentRequired of a closed object with its properties in allOf',
    {
      ...address,
      type: 'object',
      allOf: [{$ref: '#/definitions/Base'}],
      dependentRequired: {card: ['address']},
      unevaluatedProperties: false,
    },
    [{}, {address: 'x'}, {card: 'x', address: 'y'}],
    [{card: 'x'}],
  ],
  [
    'dependentRequired of an object with its properties in oneOf, closed by the option',
    {...address, type: 'object', oneOf: [{$ref: '#/definitions/Base'}], dependentRequired: {card: ['address']}},
    [{}, {address: 'x'}, {card: 'x', address: 'y'}],
    [{card: 'x'}, {other: 'x'}],
    {additionalProperties: false},
  ],
  [
    'dependentRequired of a property that its default makes required',
    {
      type: 'object',
      properties: {card: {type: 'string', default: ''}, address: text},
      dependentRequired: {card: ['address']},
    },
    [{card: 'x'}, {card: 'x', address: 'y'}],
    [{}],
    {removeOptionalIfDefaultExists: true},
  ],
  [
    'not both of two properties that their defaults make required',
    {
      type: 'object',
      properties: {a: {type: 'boolean', default: false}, b: {type: 'boolean', default: false}},
      not: {required: ['a', 'b']},
    },
    [{a: true, b: false}],
    [{}],
    {removeOptionalIfDefaultExists: true},
  ],
  [
    'too many pairs of properties that exclude each other for TypeScript',
    {
      type: 'object',
      properties: Object.fromEntries(seven.map(_ => [_, text])),
      allOf: seven.flatMap((a, i) => seven.slice(i + 1).map(b => ({not: {required: [a, b]}}))),
    },
    [{}, {o1: 'x'}],
    [{o1: 1}],
  ],
  [
    'a property of any type that a pattern forbids',
    {type: 'object', properties: {'x-a': true, b: text}, patternProperties: {'^x-': false}},
    [{}, {b: 'x'}],
    [{b: 1}],
    {unknownAny: false},
  ],
  [
    'an optional property from a pattern that a base requires',
    {
      definitions: {B: {title: 'B', type: 'object', properties: {b: text}, required: ['b']}},
      type: 'object',
      extends: {$ref: '#/definitions/B'},
      patternProperties: {'^(a|b)$': text},
    },
    [{b: 'x'}, {a: 'x', b: 'y'}],
    [{a: 'x'}, {b: 1}],
  ],
  [
    'a property from a pattern that has another type in a base',
    {
      definitions: {B: {title: 'B', type: 'object', properties: {b: {type: ['number', 'string']}}}},
      type: 'object',
      extends: {$ref: '#/definitions/B'},
      patternProperties: {'^(a|b)$': {type: ['boolean', 'string']}},
    },
    [{}, {b: 'x'}, {a: true}],
    [{b: 1}, {b: true}],
  ],
  [
    'dependentRequired next to an allOf that says nothing of the properties',
    {type: 'object', allOf: [{minProperties: 1}, {}], dependentRequired: {card: ['address']}},
    [{card: 'x', address: 'y'}, {other: 1}],
    [{card: 'x'}],
  ],
  [
    'dependentRequired next to an allOf and extends',
    {
      definitions: {
        Id: {title: 'Id', type: 'object', properties: {id: text}, required: ['id']},
        ...address.definitions,
      },
      type: 'object',
      extends: {$ref: '#/definitions/Id'},
      allOf: [{$ref: '#/definitions/Base'}],
      dependentRequired: {card: ['address']},
      additionalProperties: false,
    },
    [{id: 'x'}, {id: 'x', card: 'y', address: 'z'}],
    [{}, {id: 1}, {id: 'x', card: 'y'}],
  ],
  [
    'dependentRequired of a property with the name of another that has a default',
    {
      type: 'object',
      properties: {
        card: text,
        address: text,
        theme: {type: 'object', properties: {card: {type: 'string', default: ''}}},
      },
      dependentRequired: {card: ['address']},
    },
    [{}, {card: 'x', address: 'y'}],
    [{card: 'x'}],
    {removeOptionalIfDefaultExists: true},
  ],
  [
    'dependentRequired next to another type that has a default',
    {
      type: 'object',
      oneOf: [
        {
          type: 'object',
          properties: {kind: {const: 'a'}, card: text, address: text},
          dependentRequired: {card: ['address']},
        },
        {type: 'object', properties: {kind: {const: 'b'}, card: {type: 'number', default: 1}}, required: ['kind']},
      ],
    },
    [
      {kind: 'a', card: 'x', address: 'y'},
      {kind: 'b', card: 1},
    ],
    [{kind: 'a', card: 'x'}],
    {removeOptionalIfDefaultExists: true},
  ],
  [
    'not both of two properties, one with a default, in an allOf',
    {type: 'object', properties: {a: {type: 'string', default: ''}, b: text}, allOf: [{not: {required: ['a', 'b']}}]},
    [{a: 'x', b: 'y'}, {a: 'x'}],
    [{b: 'y'}],
    {removeOptionalIfDefaultExists: true},
  ],
  [
    'not both of two properties, next to a pair with a default',
    {
      type: 'object',
      properties: {a: {type: 'string', default: ''}, b: text, c: text, d: text},
      allOf: [{not: {required: ['a', 'b']}}, {not: {required: ['c', 'd']}}],
    },
    [{a: 'x', b: 'y', c: 'z'}],
    [{a: 'x', c: 'y', d: 'z'}],
    {removeOptionalIfDefaultExists: true},
  ],
  [
    'dependentRequired of a closed object without properties',
    {type: 'object', allOf: [{minProperties: 0}], dependentRequired: {card: ['address']}, additionalProperties: false},
    [{}],
    [{address: 1}],
  ],
  [
    'a pattern that forbids a property which a base has with any type',
    {
      definitions: {B: {title: 'B', type: 'object', properties: {'x-a': true}}},
      type: 'object',
      extends: {$ref: '#/definitions/B'},
      patternProperties: {'^x-': false},
    },
    [{}, {other: 1}],
    [{'x-b': 1}],
    {unknownAny: false},
  ],
  [
    'an optional property that one of two bases requires',
    {
      definitions: {
        A: {title: 'A', type: 'object', properties: {b: text}, required: ['b']},
        C: {title: 'C', type: 'object', properties: {b: text}},
      },
      type: 'object',
      extends: [{$ref: '#/definitions/A'}, {$ref: '#/definitions/C'}],
      properties: {b: text},
    },
    [{b: 'x'}],
    [{}, {b: 1}],
  ],
  [
    'objects on one line, with a tsType that ends in a comment or has `//` in it',
    {
      type: 'object',
      properties: {
        o: {type: 'object', properties: {a: {tsType: 'string // the id'}, b: {type: 'number'}}},
        p: {type: 'object', properties: {a: {tsType: '`//${string}`'}, b: {type: 'number'}}},
      },
    },
    [{o: {a: 'x', b: 1}, p: {a: '//x', b: 1}}],
    [{o: {b: 'x'}}, {p: {a: 'x'}}],
    {style: {objectWrap: 'collapse'}},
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
    'an object with a not in an anyOf, which stays open',
    {anyOf: [{type: 'object', properties: numbers, not: {required: ['foo', 'bar']}}, {type: 'string'}]},
    [{foo: 1, other: 2}, {bar: 1, other: 2}, 'x'],
    [{foo: 1, bar: 2}, 1],
  ],
  [
    'an object that is closed or null, with an anyOf',
    {
      type: ['object', 'null'],
      properties: numbers,
      additionalProperties: false,
      anyOf: [
        {properties: {foo: {}}, required: ['foo']},
        {properties: {bar: {}}, required: ['bar']},
      ],
    },
    [null, {foo: 1}, {bar: 1, baz: 3}],
    [{foo: 1, other: 2}, {baz: 1}],
  ],
]

suite('values of the keywords in the specification', () => {
  test.each(CASES)('%s', async (_name, schema, valid, invalid, options = {}) => {
    const types = await compile({title: 'T', ...schema} as JSONSchema, 'T', {bannerComment: '', ...options})
    const lines = [...valid, ...invalid].map((value, i) => `export const v${i}: T = ${JSON.stringify(value)}`)
    const source = [...lines, types].join('\n')
    const compilerOptions: ts.CompilerOptions = {strict: true, noEmit: true, types: []}
    const host = ts.createCompilerHost(compilerOptions)
    const {readFile, fileExists} = host
    host.readFile = _ => (_ === 'values.ts' ? source : readFile.call(host, _))
    host.fileExists = _ => _ === 'values.ts' || fileExists.call(host, _)
    const program = ts.createProgram(['values.ts'], compilerOptions, host)
    const file = program.getSourceFile('values.ts')!
    const wrong = ts.getPreEmitDiagnostics(program, file).map(_ => file.getLineAndCharacterOfPosition(_.start!).line)
    expect([...new Set(wrong)]).toEqual(invalid.map((_, i) => valid.length + i))
  })
})
