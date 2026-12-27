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

/** An object for which more holds if its `kind` is `a` */
const ifA = (then: object, properties: object = {}, rest: object = {}) => ({
  type: 'object',
  properties: {kind: {enum: ['a', 'b']}, ...properties},
  required: ['kind'],
  if: {properties: {kind: {const: 'a'}}},
  then,
  ...rest,
})
const CLOSED = {additionalProperties: false}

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
  [
    `if, then and else, for one property: ${CORE}#section-10.2.2`,
    {
      type: 'object',
      properties: {kind: {enum: ['a', 'b', 'c']}, foo: {}},
      if: {properties: {kind: {const: 'a'}}, required: ['kind']},
      then: {properties: {foo: {type: 'number'}}, required: ['foo']},
      else: {properties: {foo: {type: 'string'}}},
    },
    [{kind: 'a', foo: 1}, {kind: 'b'}, {kind: 'c', foo: 'x', other: 1}, {}, {foo: 'x'}],
    [{kind: 'a'}, {kind: 'a', foo: 'x'}, {kind: 'b', foo: 1}, {foo: 1}, {kind: 'd'}],
  ],
  [
    "an if that doesn't require the property, which holds without it",
    {
      type: 'object',
      properties: {kind: {enum: ['a', 'b']}, foo: {type: 'number'}},
      if: {properties: {kind: {const: 'a'}}},
      then: {required: ['foo']},
    },
    [{foo: 1}, {kind: 'a', foo: 1}, {kind: 'b'}],
    [{}, {kind: 'a'}],
  ],
  [
    'several ifs in an allOf, of a closed object',
    {
      type: 'object',
      properties: {...numbers, kind: {type: 'string', enum: ['foo', 'bar', 'baz']}},
      required: ['kind'],
      additionalProperties: false,
      allOf: [
        {if: {properties: {kind: {const: 'foo'}}}, then: {required: ['foo']}},
        {if: {properties: {kind: {enum: ['foo', 'bar']}}}, then: {required: ['bar']}},
      ],
    },
    [{kind: 'foo', foo: 1, bar: 2}, {kind: 'bar', bar: 1}, {kind: 'baz'}],
    [{kind: 'foo', foo: 1}, {kind: 'foo', bar: 1}, {kind: 'bar', foo: 1}, {kind: 'baz', other: 1}, {bar: 1}],
  ],
  [
    'an else with the next if',
    {
      type: 'object',
      properties: {kind: {enum: ['a', 'b', 'c']}},
      required: ['kind'],
      if: {properties: {kind: {const: 'a'}}},
      then: {required: ['foo']},
      else: {if: {properties: {kind: {const: 'b'}}}, then: {required: ['bar']}, else: false},
    },
    [
      {kind: 'a', foo: 1},
      {kind: 'b', bar: 1},
    ],
    [{kind: 'a', bar: 1}, {kind: 'b', foo: 1}, {kind: 'c'}],
  ],
  [
    'an if for true or false, and one for null',
    {
      type: 'object',
      properties: {on: {type: 'boolean'}, by: {enum: [null, 'x']}},
      required: ['on', 'by'],
      allOf: [
        {if: {properties: {on: {const: true}}}, then: {required: ['foo']}},
        {if: {properties: {by: {const: null}}}, else: {required: ['bar']}},
      ],
    },
    [
      {on: true, by: null, foo: 1},
      {on: false, by: null},
      {on: false, by: 'x', bar: 1},
    ],
    [
      {on: true, by: null},
      {on: false, by: 'x'},
      {on: true, by: 'x', bar: 1},
    ],
  ],
  [
    'an if for a property that can have any string, or that tests more than one, which says nothing',
    {
      type: 'object',
      properties: {name: {type: 'string'}, a: {enum: [1, 2]}, b: {enum: [1, 2]}},
      allOf: [
        {if: {properties: {name: {const: 'x'}}}, then: {required: ['foo']}},
        {if: {properties: {a: {const: 1}, b: {const: 1}}}, then: {required: ['foo']}},
      ],
    },
    [{}, {name: 'y'}, {name: 'x', foo: 1}, {a: 1, b: 2}],
    [{name: 1}],
  ],
  [
    'an if in an object that is null or has other types',
    {
      type: ['object', 'null'],
      properties: {kind: {enum: ['a', 'b']}},
      required: ['kind'],
      if: {type: 'object', properties: {kind: {const: 'a'}}},
      then: {required: ['foo']},
    },
    [null, {kind: 'a', foo: 1}, {kind: 'b'}],
    [1, {kind: 'c'}],
  ],
  [
    'an if next to unevaluatedProperties',
    {
      type: 'object',
      properties: {kind: {enum: ['a', 'b']}},
      required: ['kind'],
      if: {properties: {kind: {const: 'a'}}},
      then: {properties: {foo: {type: 'number'}}, required: ['foo']},
      unevaluatedProperties: false,
    },
    [{kind: 'a', foo: 1}, {kind: 'b'}],
    [{kind: 'a'}, {kind: 'a', foo: 'x'}],
  ],
  [
    'an if about a part of a closed object, which stays closed',
    {
      type: 'object',
      properties: {
        kind: {enum: ['a', 'b']},
        foo: {type: 'object', properties: {bar: {type: 'number'}}, additionalProperties: false},
      },
      if: {properties: {kind: {const: 'a'}}, required: ['kind']},
      then: {properties: {foo: {type: 'object', required: ['bar']}}, required: ['foo']},
    },
    [{kind: 'a', foo: {bar: 1}}, {kind: 'b'}],
    [{kind: 'a'}, {kind: 'b', foo: {other: 1}}, {kind: 'a', foo: {bar: 1, other: 1}}],
  ],
  [
    'a then that is a definition or an anyOf, of a closed object',
    {
      ...ifA({anyOf: [{required: ['x']}, {required: ['y']}]}, {x: {type: 'string'}, y: {}}, CLOSED),
      allOf: [{if: {properties: {kind: {const: 'b'}}}, then: {$ref: '#/definitions/b'}}],
      definitions: {b: {properties: {y: {type: 'string'}}, required: ['y']}},
    },
    [
      {kind: 'a', x: '1'},
      {kind: 'b', y: '1'},
    ],
    [{kind: 'a', x: '1', other: 1}, {kind: 'b', y: '1', other: 1}, {kind: 'b'}, {kind: 'b', y: 1}],
  ],
  [
    'a then that says nothing about the type, with additionalProperties: false as the option',
    {
      ...ifA({type: 'object', minProperties: 2}, {x: {type: 'object', properties: numbers}}),
      allOf: [{if: {properties: {kind: {const: 'a'}}}, then: {properties: {x: {type: 'object'}}, required: ['x']}}],
    },
    [{kind: 'a', x: {foo: 1}}, {kind: 'b'}],
    [{kind: 'a'}, {kind: 'b', x: {other: 1}}],
    CLOSED,
  ],
  [
    'a then about a property with a tsType, or with a type from its default',
    ifA(
      {properties: {when: {type: 'string', minLength: 1}, size: {default: 1}}, required: ['when', 'size']},
      {when: {tsType: '1 | 2'}, size: {type: ['number', 'null']}},
    ),
    [{kind: 'a', when: 1, size: null}, {kind: 'b'}],
    [
      {kind: 'a', when: 1},
      {kind: 'a', size: 1},
      {kind: 'b', when: 'x'},
    ],
  ],
  [
    'an if next to a $ref, whose target has one too',
    {
      type: 'object',
      properties: {
        one: {type: 'object', $ref: '#/definitions/a', if: {properties: {kind: {const: 'b'}}}, then: {required: ['x']}},
      },
      definitions: {a: ifA({required: ['foo']}, {}, {else: {required: ['bar']}})},
    },
    [{one: {kind: 'a', foo: 1}}, {one: {kind: 'b', bar: 1, x: 1}}],
    [{one: {kind: 'a', bar: 1}}, {one: {kind: 'b', foo: 1}}],
  ],
  [
    'an if in a schema that is for lists too',
    {...ifA({required: ['x']}, {}, {items: {type: 'string'}}), type: undefined},
    [['x'], {kind: 'a', x: 1}, {kind: 'b'}],
    [{kind: 'c'}],
  ],
  [
    'an if in an object where propertyNames list the keys',
    ifA({required: ['x']}, {}, {propertyNames: {enum: ['kind', 'x']}}),
    [{kind: 'a', x: 1}, {kind: 'b'}],
    [{kind: 'b', other: 1}],
  ],
  [
    'an if that tests a schema which leads to itself',
    {
      ...ifA({required: ['x']}, {}, {if: {properties: {kind: {$ref: '#/definitions/value'}}}}),
      definitions: {value: {anyOf: [{const: 'a'}, {$ref: '#/definitions/value'}]}},
    },
    [{kind: 'a', x: 1}, {kind: 'b'}],
    [{kind: 'c'}],
  ],
  [
    'a then that leads back to the schema',
    {
      ...ifA({$ref: '#/definitions/dog'}),
      definitions: {dog: {allOf: [{$ref: '#'}, {properties: {bark: {type: 'string'}}}]}},
    },
    [{kind: 'a', bark: 'x'}, {kind: 'b'}],
    [{kind: 'c'}],
  ],
  [
    'ifs in many members of a oneOf',
    {
      oneOf: [1, 2, 3, 4, 5, 6, 7, 8].map(n =>
        ifA({required: ['x']}, {n: {const: n}}, {required: ['kind', 'n'], title: `N${n}`}),
      ),
    },
    [
      {n: 1, kind: 'a', x: 1},
      {n: 8, kind: 'b'},
    ],
    [
      {n: 1, kind: 'a'},
      {n: 9, kind: 'b'},
    ],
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
