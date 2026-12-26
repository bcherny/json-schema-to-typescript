/**
 * A `const` holds instance data, so what looks like a schema in there is not one: the type has the value as is.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.3
 */
export const input = {
  title: 'ConstObjectValue',
  type: 'object',
  properties: {
    tsconfig: {const: {cfg: {extends: './tsconfig.base.json', strict: true}}},
    presets: {const: [{extends: 'base'}]},
    defs: {const: [{definitions: {a: 1}}]},
    nested: {const: {x: {definitions: {a: {type: 'string'}}}}},
    schema: {const: {type: 'object', properties: {id: {type: 'string', required: false}}, minItems: 1}},
    choice: {enum: [{extends: 'base'}, {definitions: {a: 1}}]},
  },
  additionalProperties: false,
}

export const options = {
  format: false,
}
