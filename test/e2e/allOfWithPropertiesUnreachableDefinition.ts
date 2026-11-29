/**
 * A definition with both `properties` and `allOf` is named by its key as a whole
 * (`Dog = Animal & {...}`), not just its own properties, even when nothing `$ref`s it.
 */
export const input = {
  $defs: {
    Animal: {type: 'object', properties: {name: {type: 'string'}}, required: ['name']},
    Dog: {
      type: 'object',
      properties: {doesBark: {type: 'boolean'}},
      required: ['doesBark'],
      allOf: [{$ref: '#/$defs/Animal'}],
    },
  },
}

export const options = {unreachableDefinitions: true}
