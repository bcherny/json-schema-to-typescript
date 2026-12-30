/** Each `then` and `else` here lists all properties */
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
  },
  additionalProperties: false,
  definitions: {
    step: {
      type: 'object',
      properties: {type: {description: 'The name of a plugin, or one of ours', enum: ['run', 'wait', 'plugin']}},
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
