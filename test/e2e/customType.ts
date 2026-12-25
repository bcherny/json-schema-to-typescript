export const input = {
  title: 'CustomType',
  type: 'object',
  properties: {
    foo: {
      type: 'object',
      tsType: 'Set<number|string>',
    },
    bar: {
      description: 'Comparator function',
      instanceOf: 'Function',
      tsType: '(a: number, b: number) => number',
    },
    schema: {tsType: 'import("json-schema").JSONSchema7'},
    foobar: {$ref: '#/definitions/foobar'},
  },
  definitions: {
    foobar: {
      description: 'Map from number to string',
      tsType: 'Map<number, string>',
    },
  },
  additionalProperties: false,
}
