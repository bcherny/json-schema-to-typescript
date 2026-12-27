/** `additionalProperties: false` closes the members that are only part of the object, and not a type that others can use */
export const input = {
  title: 'Parameter',
  type: 'object',
  properties: {in: {type: 'string'}, name: {type: 'string'}, index: {type: 'number'}},
  additionalProperties: false,
  allOf: [
    {$ref: '#/definitions/location'},
    {
      anyOf: [
        {properties: {name: {}}, required: ['name']},
        {properties: {index: {}}, required: ['index']},
        {id: 'Named', properties: {in: {}}, required: ['in']},
      ],
    },
  ],
  definitions: {
    location: {
      oneOf: [
        {properties: {in: {const: 'path'}}, required: ['in']},
        {properties: {in: {const: 'query'}}, required: ['in']},
      ],
    },
  },
}
