/**
 * What is under a keyword that JSON Schema doesn't have is only a schema where a `$ref` says so. `Pet` is
 * one, but the map it is in isn't, nor is the `properties` map in it, even with a property called `properties`.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-6.5
 */
export const input = {
  title: 'CustomKeywords',
  type: 'object',
  properties: {
    pet: {$ref: '#/components/schemas/Pet'},
  },
  components: {
    schemas: {
      Pet: {
        type: 'object',
        properties: {
          name: {type: 'string'},
          properties: {type: 'array', items: {type: 'string'}},
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
}
