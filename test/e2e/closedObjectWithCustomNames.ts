/** Like closedObjectWithNamedMember, for a name that only `customName` gives. It gets normalized schemas, with `required` */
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

export const options = {
  customName: (schema: {'x-name'?: string; properties?: object; required: string[]}) =>
    schema.properties && schema.required.length ? schema['x-name'] : undefined,
}
