// The object that `items` don't rule out has the keys that the schema around it gives it
export const input = {
  type: 'object',
  properties: {
    a: {type: 'object', properties: {b: {type: 'string'}}, allOf: [{items: {type: 'string'}}]},
  },
}

export const options = {
  additionalProperties: false,
}
