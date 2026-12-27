/** Like closedObjectWithNamedMember, for a name that only `customName` gives */
export const input = {
  title: 'Parameter',
  type: 'object',
  properties: {name: {type: 'string'}, index: {type: 'number'}},
  additionalProperties: false,
  anyOf: [
    {'x-name': 'WithName', properties: {name: {}}, required: ['name']},
    {properties: {index: {}}, required: ['index']},
  ],
}

export const options = {customName: (schema: Record<string, string>) => schema['x-name']}
