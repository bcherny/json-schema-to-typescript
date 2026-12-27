// https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.1.4
const properties = {a: {type: 'string'}, b: {type: 'number'}}
const required = (...keys: string[]) => ({required: keys})
/** An object with `a` has `b` too */
const implies = (a: string, b: string) => ({anyOf: [{not: required(a)}, required(b)]})

export const input = {
  title: 'Not',
  type: 'object',
  properties: {
    nothing: {not: {}},
    neverNothing: {type: 'string', not: true},
    anything: {type: 'string', not: false},
    // Properties that an object can't have
    one: {type: 'object', properties, not: required('a')},
    undeclared: {type: 'object', properties, not: required('z')},
    undeclaredAndClosed: {type: 'object', properties, not: required('z'), additionalProperties: false},
    both: {type: 'object', properties, not: required('a', 'b')},
    either: {type: 'object', properties, not: {anyOf: [required('a'), required('b')]}},
    bothAndRequired: {type: 'object', properties, not: required('a', 'b'), ...required('a')},
    contradiction: {type: 'object', properties, not: required('a'), ...required('a')},
    exactlyOne: {
      type: 'object',
      properties,
      oneOf: [
        {...required('a'), not: required('b')},
        {...required('b'), not: required('a')},
      ],
    },
    // Only an object can be valid here, as `required` is valid for all other values
    alone: {not: required('a')},
    // and here they are not
    typed: {not: {type: 'object', ...required('a')}},
    inAllOf: {allOf: [{$ref: '#/definitions/Named'}, {not: required('a')}, {not: required('z')}]},
    nextToRef: {$ref: '#/definitions/Named', not: required('a')},
    withValue: {type: 'object', properties, not: {properties: {a: {const: 'x'}}, ...required('a')}},
    // Types and values
    types: {type: ['string', 'number', 'null'], not: {type: 'null'}},
    // (1.5 is still valid)
    integer: {type: ['string', 'number'], not: {type: 'integer'}},
    enum: {enum: ['a', 'b', 'c'], not: {enum: ['a', 'b']}},
    neverInUnion: {anyOf: [{type: 'string'}, {not: {}}]},
    neverInAllOf: {allOf: [{type: 'string'}, {not: {}}]},
    // Ignored, as the `not` asks for more than a type can say
    unknownKeyword: {type: ['string', 'array'], not: {type: 'array', contains: {type: 'null'}}},
    pattern: {type: 'string', not: {$ref: '#/definitions/Pattern'}},
    invalid: {type: 'string', not: null},
    // A closed object stays closed
    closed: {type: 'object', properties, additionalProperties: false, allOf: [{not: required('a', 'b')}]},
    closedRef: {type: 'object', allOf: [{$ref: '#/definitions/Closed'}], not: required('a', 'b')},
    closedMap: {
      patternProperties: {'^x-': {type: 'string'}},
      additionalProperties: false,
      not: required('x-a', 'x-b'),
    },
    // and an open one open
    open: {type: 'object', anyOf: [{not: required('a')}, {properties, ...required('a')}]},
    // A definition that is part of an object in one place, and used by itself in another
    part: {allOf: [{$ref: '#/definitions/Named'}, {$ref: '#/definitions/NotBoth'}]},
    whole: {$ref: '#/definitions/NotBoth'},
    titled: {
      type: 'object',
      properties,
      oneOf: [{title: 'WithA', ...required('a'), not: required('b')}, required('b')],
    },
    // Not by the property that is never there
    minProperties: {type: 'object', properties, unevaluatedProperties: false, minProperties: 2, not: required('z')},
    // A string is valid, also for the `not`
    notOnlyObject: {properties, anyOf: [{type: 'string'}, {type: 'object'}], not: {type: 'object', ...required('a')}},
    // `null` stays valid
    nullable: {type: ['object', 'null'], properties, anyOf: [{not: required('a')}, required('b')]},
    requiredNextToIt: {...required('a'), not: required('b', 'c')},
    unevaluated: {type: 'object', properties, unevaluatedProperties: {type: 'string'}, not: required('a', 'b')},
    // What `not` leads to is read as it is written, also if it was used before
    before: {$ref: '#/definitions/HasA'},
    ref: {type: 'object', properties, not: {$ref: '#/definitions/HasA'}},
    // TypeScript would have to try 512 combinations
    many: {type: 'object', properties, allOf: ['c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'].map(_ => implies(_, 'a'))},
    notOfNot: {type: 'string', not: {$ref: '#/definitions/Not'}},
    cycle: {type: 'object', properties, not: {$ref: '#/definitions/Cycle'}},
    few: {type: 'object', properties, allOf: ['c', 'd'].map(_ => implies(_, 'a'))},
  },
  additionalProperties: false,
  definitions: {
    Named: {type: 'object', properties},
    Closed: {type: 'object', properties, additionalProperties: false},
    HasA: {type: 'object', ...required('a')},
    NotBoth: {not: required('a', 'b')},
    Not: {not: {pattern: '^x'}},
    Cycle: {anyOf: [required('a'), {$ref: '#/definitions/Cycle'}]},
    Pattern: {allOf: [{pattern: '^x'}]},
  },
}
