/**
 * The option `additionalProperties: false` closes the objects that name their keys. A plain object, which names none, stays
 * open: closed, it would reject every value but `{}`.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.3
 */
const plain = {type: 'object'}

export const input = {
  title: 'PlainObjects',
  type: 'object',
  properties: {
    plain,
    plainOrNull: {type: ['object', 'null']},
    named: {title: 'Named', description: 'Any keys', type: 'object'},
    list: {type: 'array', items: plain},
    atLeastOneKey: {type: 'object', minProperties: 1},
    keysLike: {type: 'object', propertyNames: {pattern: '^a'}},
    // (or `a` could not be there)
    member: {allOf: [plain, {type: 'object', properties: {a: {type: 'string'}}}]},
    values: {type: 'object', additionalProperties: plain},

    // these say which keys they have
    noProperties: {type: 'object', properties: {}},
    closed: {type: 'object', additionalProperties: false},
    required: {type: 'object', required: ['a']},
    onlyKeys: {type: 'object', propertyNames: {enum: ['a', 'b']}},
    oneOf: {type: 'object', oneOf: [{properties: {a: {type: 'string'}}}, {properties: {b: {type: 'string'}}}]},
  },
}

export const options = {
  additionalProperties: false,
}
