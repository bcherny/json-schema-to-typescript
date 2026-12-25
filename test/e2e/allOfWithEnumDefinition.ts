/**
 * A referenced definition that is an enum next to an `allOf`: the definition's key names the whole
 * type, and the enum declared for its members is named after the definition too, not after a property.
 */
export const input = {
  type: 'object',
  properties: {
    shirt: {$ref: '#/$defs/Size'},
    trousers: {$ref: '#/$defs/Size'},
  },
  additionalProperties: false,
  $defs: {
    Size: {
      type: 'string',
      enum: ['s', 'l'],
      tsEnumNames: ['Small', 'Large'],
      allOf: [{type: 'string'}],
    },
  },
}
