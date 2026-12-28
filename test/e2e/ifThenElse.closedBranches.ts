/** Each `then` and `else` here lists all properties. The values of `type` that no `if` tests for have a member too */
const closed = (properties: object, required: string[]) => ({
  properties: {type: true, ...properties},
  required,
  additionalProperties: false,
})

export const input = {
  title: 'Pipeline',
  type: 'object',
  properties: {
    steps: {type: 'array', items: {$ref: '#/definitions/step'}},
    source: {
      type: 'object',
      if: {required: ['$ref']},
      then: {$ref: '#/definitions/reference'},
      else: {$ref: '#/definitions/source'},
    },
  },
  additionalProperties: false,
  definitions: {
    reference: {type: 'object', properties: {$ref: {type: 'string'}}, required: ['$ref'], additionalProperties: false},
    source: {type: 'object', properties: {url: {type: 'string'}}, required: ['url'], additionalProperties: false},
    step: {
      type: 'object',
      properties: {type: {description: 'The name of a plugin, or one of ours', type: 'string'}},
      required: ['type'],
      if: {properties: {type: {const: 'run'}}},
      then: closed({command: {type: 'string'}}, ['command']),
      else: {
        if: {properties: {type: {const: 'wait'}}},
        then: closed({seconds: {type: 'number'}}, []),
        else: closed({config: {type: 'object'}}, []),
      },
    },
  },
}
