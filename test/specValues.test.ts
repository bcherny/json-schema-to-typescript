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
const DRAFT_3 = 'https://datatracker.ietf.org/doc/html/draft-zyp-json-schema-03'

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
/** An object that has only these */
const closed = (properties: object, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
/** An object with one property, a number */
const numbered = (key: string) => ({type: 'object', properties: {[key]: {type: 'number'}}, required: [key]})
const seven = [0, 1, 2, 3, 4, 5, 6].map(_ => `o${_}`)

const CASES: [name: string, schema: object, valid: unknown[], invalid: unknown[], options?: Partial<Options>][] = [
  [
    `oneOf of required properties: ${CORE}#section-10.2.1.3`,
    {type: 'object', properties: {foo: text, bar: text}, oneOf: [{required: ['foo']}, {required: ['bar']}]},
    [{foo: 'a'}, {bar: 'b'}, {foo: 'a', other: 1}],
    [{}, {foo: 'a', bar: 'b'}],
  ],
  [
    'oneOf where an object with the properties of both is valid for one',
    {
      type: 'object',
      oneOf: [
        {properties: {foo: text}, required: ['foo']},
        {properties: {bar: text}, required: ['bar']},
      ],
    },
    [{foo: 'a'}, {bar: 'b'}, {foo: 'a', bar: 1}, {foo: 1, bar: 'b'}],
    [{}, {foo: 1}],
  ],
  [
    'oneOf where a property has the same type around it',
    {
      type: 'object',
      properties: {foo: text, bar: {enum: ['a', 'b']}},
      oneOf: [{required: ['foo']}, {type: 'object', properties: {bar: text}, required: ['bar']}],
    },
    [{foo: 'a'}, {bar: 'b'}],
    [{}, {foo: 'a', bar: 'b'}],
  ],
  [
    'oneOf of closed objects',
    {oneOf: [closed({path: text}, ['path']), closed({git: text, ref: text}, ['git'])]},
    [{path: 'a'}, {git: 'b'}, {git: 'b', ref: 'c'}],
    [{path: 'a', git: 'b'}, {path: 'a', ref: 'c'}, {ref: 'c'}],
  ],
  [
    `anyOf of closed objects: ${CORE}#section-10.2.1.2`,
    {anyOf: [closed({path: text}, ['path']), closed({git: text, ref: text}, ['git'])]},
    [{path: 'a'}, {git: 'b'}, {git: 'b', ref: 'c'}],
    [
      {path: 'a', git: 'b'},
      {path: 'a', ref: 'c'},
    ],
  ],
  [
    'anyOf of open objects',
    {type: 'object', anyOf: [{required: ['foo']}, {required: ['bar']}]},
    [{foo: 1}, {bar: 1}, {foo: 1, bar: 1}],
    [{}],
  ],
  [
    'anyOf of objects that only an option closes',
    {
      anyOf: [
        {type: 'object', properties: {foo: text}},
        {type: 'object', properties: {bar: text}},
      ],
    },
    [{foo: 'a'}, {bar: 'b'}, {foo: 'a', bar: 'b'}],
    [{other: 1}],
    CLOSED,
  ],
  [
    'oneOf with a default for a property of another member',
    {
      type: 'object',
      properties: {foo: text, bar: {type: 'string', default: 'b'}},
      oneOf: [{required: ['foo']}, {required: ['bar']}],
    },
    [{foo: 'a', bar: 'b'}],
    [],
    {removeOptionalIfDefaultExists: true},
  ],
  [
    'oneOf with a member that also has a base in allOf',
    {
      definitions: {Base: {title: 'Base', type: 'object', properties: {id: text}, required: ['id']}},
      type: 'object',
      properties: {card: text, cash: text},
      oneOf: [
        {allOf: [{$ref: '#/definitions/Base'}], required: ['card'], properties: {cash: false}},
        {required: ['cash']},
      ],
    },
    [{id: 'a', card: 'b'}, {cash: 'a'}],
    [{card: 'b'}, {id: 'a'}],
  ],
  [
    'oneOf of closed objects with defaults',
    {
      oneOf: ['foo', 'bar'].map(_ => ({
        type: 'object',
        properties: {[_]: text},
        required: [_],
        additionalProperties: false,
        default: {[_]: ''},
      })),
    },
    [{foo: 'a'}, {bar: 'b'}],
    [{foo: 'a', bar: 'b'}],
  ],
  [
    'oneOf with a member that allows more properties by a $ref beside its unevaluatedProperties',
    {
      definitions: {Base: {type: 'object', additionalProperties: true}},
      oneOf: [
        {
          $ref: '#/definitions/Base',
          type: 'object',
          properties: {foo: text},
          required: ['foo'],
          unevaluatedProperties: false,
        },
        closed({bar: text}, ['bar']),
      ],
    },
    [{foo: 'a'}, {foo: 'a', bar: 'b'}, {bar: 'b'}],
    [],
  ],
  [
    'closed objects in an anyOf that is a member of a oneOf',
    {
      type: 'object',
      oneOf: [
        {anyOf: [closed({foo: text}, ['foo']), {properties: {bar: text}, additionalProperties: false}]},
        {type: 'object', required: ['baz']},
      ],
    },
    [{foo: 'a'}, {bar: 'b'}, {baz: 1}],
    [{foo: 'a', bar: 'b'}],
  ],
  [
    'oneOf of required properties, whose types a schema that can be null has',
    {
      type: ['object', 'null'],
      properties: {foo: text, bar: text},
      oneOf: [
        {type: 'object', required: ['foo']},
        {type: 'object', required: ['bar']},
      ],
    },
    [{foo: 'a'}, {bar: 'b'}],
    [{foo: 1}, {foo: 'a', bar: 'b'}, {}],
  ],
  [
    'oneOf of required properties of an object closed by unevaluatedProperties',
    {
      type: 'object',
      properties: {foo: text, bar: text},
      unevaluatedProperties: false,
      oneOf: [{required: ['foo']}, {required: ['bar']}],
    },
    [{foo: 'a'}, {bar: 'b'}],
    [
      {foo: 'a', bar: 'b'},
      {foo: 'a', other: 1},
    ],
  ],
  [
    'oneOf of closed objects that have all their properties by minProperties',
    {
      oneOf: [
        {type: 'object', properties: {foo: text}, minProperties: 1, additionalProperties: false},
        {type: 'object', properties: {bar: text}, minProperties: 1, additionalProperties: false},
      ],
    },
    [{foo: 'a'}, {bar: 'b'}],
    [{}, {foo: 'a', bar: 'b'}],
  ],
  [
    'closed objects without a type in an anyOf, next to a $ref to a schema that can be null',
    {
      definitions: {
        Base: {type: ['object', 'null'], properties: {id: text}},
        Foo: {properties: {foo: text}, required: ['foo'], additionalProperties: false},
        Bar: {properties: {bar: text}, required: ['bar'], additionalProperties: false},
      },
      $ref: '#/definitions/Base',
      anyOf: [{$ref: '#/definitions/Foo'}, {$ref: '#/definitions/Bar'}],
    },
    [null, {foo: 'a'}, {bar: 'b'}],
    [{foo: 1}, {foo: 'a', bar: 'b'}],
  ],
  [
    'oneOf of required properties, one with the type of additionalProperties, used in two places',
    {
      type: 'object',
      definitions: {
        Source: {
          type: 'object',
          properties: {foo: text},
          additionalProperties: {type: 'number'},
          oneOf: [{required: ['foo', 'bar']}, {required: ['baz']}],
        },
      },
      properties: {one: {$ref: '#/definitions/Source'}, two: {$ref: '#/definitions/Source', minProperties: 1}},
    },
    [{one: {foo: 'a', bar: 1}, two: {foo: 'a', bar: 1}}],
    [{one: {foo: 'a', bar: 'b'}}, {two: {foo: 'a', bar: 'b'}}],
  ],
  [
    'closed objects in a oneOf, with a type of any for a property of all',
    {
      type: 'object',
      properties: {kind: {type: 'string', format: 'date'}},
      oneOf: [closed({kind: {const: 'x'}, foo: text}, ['foo']), closed({kind: {const: 'y'}, bar: text}, ['bar'])],
    },
    [{kind: 'x', foo: 'a'}, {bar: 'b'}],
    [
      {kind: 1, foo: 'a'},
      {kind: 'y', foo: 'a'},
    ],
    {formatTypes: {date: 'any'}},
  ],
  [
    'oneOf of the same properties, each required in one',
    {
      oneOf: [
        {type: 'object', properties: {foo: text, bar: text}, required: ['foo']},
        {type: 'object', properties: {foo: text, bar: text}, required: ['bar']},
      ],
    },
    [{foo: 'a'}, {bar: 'b'}, {foo: 'a', other: 1}],
    [{foo: 'a', bar: 'b'}, {foo: 1}, {}],
  ],
  [
    'oneOf of members that an option closes, one of which can be null',
    {
      oneOf: [
        {type: ['object', 'null'], properties: {foo: text}, required: ['foo']},
        {type: 'object', properties: {foo: text, bar: text}, required: ['bar']},
      ],
    },
    [null, {foo: 'a'}, {bar: 'b'}, {foo: 'a', bar: 'b'}],
    [{}, {bar: 'b', other: 1}],
    CLOSED,
  ],
  [
    'oneOf of required properties, with an option that has a default filled in',
    {
      definitions: {Source: {type: 'object', oneOf: [{required: ['foo']}, {required: ['bar']}]}},
      type: 'object',
      extends: {$ref: '#/definitions/Source'},
      properties: {bar: {type: 'string', default: 'x'}},
    },
    [{foo: 'a', bar: 'x'}, {bar: 'b'}],
    [{foo: 'a', bar: 1}],
    {removeOptionalIfDefaultExists: true},
  ],
  [
    'oneOf with a member that allows anything in a union of its own',
    {
      oneOf: [
        {type: 'object', required: ['foo'], anyOf: [{minProperties: 1}, {maxProperties: 3}]},
        {type: 'object', required: ['bar']},
      ],
    },
    [{foo: 1}, {foo: 1, other: 2}, {bar: 1}],
    [],
  ],
  [
    'oneOf of members that an option closes',
    {
      oneOf: [
        {type: 'object', properties: {foo: text}, required: ['foo']},
        {type: 'object', properties: {foo: text, bar: text}, required: ['bar']},
      ],
    },
    [{foo: 'a'}, {bar: 'b'}, {foo: 'a', bar: 'b'}],
    [{}, {bar: 'b', other: 1}],
    CLOSED,
  ],
  [
    'oneOf of required properties, with an option that closes other objects',
    {oneOf: [{required: ['foo']}, {required: ['bar']}]},
    [{foo: 1}, {bar: 1}, {foo: 1, other: 1}],
    [{}, {foo: 1, bar: 1}],
    CLOSED,
  ],
  [
    'oneOf with properties that every object has',
    {
      oneOf: [closed({constructor: text}, ['constructor']), closed({foo: text}, ['foo']), closed({bar: text}, ['bar'])],
    },
    [{constructor: 'a'}, {foo: 'a'}, {bar: 'a'}],
    [{foo: 'a', bar: 'a'}],
  ],
  [
    'oneOf where a property allows more in one member, by unevaluatedProperties',
    {
      type: 'object',
      oneOf: [
        {
          properties: {
            foo: text,
            bar: {type: 'object', allOf: [{properties: {x: text}}], unevaluatedProperties: false},
          },
          required: ['foo'],
        },
        {properties: {bar: {type: 'object', unevaluatedProperties: false}}, required: ['bar']},
      ],
    },
    [{foo: 'a'}, {bar: {}}, {foo: 'a', bar: {x: 'b'}}],
    [{}],
  ],
  [
    'oneOf with a member that allows no properties',
    {
      type: 'object',
      properties: {foo: text},
      oneOf: [{type: 'object', properties: {}, unevaluatedProperties: false}, {required: ['bar']}],
    },
    [{}, {bar: 1}],
    [{foo: 'a'}],
  ],
  [
    'oneOf with members that can be null',
    {
      definitions: {Path: {...closed({path: text}, ['path']), nullable: true}},
      oneOf: [{$ref: '#/definitions/Path'}, closed({git: text}, ['git'])],
    },
    [null, {path: 'a'}, {git: 'b'}],
    [{path: 'a', git: 'b'}],
  ],
  [
    'oneOf where a property allows more in one member, by the keywords beside a common one',
    {
      type: 'object',
      oneOf: [
        {properties: {foo: text, bar: closed({x: text}, [])}, required: ['foo']},
        {properties: {bar: {type: 'object', additionalProperties: false}}, required: ['bar']},
      ],
    },
    [{foo: 'a'}, {bar: {}}, {foo: 'a', bar: {x: 'b'}}],
    [{}, {foo: 1}],
  ],
  [
    'oneOf with unknownAny: false, where the object says nothing of a property',
    {
      type: 'object',
      properties: {note: {description: 'A note'}},
      oneOf: [closed({foo: text, note: text}, ['foo']), closed({bar: text}, ['bar'])],
    },
    [{foo: 'a', note: 'n'}, {bar: 'b'}],
    [{foo: 'a', note: 1}],
    {unknownAny: false},
  ],
  [
    'oneOf next to a type that can be null',
    {type: ['object', 'null'], oneOf: [closed({path: text}, ['path']), closed({git: text}, ['git'])]},
    [{path: 'a'}, {git: 'b'}],
    [{path: 'a', git: 'b'}],
  ],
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
    'propertyNames with a oneOf',
    {
      type: 'object',
      propertyNames: {oneOf: [{const: 'foo'}, {enum: ['bar']}]},
      additionalProperties: {type: 'number'},
    },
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
    'an object that names no keys, with the option that closes the others',
    {type: 'object', properties: {a: {type: 'object'}, b: {type: ['object', 'null'], minProperties: 1}}},
    [{}, {a: {}}, {a: {x: 1}, b: {y: 'z'}}, {b: null}],
    [{a: 1}, {b: 'x'}, {c: 1}],
    {additionalProperties: false},
  ],
  [
    'an object that names no keys, in allOf with one that does',
    {allOf: [{type: 'object'}, {type: 'object', properties: {a: {type: 'string'}}}]},
    [{}, {a: 'x'}],
    [{a: 1}],
    {additionalProperties: false},
  ],
  [
    'an object whose anyOf says nothing about its type',
    {type: 'object', anyOf: [{description: 'any keys'}, {minProperties: 1}]},
    [{}, {a: 1}],
    ['x', 1, null],
  ],
  [
    'an object or null whose anyOf says nothing about its type, with the option that closes objects',
    {type: ['object', 'null'], anyOf: [{description: 'any keys'}, {maxProperties: 3}]},
    [{}, {a: 1}, null],
    ['x', 1],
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
    `extends, for bases that disagree on a property: ${DRAFT_3}#section-5.26`,
    {
      definitions: {
        A: {title: 'A', type: 'object', properties: {a: text, b: {enum: ['x', 'y']}}},
        C: {title: 'C', type: 'object', properties: {a: text, b: text}, required: ['a']},
      },
      type: 'object',
      extends: [{$ref: '#/definitions/A'}, {$ref: '#/definitions/C'}],
    },
    [{a: 'x'}, {a: 'x', b: 'y'}],
    [{}, {b: 'x'}, {a: 'x', b: 'z'}, {a: 1}],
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
    `dependentSchemas: ${CORE}#section-10.2.2.4`,
    {
      type: 'object',
      properties: numbers,
      dependentSchemas: {bar: {properties: {baz: false}, required: ['foo']}, baz: true},
    },
    [{}, {foo: 1}, {foo: 1, bar: 2}, {baz: 3, other: 'x'}],
    [{bar: 2}, {foo: 1, bar: 2, baz: 3}],
  ],
  [
    'dependentSchemas with a property that only they have',
    {
      type: 'object',
      properties: {card: text},
      dependentSchemas: {card: {properties: {code: text}, required: ['code']}},
    },
    [{}, {card: 'x', code: 'y'}, {code: 1}],
    [{card: 'x'}, {card: 'x', code: 1}],
  ],
  [
    'dependencies that are schemas, next to a list, in a closed object',
    {
      type: 'object',
      properties: numbers,
      dependencies: {foo: {required: ['bar']}, bar: ['baz']},
      additionalProperties: false,
    },
    [{}, {baz: 1}, {bar: 1, baz: 2}, {foo: 1, bar: 2, baz: 3}],
    [{foo: 1}, {bar: 1}, {foo: 1, bar: 2}, {baz: 1, other: 2}],
  ],
  [
    'dependentSchemas that are closed',
    {
      type: 'object',
      properties: {card: text, name: text},
      dependentSchemas: {card: {properties: {card: text, code: text}, required: ['code'], additionalProperties: false}},
    },
    [{}, {name: 'x'}, {card: 'x', code: 'y'}],
    [{card: 'x'}, {card: 'x', code: 'y', name: 'z'}],
  ],
  [
    `an empty list of properties, with the option for closed objects: ${CORE}#section-10.3.2.1`,
    {
      type: 'object',
      properties: {
        any: {type: 'object', properties: {}},
        none: {type: 'object', properties: {}, additionalProperties: false},
        both: {type: 'object', allOf: [{type: 'object', properties: {}}, numbered('a')]},
      },
    },
    [{}, {any: {}, none: {}, both: {a: 1}}, {any: {x: 1}}],
    [{any: 1}, {none: {x: 1}}, {both: {}}, {other: 1}],
    CLOSED,
  ],
  [
    'dependentSchemas of a property that is required',
    {type: 'object', properties: numbers, required: ['foo'], dependentSchemas: {foo: {required: ['bar']}}},
    [{foo: 1, bar: 2}],
    [{}, {foo: 1}, {bar: 1}],
  ],
  [
    'dependentSchemas in an allOf and next to a $ref',
    {
      $ref: '#/definitions/Base',
      dependentSchemas: {card: {$ref: '#/definitions/WithAddress'}},
      allOf: [{dependentSchemas: {address: {required: ['zip']}}}],
      definitions: {...address.definitions, WithAddress: {type: 'object', required: ['address']}},
    },
    [{}, {zip: 1}, {address: 'x', zip: 1}, {card: 'x', address: 'y', zip: 1}],
    [{card: 'x'}, {address: 'x'}, {card: 'x', address: 'y'}, {card: 'x', zip: 1}],
  ],
  [
    'dependentSchemas of the property that an if tests',
    ifA({required: ['foo']}, numbers, {dependentSchemas: {kind: {required: ['bar']}}}),
    [
      {kind: 'a', foo: 1, bar: 2},
      {kind: 'b', bar: 1},
    ],
    [{kind: 'a', foo: 1}, {kind: 'a', bar: 1}, {kind: 'b'}],
  ],
  [
    'dependentSchemas of a property that its default makes required',
    {
      type: 'object',
      properties: {card: {...text, default: 'x'}, address: text},
      dependentSchemas: {card: {required: ['address']}},
    },
    [{card: 'x'}, {card: 'x', address: 'y'}],
    [{address: 'y'}],
    {removeOptionalIfDefaultExists: true},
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
    'a closed then in a schema without properties of its own, next to an allOf that also allows null',
    {
      ...ifA({properties: {kind: {}, x: text}, ...CLOSED}),
      properties: {},
      required: [],
      allOf: [{type: ['object', 'null'], properties: {kind: {enum: ['a', 'b']}}, required: ['kind']}],
    },
    [{kind: 'a'}, {kind: 'a', x: '1'}, {kind: 'b', y: 1}],
    [{kind: 'c'}, {}],
  ],
  [
    'a closed then that extends another schema, whose properties it allows too',
    ifA(
      {extends: {title: 'Base', type: 'object', properties: {p: text}}, properties: {kind: {}}, ...CLOSED},
      {p: text},
    ),
    [{kind: 'a', p: '1'}, {kind: 'b'}],
    [{kind: 'a', p: 1}, {kind: 'c'}],
  ],
  [
    'a closed then that does not list a property that every JavaScript object has',
    ifA({properties: {kind: {}, x: text}, ...CLOSED}, {constructor: {description: 'Its arguments'}, y: text}),
    [{kind: 'a', x: '1'}, {kind: 'b'}],
    [{kind: 'a', y: '1'}],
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

  test('a schema that has too many combinations with closed members keeps the other ones', async () => {
    const kinds = seven.concat('p', 'q', 'r', 's', 't')
    const ifs = (key: string, then: (_: string) => object) =>
      kinds.slice(1).map(_ => ({if: {properties: {[key]: {const: _}}}, then: then(_)}))
    const schema = {
      type: 'object',
      properties: {a: {enum: kinds}, b: {enum: kinds}},
      required: ['a', 'b'],
      allOf: [
        ...ifs('a', _ => ({properties: {a: {}, b: {}, [`x-${_}`]: {}}, ...CLOSED})),
        ...ifs('b', _ => ({required: [`y-${_}`]})),
      ],
    }
    const types = await compileWith(schema)
    expect(types).toContain('"y-t": unknown;')
    expect(types).not.toContain('x-t')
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

  test('a property is only readonly for the values whose closed then says so', async () => {
    const x = {type: 'string', readOnly: true}
    const ifB = {if: {properties: {kind: {const: 'b'}}}, then: {properties: {kind: {}, x}, ...CLOSED}}
    const schema = {...ifA({properties: {kind: {}, x: {}}, ...CLOSED}), allOf: [ifB]}
    expect(await compileWith(schema, {readonlyKeyword: true})).not.toMatch(/kind: "a";\s*readonly x/)
  })

  test('a closed then leaves what the schema says of other keys as it is', async () => {
    const closed = {properties: {kind: {}, x: text}, ...CLOSED}
    const AnyValue = {title: 'AnyValue', description: 'Whatever'}
    const named = ifA(closed, {}, {additionalProperties: {$ref: '#/definitions/AnyValue'}, definitions: {AnyValue}})
    expect(await compileWith(named)).toContain('[k: string]: AnyValue;')
    const readOnly = ifA(closed, {}, {additionalProperties: {readOnly: true}})
    expect(await compileWith(readOnly, {readonlyKeyword: true})).toContain('readonly [k: string]: unknown;')
  })

  test('a closed then is left out with unknownAny: false, where an any could undo other types', async () => {
    const schema = ifA({properties: {kind: {}, x: {}}, ...CLOSED})
    expect(await compileWith(schema, {unknownAny: false})).toContain('export interface T {')
  })

  test('a definition keeps its closed members where an unrelated one has many combinations with it', async () => {
    const Step = ifA({properties: {kind: {}, x: text}, ...CLOSED})
    const oneOf = Array.from({length: 60}, (_, i) => numbered(`p${i}`))
    const Big = {allOf: [{$ref: '#/definitions/Step'}], oneOf}
    const types = await compileWith({
      type: 'object',
      properties: {step: {$ref: '#/definitions/Step'}, big: {$ref: '#/definitions/Big'}},
      definitions: {Step, Big},
    })
    expect(types).toMatch(/type Step = [^]*x\?: \{\} \| null;/)
  })

  test('thens that share a closed schema do not list what it excludes for each value', async () => {
    const kinds = Array.from({length: 60}, (_, i) => `k${i}`)
    const Common = {title: 'Common', type: 'object', properties: {kind: {}}, ...CLOSED}
    const types = await compileWith({
      type: 'object',
      properties: {kind: {enum: kinds}, ...Object.fromEntries(kinds.map(_ => [`p_${_}`, text]))},
      required: ['kind'],
      definitions: {Common},
      allOf: kinds.map(_ => ({
        if: {properties: {kind: {const: _}}},
        then: {allOf: [{$ref: '#/definitions/Common'}], required: [`r_${_}`]},
      })),
    })
    expect(types.split('\n').length).toBeLessThan(1000)
    expect(types).toContain('r_k59: unknown;')
  })

  test('a type stays where closed thens would exclude too many properties', async () => {
    const kinds = Array.from({length: 30}, (_, i) => `k${i}`)
    const types = await compileWith({
      type: 'object',
      properties: {kind: {enum: kinds}, ...Object.fromEntries(kinds.map(_ => [`p_${_}`, text]))},
      required: ['kind'],
      allOf: kinds.map(_ => ({
        if: {properties: {kind: {const: _}}},
        then: {allOf: [{properties: {kind: {}, [`p_${_}`]: {}}, ...CLOSED}], properties: {extra: numbers.foo}},
      })),
    })
    expect(types).toContain('extra?: number;')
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

  test('a oneOf rules nothing out next to an `any` or other properties with a type', async () => {
    const other = {type: 'object', required: ['b']}
    const any = {type: 'object', properties: {a: {tsType: 'any'}}, required: ['a']}
    const typed = {type: 'object', properties: {a: text}, required: ['a'], additionalProperties: text}
    const pattern = {type: 'object', properties: {a: text}, required: ['a'], patternProperties: {'^b': text}}
    expect(await compileWith({oneOf: [any, other]})).not.toContain('b?: never')
    expect(await compileWith({oneOf: [pattern, other]})).not.toContain('undefined')
    expect(await compileWith({oneOf: [{...pattern, patternProperties: {'^x-': text}}, other]})).toContain('b?: never')
    expect(await compileWith({oneOf: [typed, other]})).not.toContain('undefined')
  })

  test('what a member of a oneOf rules out changes nothing else about it', async () => {
    const other = {type: 'object', required: ['b']}
    // (`unknown & {b?: never}` would only allow a `b`)
    const unknown = {type: 'object', required: ['a'], anyOf: [{tsType: 'unknown'}]}
    expect(await compileWith({oneOf: [unknown, other]})).not.toContain('b?: never')
    const pattern = {
      ...closed({a: text}, ['a']),
      patternProperties: {'^x-[a-z]+$': text},
      additionalProperties: undefined,
    }
    expect(await compileWith({oneOf: [pattern, other]})).not.toContain('undefined')
    const formatted = {type: 'object', properties: {a: text}, required: ['a'], additionalProperties: {format: 'uri'}}
    const options = {formatTypes: {uri: 'string'}}
    expect(await compileWith({oneOf: [formatted, other]}, options)).not.toContain('undefined')
    const base = {title: 'Base', type: 'object'}
    const card = {
      description: 'By card',
      deprecated: true,
      allOf: [base, {type: 'object', properties: {a: text}, required: ['a']}],
    }
    const types = await compileWith({oneOf: [card, other]})
    expect(types).toContain('b?: never')
    expect(types).toMatch(/By card\s+\*\s+\* @deprecated|By card\s+\* @deprecated/)
    const definitions = {b: {title: 'Deep', type: 'object'}}
    const withDefinitions = {...closed({a: text}, ['a']), definitions}
    const all = await compileWith({oneOf: [withDefinitions, closed({b: text}, ['b'])]}, {unreachableDefinitions: true})
    expect(all).toContain('b?: never')
    expect(all).toContain('export interface Deep')
  })

  test('a oneOf over layers of unions is quick', async () => {
    const layers = 60
    const definitions: Record<string, object> = {}
    for (let i = 0; i < layers; i++) {
      const next = ['x', 'y'].map(_ => ({$ref: `#/definitions/L${i + 1}${_}`}))
      definitions[`L${i}x`] = {type: 'object', anyOf: next}
      definitions[`L${i}y`] = {anyOf: next}
    }
    definitions[`L${layers}x`] = closed({x: text}, ['x'])
    definitions[`L${layers}y`] = closed({y: text}, ['y'])
    const anyOf = [{$ref: '#/definitions/L0x'}, {$ref: '#/definitions/L0y'}]
    const oneOf = [
      {type: 'object', required: ['z'], anyOf},
      {type: 'object', required: ['w']},
    ]
    expect(await compileWith({definitions, oneOf})).toContain('never')
  })

  test('a long oneOf rules out one key of each other member, or nothing', async () => {
    const inOneOf = (count: number) => {
      const members = Array.from({length: count}, (_, i) => closed({[`a${i}`]: text, [`b${i}`]: text}, [`b${i}`]))
      return compileWith({oneOf: members})
    }
    const keysIn = (types: string) => types.match(/\w+(?=\?: never)/g)
    expect(keysIn(await inOneOf(2))).toEqual(['a1', 'b1', 'a0', 'b0'])
    expect(new Set(keysIn(await inOneOf(6)))).toEqual(new Set(['b0', 'b1', 'b2', 'b3', 'b4', 'b5']))
    expect(await inOneOf(20)).not.toContain('never')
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

  test('a member with a name keeps its own type, as others use that', async () => {
    const types = await compileWith({
      definitions: {Path: closed({path: text}, ['path']), Git: closed({git: text}, ['git'])},
      type: 'object',
      properties: {
        from: {oneOf: [{$ref: '#/definitions/Path'}, {$ref: '#/definitions/Git'}]},
        to: {$ref: '#/definitions/Path'},
      },
      additionalProperties: false,
    })
    expect(types).toContain('export interface Path {\n  path: string;\n}')
    expect(types).toContain('(Path & {\n        git?: never;\n      })')
    expect(types).toContain('to?: Path;')
  })

  test('a list of members that two schemas share', async () => {
    const name = {type: 'object', properties: {name: text}, required: ['name']}
    const anyOf = [{anyOf: [text, name]}, closed({path: text}, ['path']), closed({git: text}, ['git'])]
    const types = await compileWith({
      definitions: {Source: {anyOf}},
      type: 'object',
      properties: {x: {$ref: '#/definitions/Source', type: 'object'}, y: {$ref: '#/definitions/Source'}},
    })
    expect(types).toContain('y?: Source;')
    expect(types).toMatch(/export type Source =\s+(\| )?\(?\s*(\| )?string/)
  })

  test('a definition stays open though a closed object uses it', async () => {
    const types = await compileWith({
      definitions: {Either: {oneOf: [{required: ['a']}, {required: ['b']}]}},
      ...closed({a: text, b: text}, []),
      allOf: [{$ref: '#/definitions/Either'}],
    })
    expect(types.match(/\[k: string\]: unknown/g)).toHaveLength(2)
  })

  test('definitions with many paths to them are read once', async () => {
    const layers = Array.from({length: 40}, (_, i) => ['x', 'y'].map(_ => [`L${i}${_}`, i]))
    const next = (i: number) => (i < 39 ? {anyOf: ['x', 'y'].map(_ => ({$ref: `#/definitions/L${i + 1}${_}`}))} : text)
    const definitions = Object.fromEntries(layers.flat().map(([name, i]) => [name, next(i as number)]))
    const anyOf = [{$ref: '#/definitions/L0x'}, {$ref: '#/definitions/L0y'}]
    const types = await compileWith({definitions, type: 'object', oneOf: [{required: ['a']}, {required: ['b'], anyOf}]})
    expect(types).toContain('export')
  })

  test('members that a property tells apart stay as they are', async () => {
    const of = (kind: string) => closed({kind: {const: kind}, [kind]: text}, ['kind'])
    expect(await compileWith({oneOf: [of('a'), of('b')]})).not.toContain('never')
  })

  test('members that are the same stay as they are', async () => {
    const member = {type: 'object', properties: {name: text}}
    expect(await compileWith({oneOf: [member, {...member}]})).not.toContain('never')
  })

  test('large members of a oneOf only rule out what the others require', async () => {
    const of = (name: string) => {
      const others = Array.from({length: 40}, (_, i) => [`${name}${i}`, text])
      return closed({[name]: text, ...Object.fromEntries(others)}, [name])
    }
    const types = await compileWith({oneOf: [of('a'), of('b')]})
    expect(types.match(/\w+\?: never/g)).toEqual(['b?: never', 'a?: never'])
  })

  test('a long oneOf stays as it is', async () => {
    const oneOf = Array.from({length: 60}, (_, i) => closed({[`p${i}`]: text}, [`p${i}`]))
    expect(await compileWith({oneOf})).not.toContain('never')
  })

  test('a then that adds nothing leaves the interface as it is', async () => {
    const schema = ifA({minProperties: 2, not: {required: ['foo']}}, {foo: false})
    expect(await compileWith(schema)).toContain('export interface T {')
  })
})
