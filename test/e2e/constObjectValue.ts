// A `const` holds a value, not a schema, so it is printed as it is even where it contains
// schema keywords: https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.3
export const input = {
  title: 'ConstObjectValue',
  type: 'object',
  properties: {
    tsconfig: {const: {cfg: {extends: './tsconfig.base.json', strict: true}}},
    presets: {const: [{extends: 'base'}]},
    defs: {const: [{definitions: {a: 1}}]},
    nested: {const: {x: {definitions: {a: {type: 'string'}}}}},
    both: {const: {definitions: {k: 1}, $defs: {k: 2}}},
    choice: {enum: [{extends: 'base'}, {definitions: {a: 1}}]},
  },
  additionalProperties: false,
}

export const options = {
  format: false,
}
