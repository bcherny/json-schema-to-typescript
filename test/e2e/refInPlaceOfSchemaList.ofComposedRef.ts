/**
 * A pointer to the `allOf` beside a `$ref` means the members written there. The `$ref` is made another
 * member of that `allOf`, and is not one of those.
 */
export const input = {
  title: 'OfComposedRef',
  type: 'object',
  properties: {
    inDocument: {allOf: {$ref: '#/definitions/Dog/allOf'}},
    inOther: {allOf: {$ref: 'test/resources/ComposedRef.json#/definitions/Puppy/allOf'}},
    throughRef: {allOf: {$ref: '#/definitions/Hound/allOf'}},
  },
  additionalProperties: false,
  definitions: {
    Animal: {title: 'Animal', type: 'object', properties: {age: {type: 'number'}}, additionalProperties: false},
    Tame: {title: 'Tame', type: 'object', properties: {owner: {type: 'string'}}, additionalProperties: false},
    Dog: {
      $ref: '#/definitions/Animal',
      allOf: [{$ref: '#/definitions/Tame'}],
      properties: {collar: {type: 'string'}},
    },
    Pet: {allOf: [{$ref: '#/definitions/Tame'}]},
    Hound: {$ref: '#/definitions/Pet', properties: {speed: {type: 'number'}}},
  },
}
