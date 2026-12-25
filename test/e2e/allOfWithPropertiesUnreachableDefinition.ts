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
    // The same split happens next to an `anyOf`/`oneOf`...
    Pet: {
      type: 'object',
      properties: {owner: {type: 'string'}},
      anyOf: [{$ref: '#/$defs/Animal'}, {type: 'object', properties: {id: {type: 'number'}}, required: ['id']}],
    },
    // ...for a list of types...
    NameOrAnimal: {
      type: ['object', 'string'],
      properties: {alias: {type: 'string'}},
      allOf: [{anyOf: [{$ref: '#/$defs/Animal'}, {type: 'string'}]}],
    },
    // ...and for an enum, which keeps the name for itself: code refers to its members by it (`Size.Small`)
    Size: {
      type: 'string',
      enum: ['s', 'l'],
      tsEnumNames: ['Small', 'Large'],
      allOf: [{type: 'string'}],
    },
  },
}

export const options = {unreachableDefinitions: true}
