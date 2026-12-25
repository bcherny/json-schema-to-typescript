/**
 * Unreferenced definitions that are split (their own keywords next to an `allOf`/`oneOf`): naming the
 * whole type after the definition leaves out nothing that the parts say.
 */
export const input = {
  definitions: {
    Base: {type: 'object', properties: {base: {type: 'string'}}, additionalProperties: false},
    Animal: {type: 'object', properties: {name: {type: 'string'}}, additionalProperties: false},
    // `extends` can't be written on an anonymous type
    Extends: {
      type: 'object',
      properties: {x: {type: 'string'}},
      additionalProperties: false,
      extends: {$ref: '#/definitions/Base'},
      allOf: [{$ref: '#/definitions/Animal'}],
    },
    // The `oneOf` is still declared next to the enum
    Size: {enum: ['s', 'l'], tsEnumNames: ['Small', 'Large'], oneOf: [{type: 'string'}, {type: 'number'}]},
    // Both parts print the same, and only one of them holds `Inner`
    Nested: {
      type: 'object',
      properties: {},
      additionalProperties: true,
      definitions: {Inner: {title: 'Inner', type: 'string'}},
      allOf: [{type: 'object'}],
    },
    // `customName` gets the schema as it was written, together with its key
    Renamed: {
      type: 'object',
      'x-name': 'Hound',
      properties: {y: {type: 'string'}},
      additionalProperties: false,
      allOf: [{$ref: '#/definitions/Animal'}],
    },
  },
}

export const options = {
  unreachableDefinitions: true,
  customName: (schema: Record<string, any>, key?: string) =>
    schema.type === 'object' && key && schema['x-name'] ? `${key}${schema['x-name']}` : undefined,
}
