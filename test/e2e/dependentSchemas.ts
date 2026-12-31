/**
 * Schemas that count if a property is there: https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2.4
 */
const properties = {name: {type: 'string'}, card: {type: 'number'}, address: {type: 'string'}}

export const input = {
  title: 'DependentSchemas',
  type: 'object',
  properties: {
    requires: {type: 'object', properties, dependentSchemas: {card: {required: ['address']}}},
    excludes: {
      title: 'Excludes',
      type: 'object',
      properties,
      dependentSchemas: {card: {properties: {name: false}}},
      additionalProperties: false,
    },
    adds: {
      type: 'object',
      properties,
      dependentSchemas: {card: {properties: {code: {type: 'number'}}, required: ['code']}},
    },
    several: {
      type: 'object',
      properties,
      dependentSchemas: {card: {required: ['address']}, address: {required: ['name']}},
      additionalProperties: false,
    },
    definition: {
      type: 'object',
      properties,
      dependentSchemas: {card: {$ref: '#/$defs/WithAddress'}},
    },
    // it says nothing of which properties there are
    ignored: {type: 'object', properties, dependentSchemas: {card: {minProperties: 2}}},
    // nothing says what a `card` is
    undeclared: {type: 'object', dependentSchemas: {card: {required: ['address']}}},
  },
  $defs: {WithAddress: {type: 'object', properties: {address: {type: 'string'}}, required: ['address']}},
  additionalProperties: false,
}
