/** `definitions` may keep a list for others to refer to, itself found through a `$ref` */
export const input = {
  title: 'RefToListInDefinitions',
  type: 'object',
  properties: {
    animal: {enum: {$ref: '#/definitions/animals'}},
    status: {enum: {$ref: '#/definitions/statusValues'}},
    mixed: {allOf: {$ref: '#/definitions/mixins'}},
  },
  additionalProperties: false,
  definitions: {
    animals: {$ref: 'test/resources/SchemaLists/Values.json'},
    status: {enum: ['on', 'off']},
    statusValues: {$ref: '#/definitions/status/enum'},
    mixins: {$ref: 'test/resources/SchemaLists/ObjectSchemas.json'},
  },
}
