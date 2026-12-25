/**
 * The name an enum gets from the array around it makes way for a schema that has that name for its own,
 * if there is a type for it: not for a definition that nothing uses, or a title in an example.
 */
export const input = {
  title: 'EnumInArrayNamedLikeADefinition',
  type: 'object',
  properties: {
    user: {type: 'array', items: {enum: ['a', 'b'], tsEnumNames: ['A', 'B']}},
    list: {type: 'array', items: {$ref: '#/definitions/UserItems'}},
    roles: {type: 'array', items: {enum: ['c'], tsEnumNames: ['C']}},
    colors: {type: 'array', items: {enum: ['d'], tsEnumNames: ['D']}},
    sizes: {type: 'array', items: {enum: ['e'], tsEnumNames: ['E']}, examples: [{title: 'Sizes Items'}]},
    other: {title: 'Roles Items', type: 'object', additionalProperties: false},
  },
  additionalProperties: false,
  definitions: {
    ColorsItems: {type: 'object'},
    UserItems: {type: 'object', properties: {id: {type: 'string'}}, additionalProperties: false},
  },
}
