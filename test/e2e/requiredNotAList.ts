// Dereferencing merges the list into an object, for the keyword next to its `$ref`
export const input = {
  type: 'object',
  definitions: {b: {required: ['a']}},
  properties: {a: {type: 'string'}, b: {type: 'string'}},
  required: {$ref: '#/definitions/b/required', type: 'array'},
}
