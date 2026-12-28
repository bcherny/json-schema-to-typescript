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
const {type: _type, ...withoutType} = ifA({required: ['x']})
const CLOSED = {additionalProperties: false}

const text = {type: 'string'}
const address = {definitions: {Base: {title: 'Base', type: 'object', properties: {card: text, address: text}}}}
/** An object with one property, a number */
const numbered = (key: string) => ({type: 'object', properties: {[key]: {type: 'number'}}, required: [key]})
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
    'an if for a property that can have any string, which only says what holds without it',
    {
      type: 'object',
      properties: {name: {type: 'string'}},
      if: {properties: {name: {const: 'x'}}},
      then: {required: ['foo']},
    },
    [{foo: 1}, {name: 'y'}, {name: 'x', foo: 1}],
    [{}, {name: 1}],
  ],
  [
    'an if that tests two properties, which says what holds if one settles it',
    {
      type: 'object',
      properties: {a: {enum: [1, 2]}, b: {enum: [1, 2]}},
      required: ['a', 'b'],
      if: {properties: {a: {const: 1}, b: {const: 1}}},
      then: {required: ['foo']},
      else: {required: ['bar']},
    },
    [
      {a: 1, b: 1, foo: 1},
      {a: 1, b: 2, bar: 1},
      {a: 2, b: 2, bar: 1},
    ],
    [
      {a: 1, b: 2},
      {a: 2, b: 1},
      {a: 3, b: 1, foo: 1},
    ],
  ],
  [
    'an if for whether there is a property',
    {
      type: 'object',
      properties: {card: text, address: text},
      if: {required: ['card']},
      then: {required: ['address']},
      else: {properties: {address: false}},
    },
    [{}, {card: 'x', address: 'y'}],
    [{card: 'x'}, {address: 'y'}],
  ],
  [
    'an if with a pattern, a not or an anyOf, for values that the schema lists',
    {
      type: 'object',
      properties: {kind: {enum: ['a1', 'a2', 'b']}},
      required: ['kind'],
      allOf: [
        {if: {properties: {kind: {type: 'string', pattern: '^a'}}}, then: {required: ['foo']}},
        {if: {not: {properties: {kind: {const: 'a1'}}}}, then: {required: ['bar']}},
      ],
    },
    [
      {kind: 'a1', foo: 1},
      {kind: 'a2', foo: 1, bar: 1},
      {kind: 'b', bar: 1},
    ],
    [{kind: 'a1'}, {kind: 'a2', foo: 1}, {kind: 'b'}],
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
    'an if next to a $ref, whose target has one too, which is the one that counts',
    {
      type: 'object',
      properties: {
        one: {type: 'object', $ref: '#/definitions/a', if: {properties: {kind: {const: 'b'}}}, then: {required: ['x']}},
      },
      definitions: {a: ifA({required: ['foo']}, {}, {else: {required: ['bar']}})},
    },
    [{one: {kind: 'a', foo: 1}}, {one: {kind: 'b', bar: 1}}, {one: {kind: 'b', bar: 1, x: 1}}],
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
  [
    'an if next to a $ref and unevaluatedProperties, which still allows other keys',
    {
      $ref: '#/definitions/a',
      type: 'object',
      if: {properties: {kind: {const: 'b'}}},
      then: {properties: {x: text}},
      definitions: {
        a: {
          type: 'object',
          properties: {kind: {enum: ['a', 'b']}},
          required: ['kind'],
          unevaluatedProperties: false,
        },
      },
    },
    [{kind: 'a'}, {kind: 'b', x: 'x'}],
    [{kind: 'c'}],
  ],
  [
    'an if next to a $ref with a type, with additionalProperties: false as the option',
    {
      type: 'object',
      properties: {one: {$ref: '#/definitions/a', type: 'object', if: ifA({}).if, then: {required: ['x']}}},
      definitions: {a: {type: 'object', properties: {kind: {enum: ['a', 'b']}, x: text}, required: ['kind']}},
    },
    [{one: {kind: 'a', x: 'x'}}, {one: {kind: 'b'}}],
    [{one: {kind: 'c'}}, {one: {kind: 'b', other: 1}}],
    CLOSED,
  ],
  [
    'a then with a pattern that TypeScript has no type for',
    ifA({patternProperties: {'^x[0-9]+$': text}, required: ['y']}),
    [
      {kind: 'a', x1: 'x', y: 1},
      {kind: 'b', x1: 1},
    ],
    [{kind: 'a', x1: 'x'}],
  ],
  [
    'a then about the items of a list with minItems',
    ifA(
      {properties: {list: {type: 'array', items: {enum: ['p', 'q']}}}, required: ['list']},
      {list: {type: 'array', items: text, minItems: 1}},
    ),
    [{kind: 'a', list: ['p']}, {kind: 'b'}],
    [{kind: 'a'}, {kind: 'b', list: []}, {kind: 'b', list: [1]}],
  ],
  [
    'two ifs for the same value that say something of the same property',
    {
      ...ifA({properties: {x: {type: ['string', 'number']}}}),
      allOf: [{if: ifA({}).if, then: {properties: {x: {type: ['number', 'null']}}, required: ['x']}}],
    },
    [{kind: 'a', x: 1}, {kind: 'b'}],
    [{kind: 'a'}],
  ],
  [
    'an if in an allOf, with another schema for the same property',
    {allOf: [ifA({properties: {when: text}, required: ['when']}), {type: 'object', properties: {when: {tsType: '1'}}}]},
    [{kind: 'a', when: 1}, {kind: 'b'}],
    [{kind: 'a'}, {kind: 'b', when: 'x'}],
  ],
  [
    'a property only in the then that a pattern is for too',
    ifA(
      {properties: {'x-a': {type: ['string', 'number']}}},
      {},
      {patternProperties: {'^x-': {type: ['string', 'null']}}},
    ),
    [{kind: 'a', 'x-a': 'x'}, {kind: 'b'}],
    [
      {kind: 'a', 'x-a': 1},
      {kind: 'a', 'x-a': true},
    ],
  ],
  [
    'a then about a property of a base',
    {
      ...ifA({properties: {when: {type: ['string', 'number']}}, required: ['when']}),
      extends: {$ref: '#/definitions/Base'},
      definitions: {Base: {title: 'Base', type: 'object', properties: {when: {type: ['string', 'null']}}}},
    },
    [{kind: 'a', when: 'x'}, {kind: 'b'}],
    [{kind: 'b', when: 1}, {kind: 'c'}],
  ],
  [
    'an if in a base',
    {
      type: 'object',
      properties: {foo: text},
      extends: {$ref: '#/definitions/Base'},
      definitions: {Base: {title: 'Base', ...ifA({required: ['bar']})}},
    },
    [
      {kind: 'a', bar: 1},
      {kind: 'b', foo: 'x'},
    ],
    [{kind: 'c'}, {kind: 'b', foo: 1}],
  ],
  [
    'minItems and an if next to a $ref to a list',
    {
      type: 'object',
      properties: {list: {$ref: '#/definitions/list', minItems: 1, if: {maxItems: 1}, then: {items: {const: 'x'}}}},
      definitions: {list: {type: 'array', items: text}},
    },
    [{list: ['x']}, {list: ['y', 'z']}],
    [{list: []}, {list: [1]}],
  ],
  [
    'an if next to unevaluatedProperties and minProperties',
    ifA({properties: {foo: text}, required: ['foo']}, {}, {unevaluatedProperties: false, minProperties: 1}),
    [{kind: 'a', foo: 'x'}, {kind: 'b'}],
    [{kind: 'a'}, {kind: 'a', foo: 1}],
  ],
  [
    'a named then with an if of its own',
    {
      ...ifA({$ref: '#/definitions/Then'}, {size: {enum: [1, 2]}}),
      definitions: {
        Then: {
          title: 'Then',
          type: 'object',
          properties: {foo: text},
          required: ['foo'],
          if: {properties: {size: {const: 1}}},
          then: {required: ['bar']},
        },
      },
    },
    [
      {kind: 'a', foo: 'x', size: 2},
      {kind: 'a', foo: 'x', size: 1, bar: 1},
      {kind: 'b', size: 1},
    ],
    [
      {kind: 'a', size: 2},
      {kind: 'a', foo: 1, size: 2},
    ],
  ],
  [
    'a then about a property that formatTypes has a type for',
    ifA({properties: {when: {const: 'x'}}, required: ['when']}, {when: {type: 'string', format: 'date-time'}}),
    [{kind: 'a', when: 1}, {kind: 'b'}],
    [{kind: 'a'}, {kind: 'b', when: 'x'}],
    {formatTypes: {'date-time': 'number'}},
  ],
  [
    'an if about a nullable property',
    ifA(
      {required: ['x']},
      {kind: {enum: ['a', 'b', null]}},
      {if: {properties: {kind: {type: 'string', nullable: true}}}, else: {required: ['y']}},
    ),
    [
      {kind: 'a', x: 1},
      {kind: null, x: 1},
    ],
    [{kind: 'a'}, {kind: 'c', x: 1}],
  ],
  [
    'an if with the type any',
    ifA({required: ['x']}, {}, {if: {properties: {kind: {type: 'any'}}}, else: {required: ['y']}}),
    [{kind: 'a', x: 1}, {kind: 'b'}],
    [{kind: 'c'}],
  ],
  [
    'an if next to a $ref, where both say what a property is',
    {
      type: 'object',
      properties: {
        one: {$ref: '#/definitions/M', if: {properties: {k: {const: 'a'}}}, then: {properties: {x: {tsType: '1'}}}},
      },
      definitions: {M: {...ifA({properties: {x: text}, required: ['x']}, {k: {enum: ['a']}}), title: 'M'}},
    },
    [{one: {kind: 'a', k: 'a', x: 'x'}}, {one: {kind: 'b'}}],
    [{one: {kind: 'a'}}, {one: {kind: 'c'}}],
  ],
  [
    'an else that rules out a property which a default outside makes required',
    {
      allOf: [{$ref: '#/definitions/S'}],
      properties: {foo: {type: 'number', default: 1}},
      definitions: {S: {title: 'S', ...ifA({}, {}, {else: {properties: {foo: false}}})}},
    },
    [
      {kind: 'a', foo: 1},
      {kind: 'b', foo: 1},
    ],
    [{kind: 'c', foo: 1}],
    {removeOptionalIfDefaultExists: true},
  ],
  [
    'an if about a nullable property with an allOf',
    {
      ...ifA({required: ['x']}, {kind: {nullable: true, allOf: [{$ref: '#/definitions/Kind'}]}}),
      definitions: {Kind: {enum: ['a', 'b']}},
    },
    [{kind: 'a', x: 1}, {kind: 'b'}, {kind: null}],
    [{kind: 'a'}, {kind: 'c'}],
  ],
  [
    'a then about a property that another schema further out has a type for',
    {
      type: 'object',
      allOf: [
        {properties: {p: {type: 'array', items: {$ref: '#/definitions/S'}}}},
        {properties: {p: {type: 'array', items: {type: 'object', properties: {when: {tsType: '1'}}}}}},
      ],
      definitions: {S: ifA({properties: {when: text}, required: ['when']})},
    },
    [{p: [{kind: 'a', when: 1}, {kind: 'b'}]}],
    [{p: [{kind: 'a'}]}, {p: [{kind: 'b', when: 2}]}],
  ],
  [
    'an if next to a default that is not an object',
    {
      type: 'object',
      properties: {
        one: {...withoutType, default: false},
        two: {allOf: [{...withoutType, if: undefined, default: 1}], if: withoutType.if, then: withoutType.then},
      },
    },
    [{one: false}, {two: 1}, {one: {kind: 'a', x: 1}, two: {kind: 'b'}}],
    [{one: 'a'}, {two: {kind: 'c'}}],
  ],
  [
    'an if next to a default that is not an object, where only objects are allowed',
    {
      type: 'object',
      properties: {
        one: {...withoutType, allOf: [{default: 'x'}, {type: 'any'}]},
        two: {
          allOf: [{type: 'object'}, {...withoutType, if: undefined, default: 'x'}],
          if: withoutType.if,
          then: withoutType.then,
        },
      },
    },
    [{one: {kind: 'a', x: 1}}, {two: {kind: 'b'}}],
    [{one: {kind: 'a'}}, {two: {kind: 'a'}}, {one: 'x'}, {two: 'x'}],
  ],
  [
    'an if next to a type that allows anything',
    {
      type: 'object',
      properties: {
        one: {...withoutType, type: 'any'},
        two: {allOf: [{...withoutType, type: 'any'}], if: withoutType.if, then: withoutType.then},
      },
    },
    [{one: 'text'}, {one: {kind: 'b', other: 1}}, {two: 'text'}],
    [],
  ],
  [
    'an if about an object that has to be there',
    ifA(
      {},
      {card: {type: 'object', properties: {no: {type: 'number'}}, required: ['no']}},
      {
        if: {required: ['card']},
        then: {required: ['x']},
      },
    ),
    [{kind: 'a'}, {kind: 'a', card: {no: 1}, x: 1}],
    [
      {kind: 'a', card: {no: 1}},
      {kind: 'a', card: {}, x: 1},
    ],
  ],
  [
    `an if that tests a string for some values: ${CORE}#section-10.2.2`,
    {
      type: 'object',
      properties: {kind: text, x: text},
      required: ['kind'],
      additionalProperties: false,
      if: {properties: {kind: {const: 'a'}}},
      then: {properties: {x: false}},
      else: {required: ['x']},
    },
    // (TypeScript has no "any string but `a`", so the type also accepts `{kind: 'a', x: '1'}`)
    [{kind: 'a'}, {kind: 'b', x: '1'}],
    [{kind: 'b'}, {kind: 1, x: '1'}, {kind: 'a', x: 1}],
  ],
  [
    'an if that tests a string for some values, but says nothing of the others',
    {
      type: 'object',
      properties: {kind: text},
      if: {properties: {kind: {const: 'a'}}, required: ['kind']},
      then: {required: ['x']},
    },
    // (the type accepts `{kind: 'a'}` too, as above)
    [{}, {kind: 'a', x: 1}, {kind: 'b'}, {kind: 'b', x: 1}],
    [{kind: 1}],
  ],
  [
    `a then and an else that are closed: ${CORE}#section-10.3.2.3`,
    {
      type: 'object',
      if: {properties: {kind: {const: 'a'}}, required: ['kind']},
      then: {properties: {kind: {}, x: text}, ...CLOSED},
      else: {properties: {kind: {}, y: text}, ...CLOSED},
      properties: {kind: {enum: ['a', 'b']}},
    },
    [{}, {kind: 'a', x: '1'}, {kind: 'b', y: '1'}, {y: '1'}],
    [{kind: 'a', y: '1'}, {kind: 'b', x: '1'}, {kind: 'a', other: 1}, {kind: 'b', other: 1}, {x: '1'}],
  ],
  [
    'a then that is closed, while other objects can have more properties',
    ifA({properties: {kind: {}, x: text}, required: ['x'], ...CLOSED}),
    [
      {kind: 'a', x: '1'},
      {kind: 'b', x: 1, other: 1},
    ],
    [{kind: 'a'}, {kind: 'a', x: '1', other: 1}, {kind: 'c'}],
  ],
  [
    "a closed then in a schema with an anyOf, whose members have properties that it doesn't allow",
    ifA({properties: {kind: {}, x: text}, ...CLOSED}, {}, {anyOf: [{properties: {y: text}}, {properties: {z: text}}]}),
    [
      {kind: 'a', x: '1'},
      {kind: 'b', y: '1'},
    ],
    [
      {kind: 'a', y: '1'},
      {kind: 'b', y: 1, z: 1},
    ],
  ],
  [
    "a then with a closed base, which doesn't allow what the then adds",
    ifA({allOf: [{properties: {kind: {}, x: text}, ...CLOSED}], properties: {y: text, z: text}, required: ['y']}),
    [{kind: 'b', y: 1, z: 1}],
    [{kind: 'a', y: 1}, {kind: 'a'}, {kind: 'a', y: '1', z: '1'}],
  ],
  [
    'a closed then that lists a property, which a then about another property types',
    {
      ...ifA(
        {properties: {kind: {}, mode: {}, x: {}}, ...CLOSED},
        {mode: {enum: ['a', 'b']}},
        {required: ['kind', 'mode']},
      ),
      allOf: [{if: {properties: {mode: {const: 'a'}}}, then: {properties: {x: text}, required: ['x']}}],
    },
    [
      {kind: 'a', mode: 'a', x: '1'},
      {kind: 'a', mode: 'b', x: 1},
    ],
    [
      {kind: 'b', mode: 'a', x: 1},
      {kind: 'a', mode: 'a', x: 1},
      {kind: 'a', mode: 'b', y: 1},
    ],
  ],
  [
    'an if about any string beside one about listed values, which both type a property',
    {
      ...{type: 'object', properties: {kind: text, mode: {enum: ['a', 'b']}}, required: ['kind', 'mode']},
      allOf: [
        {if: {properties: {kind: {const: 'a'}}}, then: {}, else: {properties: {x: {type: 'number'}}}},
        {if: {properties: {mode: {const: 'a'}}}, then: {properties: {x: text}, required: ['x']}},
      ],
    },
    [{kind: 'a', mode: 'a', x: '1'}],
    [{kind: 'a', mode: 'a', x: 1}],
  ],
  [
    'an if about any string next to propertyNames, which rules out what the branches mention',
    {
      ...{type: 'object', propertyNames: {enum: ['kind', 'x']}, properties: {kind: text}, required: ['kind']},
      ...{if: {properties: {kind: {const: 'a'}}}, then: {required: ['x']}, else: {properties: {y: text}}},
    },
    [{kind: 'a', x: 1}, {kind: 'b'}],
    [
      {kind: 'a', x: 1, z: 1},
      {kind: 'b', y: '1'},
    ],
  ],
  [
    'a closed then for many values',
    ((kinds: string[]) => ({
      type: 'object',
      properties: {kind: {enum: ['z', ...kinds]}, ...Object.fromEntries(seven.map(_ => [_, text]))},
      required: ['kind'],
      if: {properties: {kind: {enum: kinds}}},
      then: {properties: {kind: {}, x: text}, ...CLOSED},
    }))(Array.from({length: 90}, (_, i) => `k${i}`)),
    [
      {kind: 'k0', x: '1'},
      {kind: 'z', o0: '1'},
    ],
    [{kind: 'k0', o0: '1'}],
  ],
  [
    'a closed then with patternProperties, which says less',
    ifA({properties: {kind: {}}, patternProperties: {'^x': text}, ...CLOSED}, {y: {}}),
    [
      {kind: 'a', x1: '1'},
      {kind: 'b', y: 1},
    ],
    [{kind: 'c'}],
  ],
  [
    'a then that rules out nothing but a property, for an if about a type',
    {
      type: 'object',
      properties: {a: {type: 'string', readOnly: true}, b: {type: 'integer'}},
      if: {properties: {a: {enum: ['x', 'y']}}, required: ['a']},
      then: {dependencies: {b: false}},
      else: {properties: {b: true}, ...CLOSED, patternProperties: {'^a': true}},
    },
    [{}, {b: 1}, {a: 'x'}, {a: 'z', b: 1}],
    [{a: 1}],
    {readonlyKeyword: true},
  ],
  [
    'an if that tests a string for some values, where null meets it as well',
    {
      type: 'object',
      properties: {kind: {type: ['string', 'null']}},
      required: ['kind'],
      if: {properties: {kind: {type: 'string', enum: ['a'], nullable: true}}},
      then: {required: ['x']},
      else: {required: ['y']},
    },
    [
      {kind: 'a', x: 1},
      {kind: 'b', y: 1},
      {kind: null, x: 1},
    ],
    [{kind: 1, x: 1}],
  ],
  [
    'a then about an object that others leave open, or that only a member of a oneOf has',
    ifA(
      {
        properties: {
          x: {type: 'object', properties: {deep: {type: 'object', properties: {foo: text}}}},
          y: {type: 'object', properties: {foo: {const: 1}}},
        },
      },
      {x: {type: 'object', properties: {deep: {description: 'Options'}}}},
      {oneOf: [{properties: {on: {const: true}, y: {type: 'object', properties: numbers}}}, {required: ['z']}]},
    ),
    [
      {kind: 'a', z: 1, x: {deep: {foo: '1', other: 1}}},
      {kind: 'a', z: 1, y: {foo: 1, other: 1}},
    ],
    [{kind: 'c', z: 1}],
  ],
  [
    'a closed then next to minProperties',
    {
      type: 'object',
      minProperties: 1,
      properties: {kind: {enum: ['a', 'b']}},
      if: {properties: {kind: {const: 'a'}}, required: ['kind']},
      then: {properties: {kind: {}, x: text}, ...CLOSED},
    },
    [{other: 1}, {kind: 'a'}, {kind: 'a', x: '1'}, {kind: 'b', other: 1}],
    [{kind: 'a', x: 1}, {kind: 'c'}],
  ],
  [
    'a closed then next to propertyNames',
    {
      type: 'object',
      propertyNames: {enum: ['kind', 'x', 'y']},
      properties: {kind: {enum: ['a', 'b']}},
      if: {properties: {kind: {const: 'a'}}, required: ['kind']},
      then: {properties: {kind: {}, x: text}, ...CLOSED},
    },
    [{y: 1}, {kind: 'a'}, {kind: 'b', x: 1}],
    [{other: 1}, {kind: 'b', other: 1}, {kind: 'c'}],
  ],
  [
    'many closed thens that also rule out a property themselves',
    ((kinds: string[]) => ({
      type: 'object',
      properties: {kind: {enum: kinds}, ...Object.fromEntries(kinds.map(_ => [`p_${_}`, text]))},
      required: ['kind'],
      allOf: kinds.map((_, i) => ({
        if: {properties: {kind: {const: _}}},
        then: {properties: {kind: {}, [`p_${_}`]: text, [`p_k${i + 1}`]: false}, ...CLOSED},
      })),
    }))(Array.from({length: 30}, (_, i) => `k${i}`)),
    [{kind: 'k0', p_k0: '1'}],
    [{kind: 'k0', p_k0: '1', p_k1: '1'}],
  ],
  [
    "a then that says more of a property, but with a type that TypeScript can't put together with the other",
    ifA({properties: {x: {type: 'string', format: 'date'}, y: {enum: ['1', 2]}}}, {x: text, y: {type: 'array'}}),
    [
      {kind: 'a', x: '2020-01-01'},
      {kind: 'b', y: []},
    ],
    [{kind: 'b', x: 1}],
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

suite('if, then and else', () => {
  const compileWith = (schema: object, options: Partial<Options> = {}) =>
    compile({title: 'T', ...schema} as JSONSchema, 'T', {bannerComment: '', ...options})

  test('a readOnly property that a then requires stays readonly', async () => {
    const x = {type: 'string', readOnly: true}
    const options = {readonlyKeyword: true}
    const all = [
      ifA({required: ['x']}, {x}),
      ifA({required: ['x']}, {x: {...x, type: ['object', 'string'], properties: numbers}}),
      ifA({required: ['x']}, {}, {anyOf: [{properties: {x}}, {properties: {x, y: text}}]}),
    ]
    for (const schema of all) {
      expect((await compileWith(schema, options)).replace(/readonly x/g, '')).not.toMatch(/\bx\??:/)
    }
  })

  test('unions of listed values stay, if those for a plain string make too many combinations', async () => {
    const chainOf = (length: number) =>
      Array.from({length}, (_, i) => i).reduceRight<object>(
        (rest, i) => ({if: {properties: {name: {const: `n${i}`}}}, then: numbered(`y${i}`), else: rest}),
        numbered('z'),
      )
    const M = {type: 'object', properties: {name: text}, required: ['name'], ...chainOf(60)}
    for (const allOf of [[chainOf(60)], [M], [{$ref: '#/definitions/M'}]]) {
      const types = await compileWith(ifA({required: ['x']}, {name: text}, {allOf, definitions: {M}}))
      expect(types).toContain('kind: "a";')
      expect(types).toContain('x: unknown;')
    }
    const kinds = Array.from({length: 51}, (_, i) => `k${i}`)
    const types = await compileWith({
      ...{type: 'object', properties: {kind: {enum: kinds}, name: text}, required: ['kind', 'name']},
      allOf: [...kinds.map(_ => ({if: {properties: {kind: {const: _}}}, then: {required: [`x-${_}`]}})), chainOf(1)],
    })
    expect(types).toContain('"x-k50": unknown;')
  })

  test('a schema with too many combinations gets the members that it has without the closed and narrower ones', async () => {
    const kinds = seven.concat('p', 'q', 'r', 's', 't')
    const ifs = (key: string) =>
      kinds.slice(1).map(_ => ({
        if: {properties: {[key]: {const: _}}},
        then: {properties: {[`unit-${key}`]: {enum: ['kg', 'g']}}, required: [`unit-${key}`]},
      }))
    const properties = {a: {enum: kinds}, b: {enum: kinds}, 'unit-a': text, 'unit-b': text}
    const schema = {type: 'object', properties, required: ['a', 'b'], allOf: [...ifs('a'), ...ifs('b')]}
    expect(await compileWith(schema)).toContain('"unit-a": string;')
  })

  test('a definition keeps its union where a schema that uses it has too many', async () => {
    const Step = {
      title: 'Step',
      type: 'object',
      properties: {type: text},
      required: ['type'],
      if: {properties: {type: {const: 'run'}}},
      then: numbered('y'),
      else: numbered('z'),
    }
    const own = seven.map(_ => ({if: {properties: {[_]: {const: 1}}}, then: {required: [`x-${_}`]}}))
    const properties = Object.fromEntries(seven.map(_ => [_, {enum: [1, 2]}]))
    const many = {type: 'object', properties, required: seven, allOf: [{$ref: '#/definitions/Step'}, ...own]}
    const s = {$ref: '#/definitions/Step'}
    const types = await compileWith({type: 'object', properties: {s, many}, definitions: {Step}})
    expect(types).toContain('type: "run";')
  })

  test('an if about any string gives no union if the else adds nothing', async () => {
    const schema = {
      ...{type: 'object', properties: {kind: text, x: text}, required: ['kind']},
      ...{if: {properties: {kind: {const: 'a'}}}, then: {required: ['x']}, else: {required: ['kind']}},
    }
    expect(await compileWith(schema)).toContain('export interface T {')
  })

  test('a nested if keeps its types where the schema around it types other properties', async () => {
    const step = ifA({properties: {x: text}, required: ['x']})
    for (const others of [{patternProperties: {'^x-': text}}, {additionalProperties: text}]) {
      const schema = {type: 'object', properties: {step}, ...others, anyOf: [numbered('p'), numbered('q')]}
      expect(await compileWith(schema)).toContain('x: string;')
    }
  })

  test('a declared property that a then mentions keeps the types in it', async () => {
    const X = ifA({properties: {foo: text}, required: ['foo']})
    const allOf = [{if: {properties: {k: {const: 1}}}, then: {properties: {x: {required: ['bar']}}}}]
    const schema = {type: 'object', properties: {k: {enum: [1, 2]}, x: X}, allOf}
    expect(await compileWith(schema)).toContain('foo: string;')
  })

  test('a readOnly property stays readonly where a closed then lists it', async () => {
    const x = {type: 'string', readOnly: true}
    const ifM = {if: {properties: {m: {const: 'p'}}}, then: {properties: {kind: {}, m: {}, x}, ...CLOSED}}
    const schema = {...ifA({properties: {x}}, {m: {enum: ['p', 'q']}}, {required: ['kind', 'm']}), allOf: [ifM]}
    const both = {allOf: [schema, {type: 'object', properties: {x}}]}
    for (const one of [schema, both]) {
      expect((await compileWith(one, {readonlyKeyword: true})).replace(/readonly x/g, '')).not.toMatch(/\bx\??:/)
    }
  })

  test('a property that only a closed then lists is no any with unknownAny: false', async () => {
    const schema = ifA({properties: {kind: {}, x: {}}, ...CLOSED})
    expect(await compileWith(schema, {unknownAny: false})).toContain('x?: {} | null;')
  })

  test('nested objects are written once', async () => {
    const nest = (depth: number): object =>
      depth ? ifA({required: ['child']}, {child: nest(depth - 1)}) : {type: 'object', properties: numbers}
    expect((await compileWith(nest(6))).match(/foo\?/g)).toHaveLength(1)
  })

  test('an object that an if tests for is written once', async () => {
    const nest = (depth: number): object => ({
      type: 'object',
      properties: depth ? {child: nest(depth - 1), a: text} : numbers,
      ...(depth && {if: {required: ['child']}, then: {required: ['a']}}),
    })
    expect((await compileWith(nest(6))).match(/foo\?/g)).toHaveLength(1)
  })

  test('a $ref into an if that is left out leads to the same types as elsewhere', async () => {
    const $ref = '#/definitions/F'
    const types = await compileWith({
      definitions: {F: {type: 'object', properties: numbers}},
      type: 'object',
      properties: {
        p: {$ref, type: 'object', if: {required: ['foo']}, then: {properties: {z: {$ref, properties: {n: text}}}}},
        r: {$ref: '#/properties/p/then'},
      },
    })
    expect(types).toContain('export interface F {')
    expect(types).toContain('z?: F & {')
  })

  test('a definition keeps its union where others use it', async () => {
    const kinds = seven.concat('p', 'q', 'r', 's')
    const Base = {
      title: 'Base',
      type: 'object',
      properties: {kind: {enum: kinds}},
      required: ['kind'],
      allOf: kinds.map(_ => ({if: {properties: {kind: {const: _}}}, then: {required: [`x-${_}`]}})),
    }
    const oneOf = kinds.map(_ => ({properties: {[_]: text}, required: [_]}))
    const types = await compileWith({
      definitions: {Base},
      type: 'object',
      properties: {base: {$ref: '#/definitions/Base'}, one: {allOf: [{$ref: '#/definitions/Base'}], oneOf}},
    })
    expect(types.match(/'?"?x-o1/g)).toHaveLength(1)
  })

  test("many kinds that rule out each other's properties don't make a list of all for each", async () => {
    const kinds = Array.from({length: 100}, (_, i) => `k${i}`)
    const allOf = kinds.map(_ => ({
      if: {properties: {kind: {const: _}}},
      then: {required: [`x-${_}`]},
      else: {properties: {[`x-${_}`]: false}},
    }))
    const types = await compileWith({type: 'object', properties: {kind: {enum: kinds}}, required: ['kind'], allOf})
    expect(types.split('\n').length).toBeLessThan(1000)
  })

  test('a property that is required keeps its type with unknownAny: false', async () => {
    const schema = ifA({required: ['x']}, {}, {allOf: [{type: ['object', 'null'], properties: {x: {type: 'boolean'}}}]})
    expect(await compileWith(schema, {unknownAny: false})).not.toContain('x: any')
  })

  test('a definition and a copy of it have the same type', async () => {
    const Pet = {title: 'Pet', ...ifA({properties: {bark: {type: 'number'}}})}
    const types = await compileWith({
      type: 'object',
      properties: {
        a: {$ref: '#/definitions/Pet', minProperties: 1},
        b: {$ref: '#/definitions/Pet', properties: {owner: text}},
      },
      definitions: {Pet},
    })
    expect(types).toContain('a?: Pet;')
    expect(types.match(/^export (type|interface)/gm)).toHaveLength(2)
  })

  test('unions of dependentRequired count for the limit', async () => {
    const kinds = Array.from({length: 100}, (_, i) => `k${i}`)
    const allOf = kinds.map(_ => ({if: {properties: {kind: {const: _}}}, then: {required: [`x-${_}`]}}))
    const schema = {type: 'object', properties: {kind: {enum: kinds}}, required: ['kind'], allOf}
    expect(await compileWith(schema)).toContain('x-k1"')
    expect(await compileWith({...schema, dependentRequired: {a: ['b'], c: ['d']}})).not.toContain('x-k1"')
    // (these become no unions: there are too many together, or what they need is required anyway)
    const lists = [
      {a: ['b'], c: ['d'], e: ['f']},
      {g: ['h'], i: ['j'], k: ['l']},
    ]
    const members = lists.map(dependentRequired => ({type: 'object', dependentRequired}))
    expect(await compileWith({...schema, allOf: [...allOf, ...members]})).toContain('x-k1"')
    const given = {required: ['kind', 'b', 'd'], dependentRequired: {a: ['b'], c: ['d']}}
    expect(await compileWith({...schema, ...given})).toContain('x-k1"')
  })

  test('members of a long oneOf keep their unions next to a dependentRequired', async () => {
    const oneOf = Array.from({length: 60}, (_, i) => ifA({required: ['x']}, {[`p${i}`]: text}))
    const types = await compileWith({type: 'object', dependentRequired: {card: ['address']}, oneOf})
    expect(types.match(/\bx: /g)).toHaveLength(60)
  })

  test('a property that is required can not be undefined, whatever its type is', async () => {
    const schema = ifA({required: ['x']}, {x: {type: 'object', properties: {deep: text}}})
    const types = await compileWith(schema)
    expect(types).toContain('x: {} | null;')
  })

  test('a closed member for other values says what only the tested ones have', async () => {
    const command = {properties: {type: {}, command: text}, required: ['command'], ...CLOSED}
    const types = await compileWith({
      type: 'object',
      properties: {type: text},
      required: ['type'],
      if: {properties: {type: {const: 'run'}}},
      then: command,
      else: {properties: {type: {}, config: text}, ...CLOSED},
    })
    // (else `if (step.type === 'run') step.command` is an error, as `type: string` fits 'run' too)
    expect(types).toContain('command?: never;')
  })

  test('all named types keep their union in a long oneOf', async () => {
    const names = Array.from({length: 30}, (_, i) => `D${i}`)
    const definition = {
      type: 'object',
      properties: {kind: text},
      required: ['kind'],
      if: {properties: {kind: {const: 'a'}}},
    }
    const types = await compileWith({
      ...ifA({required: ['z']}),
      definitions: Object.fromEntries(
        names.map(_ => [_, {...definition, then: {required: [`x${_}`]}, else: {required: [`y${_}`]}}]),
      ),
      oneOf: names.map(_ => ({$ref: `#/definitions/${_}`})),
    })
    expect(types.match(/^export type D/gm)).toHaveLength(30)
  })

  test('a then that adds nothing leaves the interface as it is', async () => {
    const schema = ifA({minProperties: 2, not: {required: ['foo']}}, {foo: false})
    expect(await compileWith(schema)).toContain('export interface T {')
  })
})
