/** `definitions` and `$defs` as properties, in a place that JSON Schema has no keyword for: these are not maps of schemas */
export const input = {
  title: 'DefinitionsNamedProperty',
  type: 'object',
  properties: {
    workflow: {$ref: '#/components/schemas/Workflow'},
  },
  additionalProperties: false,
  components: {
    schemas: {
      Workflow: {
        type: 'object',
        properties: {
          definitions: {
            type: 'object',
            properties: {definitions: {type: 'string'}, $defs: {type: 'number'}},
            additionalProperties: false,
          },
          $defs: {type: 'number'},
        },
        additionalProperties: false,
      },
    },
  },
}
