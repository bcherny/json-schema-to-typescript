/**
 * What is declared on behalf of a definition that is split (its own keywords next to an `allOf`)
 * takes after the definition, not after the property that happens to refer to it first.
 */
export const input = {
  type: 'object',
  properties: {
    shirt: {$ref: '#/$defs/Size'},
    admin: {$ref: '#/$defs/Roles'},
    extensible: {$ref: '#/$defs/Extensible'},
  },
  additionalProperties: false,
  $defs: {
    // `Size` is the whole type, and the enum itself is `SizeEnum`
    Size: {
      type: 'string',
      enum: ['s', 'l'],
      tsEnumNames: ['Small', 'Large'],
      allOf: [{type: 'string'}],
    },
    // Its enum is `RolesItems`, not `AdminItems`
    Roles: {
      oneOf: [{type: 'array', items: {type: 'string', enum: ['a'], tsEnumNames: ['A']}}, {type: 'string'}],
      allOf: [{description: 'anything'}],
    },
    // The comment on `Extension` says that `Extensible` refers to it
    Extensible: {
      type: 'object',
      properties: {id: {type: 'string'}},
      patternProperties: {
        '^x-': {title: 'Extension', type: 'object', properties: {y: {type: 'string'}}, additionalProperties: false},
      },
      allOf: [{type: 'object', properties: {name: {type: 'string'}}}],
      additionalProperties: false,
    },
  },
}
