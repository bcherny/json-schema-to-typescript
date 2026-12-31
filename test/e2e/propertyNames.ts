/**
 * The only keys an object can have: https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.4
 */
const days = ['monday', 'tuesday', 'wednesday']

export const input = {
  title: 'PropertyNames',
  type: 'object',
  $defs: {
    day: {enum: days},
    monday: {title: 'Monday', type: 'object', properties: {monday: {type: 'string'}}},
    plan: {title: 'Plan', type: 'object', properties: {next: {$ref: '#/$defs/plan'}}},
    hours: {title: 'Hours', type: 'object', properties: {from: {type: 'number'}}, additionalProperties: false},
  },
  properties: {
    typed: {type: 'object', propertyNames: {enum: days}, additionalProperties: {type: 'number'}},
    named: {type: 'object', propertyNames: {$ref: '#/$defs/day'}, additionalProperties: {$ref: '#/$defs/hours'}},
    anything: {type: 'object', propertyNames: {enum: days}},
    withProperties: {
      type: 'object',
      properties: {monday: {type: 'string'}},
      propertyNames: {enum: days},
      additionalProperties: {type: 'number'},
      required: ['monday', 'tuesday'],
    },
    // each has the type of the patterns that it matches
    withPatterns: {
      type: 'object',
      propertyNames: {enum: days},
      patternProperties: {'^m': {type: 'string'}},
      additionalProperties: {type: 'number'},
    },
    onlyPatterns: {
      type: 'object',
      propertyNames: {enum: days},
      patternProperties: {'^m': {type: 'string'}},
      additionalProperties: false,
    },
    const: {type: 'object', propertyNames: {const: 'monday'}, additionalProperties: {type: 'number'}},
    anyOf: {
      type: 'object',
      propertyNames: {anyOf: [{$ref: '#/$defs/day'}, {const: 'sunday'}]},
      additionalProperties: {type: 'number'},
    },
    // (an `enum` with a description for each value)
    oneOf: {
      type: 'object',
      propertyNames: {
        oneOf: [
          {const: 'monday', description: 'The first day'},
          {const: 'sunday', description: 'The last day'},
        ],
      },
      additionalProperties: {type: 'number'},
    },
    none: {type: 'object', propertyNames: false},
    documented: {
      type: 'object',
      propertyNames: {$ref: '#/$defs/day', description: 'A day'},
      additionalProperties: {type: 'number'},
    },
    // `monday` is declared elsewhere, and not `never`
    inherited: {
      type: 'object',
      allOf: [{$ref: '#/$defs/monday'}],
      properties: {},
      required: ['monday'],
      propertyNames: {const: 'monday'},
    },
    // the restriction is on this one, not on what is in it
    recursive: {$ref: '#/$defs/plan', propertyNames: {enum: ['monday']}},
    // not names that can be listed
    pattern: {type: 'object', propertyNames: {pattern: '^m'}, additionalProperties: {type: 'number'}},
    oneOfWithPattern: {
      type: 'object',
      propertyNames: {oneOf: [{const: 'monday'}, {pattern: '^s'}]},
      additionalProperties: {type: 'number'},
    },
  },
}
