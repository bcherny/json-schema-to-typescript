/** A schema that `extends` one other, rather than a list of them: what is nested in that one is a schema too */
export const input = {
  title: 'Extending',
  type: 'object',
  extends: {
    title: 'Base',
    type: 'object',
    properties: {
      pairs: {type: 'array', items: {type: 'array', items: {type: 'string'}, minItems: 2, maxItems: 2}},
      named: {type: 'array', items: {id: 'Named', type: 'object', properties: {a: {type: 'string'}}}},
    },
  },
}

export const options = {
  additionalProperties: false,
}
