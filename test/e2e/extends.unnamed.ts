/**
 * What `extends` another schema has the properties of that too, also with no name to declare it by
 *
 * @see https://datatracker.ietf.org/doc/html/draft-zyp-json-schema-03#section-5.26
 */
const base = {title: 'Base', type: 'object', properties: {b: {type: 'string'}}}
const extending = {type: 'object', extends: base, properties: {a: {type: 'string'}}}
export const input = {
  title: 'Extending',
  type: 'object',
  properties: {
    untitled: extending,
    titleIsNoName: {...extending, title: '2024'},
    list: {type: 'array', items: extending},
    union: {anyOf: [extending, {type: 'number'}]},
  },
}

export const options = {
  additionalProperties: false,
}
