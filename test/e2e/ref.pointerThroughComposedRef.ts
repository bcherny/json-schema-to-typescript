/**
 * A `$ref` with siblings is rewritten to an `allOf` before dereferencing, which moves its `properties`
 * (and any `allOf` it had) one level down. A pointer to what they hold, or on through the `$ref`
 * itself, still finds it.
 */
export const input = {
  title: 'PointerThroughComposedRef',
  type: 'object',
  properties: {
    dog: {$ref: '#/definitions/Dog'},
    collar: {$ref: '#/definitions/Dog/properties/collar'},
    chip: {$ref: '#/definitions/Dog/allOf/0/properties/chip'},
    age: {$ref: '#/definitions/Pet/properties/age'},
    external: {$ref: 'test/resources/ComposedRef.json#/definitions/Dog/properties/collar'},
  },
  additionalProperties: false,
  definitions: {
    Animal: {type: 'object', properties: {age: {title: 'Age', type: 'number'}}, additionalProperties: false},
    Pet: {$ref: '#/definitions/Animal', description: 'An animal with a home'},
    Dog: {
      $ref: '#/definitions/Animal',
      allOf: [{type: 'object', properties: {chip: {title: 'Chip', type: 'integer'}}}],
      properties: {collar: {title: 'Collar', enum: ['red', 'blue']}},
    },
  },
}
