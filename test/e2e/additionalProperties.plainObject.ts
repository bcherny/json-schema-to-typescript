/**
 * The option `additionalProperties: false` closes the objects that name their keys. A plain object, which names none, stays
 * open: closed, it would reject every value but `{}`.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.3
 */
export const input = {
  title: 'PlainObjects',
  type: 'object',
  properties: {
    plain: {type: 'object'},
    plainOrNull: {type: ['object', 'null']},
    named: {title: 'Named', description: 'Any keys', type: 'object'},
    list: {type: 'array', items: {type: 'object'}},
    atLeastOneKey: {type: 'object', minProperties: 1},
    keysLike: {type: 'object', propertyNames: {pattern: '^a'}},
    values: {type: 'object', additionalProperties: {type: 'object'}},

    // as a part of an object that names its keys, a plain one is `object`: an index signature would allow any others too
    member: {allOf: [{type: 'object'}, {type: 'object', properties: {a: {type: 'string'}}}]},
    memberOfClosed: {
      type: 'object',
      properties: {a: {type: 'string'}, b: {type: 'string'}},
      additionalProperties: false,
      anyOf: [
        {type: 'object', minProperties: 1},
        {type: 'object', properties: {a: {type: 'string'}}, required: ['a']},
      ],
    },
    base: {extends: [{type: 'object'}, {properties: {a: {type: 'string'}}}], properties: {b: {type: 'string'}}},
    // (but not if it is all there is)
    alternative: {anyOf: [{type: 'object'}, {type: 'string'}]},

    // these say which keys they have
    noProperties: {type: 'object', properties: {}},
    closed: {type: 'object', additionalProperties: false},
    noKeys: {type: 'object', maxProperties: 0},
    empty: {type: 'object', const: {}},
    required: {type: 'object', required: ['a']},
    onlyKeys: {type: 'object', propertyNames: {enum: ['a', 'b']}},
    oneOf: {type: 'object', oneOf: [{properties: {a: {type: 'string'}}}, {properties: {b: {type: 'string'}}}]},
  },
}

export const options = {
  additionalProperties: false,
}
