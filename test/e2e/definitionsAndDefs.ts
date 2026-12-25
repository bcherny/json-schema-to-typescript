/**
 * Draft 2019-09 renamed `definitions` to `$defs`. A schema may still have both:
 * https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.4.
 * A name that both define alike is one type; one they define differently is two, and `$defs` keeps the name.
 */
export const input = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'DefinitionsAndDefs',
  type: 'object',
  properties: {
    old: {$ref: '#/definitions/Old'},
    new: {$ref: '#/$defs/New'},
    oldShared: {$ref: '#/definitions/Shared'},
    oldSame: {$ref: '#/definitions/Same'},
    newSame: {$ref: '#/$defs/Same'},
    oldLike: {$ref: '#/definitions/Like'},
    newLike: {$ref: '#/$defs/Like'},
    newId: {$ref: '#/$defs/Id'},
    newShared: {$ref: '#/$defs/Shared'},
  },
  additionalProperties: false,
  definitions: {
    Old: {type: 'object', properties: {a: {type: 'string'}}, additionalProperties: false},
    Shared: {type: 'object', properties: {b: {type: 'string'}}, additionalProperties: false},
    Same: {type: 'string', enum: ['a', 'b']},
    // the same, except for the way it refers to `Same`
    Like: {type: 'array', items: {$ref: '#/definitions/Same'}, title: 'Like'},
    Id: {type: 'string'},
  },
  $defs: {
    New: {type: 'object', properties: {c: {type: 'number'}}, additionalProperties: false},
    Shared: {type: 'object', properties: {d: {type: 'number'}}, additionalProperties: false},
    Same: {type: 'string', enum: ['a', 'b']},
    Like: {type: 'array', items: {$ref: '#/$defs/Same'}, title: 'Like'},
    Id: {type: 'number'},
  },
}
