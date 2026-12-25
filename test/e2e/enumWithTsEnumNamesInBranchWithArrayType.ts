/** An enum in a branch stays a union of literals, also when the `type` beside it allows arrays */
export const input = {
  title: 'EnumInBranchWithArrayType',
  type: 'object',
  properties: {
    a: {oneOf: [{type: ['array', 'string'], enum: ['a', 'b'], tsEnumNames: ['A', 'B']}, {type: 'number'}]},
  },
  additionalProperties: false,
}
