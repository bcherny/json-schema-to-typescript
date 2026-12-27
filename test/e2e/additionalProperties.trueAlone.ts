// Any value is valid. Next to other schemas, it is there for the keys that they don't list.
// @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.3
const open = () => ({additionalProperties: true})

export const input = {
  type: 'object',
  properties: {
    alone: open(),
    inAnyOf: {anyOf: [{type: 'string'}, open()]},
    inAllOf: {allOf: [{properties: {a: {type: 'string'}}}, open()]},
    inExtends: {extends: open(), properties: {a: {type: 'string'}}},
    nextToType: {type: 'string', anyOf: [open(), {enum: ['a']}]},
  },
  additionalProperties: false,
}
