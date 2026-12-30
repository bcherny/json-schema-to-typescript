/**
 * What `extends` another schema has the properties of that too, also with no name to declare it by.
 * `memberless` is just `Base`, but `Nullable` still needs `& {}`, which rules out `null`.
 * Of `anything` and `closed`, nothing can be added to `a`. `Node` is one of its own members, whose base adds nothing.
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
    node: {$ref: '#/definitions/Node'},
    anything: {...extending, extends: {title: 'Anything'}},
    closed: {...extending, extends: {title: 'Closed', type: 'object', additionalProperties: false}},
    union: {anyOf: [extending, {type: 'number'}]},
    memberless: {type: 'object', extends: [base]},
    memberlessOfNullable: {type: 'object', extends: {title: 'Nullable', type: ['object', 'null'], properties: {c: {}}}},
  },
  definitions: {
    Node: {
      anyOf: [
        {type: 'string'},
        {
          type: 'object',
          extends: {$ref: '#/definitions/Node'},
          properties: {children: {type: 'array', items: {$ref: '#/definitions/Node'}}},
        },
      ],
    },
  },
}

export const options = {
  additionalProperties: false,
}
