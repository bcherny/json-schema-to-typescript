/**
 * `unevaluatedProperties` counts what a `$ref` and an `allOf` beside it evaluate, so it says nothing about their
 * properties: https://json-schema.org/draft/2020-12/json-schema-core#section-11.3
 */
export const input = {
  title: 'RefAndAllOf',
  type: 'object',
  $defs: {
    user: {title: 'User', type: 'object', properties: {name: {type: 'string'}}},
    dated: {title: 'Dated', type: 'object', properties: {created: {type: 'number'}}},
  },
  properties: {
    // (not `& {[k: string]: never}`, which rejects every property)
    closed: {$ref: '#/$defs/user', allOf: [{$ref: '#/$defs/dated'}], unevaluatedProperties: false},
    // (nor `& {[k: string]: number}`, which rejects `name`)
    typed: {$ref: '#/$defs/user', allOf: [{$ref: '#/$defs/dated'}], unevaluatedProperties: {type: 'number'}},
    typedWithProperties: {
      $ref: '#/$defs/user',
      properties: {age: {type: 'number'}},
      unevaluatedProperties: {type: 'number'},
    },
    // the patterns' type isn't one for `name`
    typedWithPatterns: {
      $ref: '#/$defs/user',
      patternProperties: {'^x-': {type: 'number'}},
      unevaluatedProperties: {type: 'number'},
    },
    // open, whatever the option says
    typedObject: {
      $ref: '#/$defs/user',
      type: 'object',
      allOf: [{$ref: '#/$defs/dated'}],
      unevaluatedProperties: {type: 'number'},
    },
    open: {$ref: '#/$defs/user', properties: {age: {type: 'number'}}, unevaluatedProperties: true},
    // its own properties are closed
    closedWithProperties: {
      $ref: '#/$defs/user',
      allOf: [{$ref: '#/$defs/dated'}],
      properties: {age: {type: 'number'}},
      unevaluatedProperties: false,
    },
  },
}
