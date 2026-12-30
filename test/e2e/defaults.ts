/** What a property is if it is left out goes in its comment, unless it is long. See test/defaults.test.ts. */
const border = (enabled: boolean) => ({
  title: 'Border',
  type: 'object',
  properties: {enabled: {type: 'boolean', default: enabled}, color: {type: 'string', default: 'red'}},
})

export const input = {
  title: 'Defaults',
  type: 'object',
  definitions: {
    Age: {type: 'integer', default: 18, description: 'In years'},
    Size: {enum: ['s', 'm']},
  },
  properties: {
    plain: {type: 'string', default: 'a'},
    described: {type: 'boolean', default: false, description: 'Whether it is described'},
    nullable: {type: ['string', 'null'], default: null},
    list: {type: 'array', items: {type: 'string', description: 'A name'}, default: ['a', 'b']},
    object: {type: 'object', properties: {a: {type: 'number'}}, default: {a: 1}},
    limited: {type: 'array', items: {type: 'string'}, maxItems: 300, default: []},
    old: {type: 'number', default: 0, description: 'Old', deprecated: true},
    inDefinition: {$ref: '#/definitions/Age'},
    besideRef: {$ref: '#/definitions/Size', default: 'm'},
    // these say nothing of a default
    long: {type: 'string', default: 'x'.repeat(99)},
    ownWords: {type: 'string', default: 'a', description: 'A letter\n\n@default the first'},
    // the same type but for a default, so there is one, which leaves that out
    border: border(true),
    otherBorder: border(false),
    // in JSON, these escapes stand for the same
    escaped: {type: 'string', default: '*/ @see {@link x}'},
  },
  additionalProperties: false,
}
