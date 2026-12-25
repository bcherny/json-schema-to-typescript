/**
 * Draft 2019-09 renamed `definitions` to `$defs`. A schema may still have both:
 * https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.4
 */
export const input = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'DefinitionsAndDefs',
  type: 'object',
  properties: {
    old: {$ref: '#/definitions/Old'},
    new: {$ref: '#/$defs/New'},
    oldShared: {$ref: '#/definitions/Shared'},
    newShared: {$ref: '#/$defs/Shared'},
  },
  additionalProperties: false,
  definitions: {
    Old: {type: 'object', properties: {a: {type: 'string'}}, additionalProperties: false},
    Shared: {type: 'object', properties: {b: {type: 'string'}}, additionalProperties: false},
    Unused: {type: 'string'},
  },
  $defs: {
    New: {type: 'object', properties: {c: {type: 'number'}}, additionalProperties: false},
    Shared: {type: 'object', properties: {d: {type: 'number'}}, additionalProperties: false},
    Unused: {type: 'number'},
  },
}

export const options = {
  unreachableDefinitions: true,
}
