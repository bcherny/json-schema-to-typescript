/**
 * Items that no other keyword is for: https://json-schema.org/draft/2020-12/json-schema-core#section-11.2
 */
const pair = [{type: 'string'}, {type: 'number'}]

export const input = {
  title: 'UnevaluatedItems',
  type: 'object',
  $defs: {typed: {type: 'array', prefixItems: pair, unevaluatedItems: {type: 'boolean'}}},
  properties: {
    closed: {type: 'array', prefixItems: pair, minItems: 2, unevaluatedItems: false},
    draft201909: {type: 'array', items: pair, minItems: 2, unevaluatedItems: false},
    typed: {type: 'array', prefixItems: pair, minItems: 2, unevaluatedItems: {type: 'boolean'}},
    // these are for all other items, so none are left
    withItems: {type: 'array', prefixItems: pair, minItems: 2, items: {type: 'null'}, unevaluatedItems: false},
    withAdditionalItems: {type: 'array', items: pair, minItems: 2, additionalItems: true, unevaluatedItems: false},
    // open, as what is beside it can be for some of the others
    withAnyOf: {
      type: 'array',
      prefixItems: pair,
      minItems: 2,
      anyOf: [{prefixItems: [true, true, {type: 'boolean'}]}, {maxItems: 2}],
      unevaluatedItems: false,
    },
    withRef: {$ref: '#/$defs/typed', minItems: 2, unevaluatedItems: false},
    withContains: {type: 'array', prefixItems: pair, minItems: 2, contains: {type: 'null'}, unevaluatedItems: false},
  },
}
