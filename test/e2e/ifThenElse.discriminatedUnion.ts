/** An `if` about one property makes a union. The last one is about a property with any value, so only `{name?: never}` is certain */
export const input = {
  title: 'Form',
  type: 'object',
  properties: {
    fields: {type: 'array', items: {$ref: '#/definitions/field'}},
    delivery: {
      type: 'object',
      properties: {method: {enum: ['email', 'post', 'none']}, note: {type: 'string'}},
      required: ['method'],
      if: {properties: {method: {const: 'email'}}},
      then: {properties: {address: {description: 'Where to send it', type: 'string'}}, required: ['address']},
      else: {
        if: {properties: {method: {const: 'post'}}},
        then: {properties: {street: {type: 'string'}, city: {type: 'string'}}, required: ['street', 'city']},
      },
    },
    name: {type: 'string'},
  },
  additionalProperties: false,
  if: {properties: {name: {pattern: '^x-'}}},
  then: {required: ['delivery']},
  definitions: {
    field: {
      type: 'object',
      properties: {type: {type: 'string', enum: ['input', 'dropdown', 'text']}, label: {type: 'string'}},
      required: ['type'],
      allOf: [
        {if: {properties: {type: {const: 'input'}}}, then: {$ref: '#/definitions/input'}},
        {if: {properties: {type: {const: 'dropdown'}}}, then: {$ref: '#/definitions/dropdown'}},
      ],
    },
    input: {type: 'object', properties: {placeholder: {type: 'string'}}},
    dropdown: {
      type: 'object',
      properties: {options: {type: 'array', items: {type: 'string'}}},
      required: ['options'],
    },
  },
}
