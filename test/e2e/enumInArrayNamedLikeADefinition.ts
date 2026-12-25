/** The name an enum gets from the array around it makes way for a schema that has that name for its own */
export const input = {
  title: 'EnumInArrayNamedLikeADefinition',
  type: 'object',
  properties: {
    user: {type: 'array', items: {enum: ['a', 'b'], tsEnumNames: ['A', 'B']}},
    list: {type: 'array', items: {$ref: '#/definitions/UserItems'}},
    roles: {type: 'array', items: {enum: ['c'], tsEnumNames: ['C']}},
    other: {title: 'Roles Items', type: 'object', additionalProperties: false},
  },
  additionalProperties: false,
  definitions: {
    UserItems: {type: 'object', properties: {id: {type: 'string'}}, additionalProperties: false},
  },
}
