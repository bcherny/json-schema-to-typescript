/** A member that allows anything makes the union `unknown`, which is still to be declared once if it leads to itself */
export const input = {
  type: 'object',
  properties: {value: {$ref: '#/definitions/value'}},
  definitions: {
    value: {
      description: 'Any value',
      anyOf: [{type: 'string'}, {$ref: '#/definitions/list'}, {description: 'Anything else'}],
    },
    list: {type: 'array', items: {$ref: '#/definitions/value'}},
  },
}

export const options = {unreachableDefinitions: true}
