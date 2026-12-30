/**
 * Keywords beside a `$ref` that are merged into a target still being resolved, or reached through other
 * `$ref`s: nothing is lost on the way, and every `$ref` resolves.
 */
export const input = {
  title: 'MergedInCycles',
  type: 'object',
  properties: {
    json: {$ref: '#/definitions/json'},
    tree: {$ref: '#/definitions/tree'},
    // `minItems` applies to the array behind the alias
    atLeastOne: {$ref: '#/definitions/alias', type: 'array', minItems: 1},
    // stays `readonly` with a list of types
    readOnlyList: {$ref: '#/definitions/list', type: ['array', 'null'], readOnly: true},
    before: {$ref: '#/definitions/before'},
    after: {$ref: '#/definitions/after'},
  },
  additionalProperties: false,
  definitions: {
    // `before` and `after` are the same, on either side of what they refer to, and get the same type
    before: {
      type: 'object',
      properties: {value: {$ref: '#/definitions/extended', type: ['object', 'null']}},
      additionalProperties: false,
    },
    extended: {$ref: '#/definitions/base', properties: {b: {type: 'string'}}},
    base: {type: ['object', 'null'], properties: {a: {type: 'string'}}},
    after: {
      type: 'object',
      properties: {value: {$ref: '#/definitions/extended', type: ['object', 'null']}},
      additionalProperties: false,
    },
    // a sibling that holds another `$ref` to the same target
    json: {oneOf: [{$ref: '#/definitions/object'}, {type: 'string'}]},
    object: {
      type: 'object',
      properties: {
        child: {$ref: '#/definitions/json'},
        map: {$ref: '#/definitions/json', additionalProperties: {$ref: '#/definitions/json'}},
      },
    },
    // a sibling for a keyword that is a `$ref` in the target
    tree: {
      type: ['object', 'null'],
      properties: {
        left: {$ref: '#/definitions/tree'},
        right: {$ref: '#/definitions/tree', additionalProperties: {type: 'string'}},
      },
      additionalProperties: {$ref: '#/definitions/leaf'},
    },
    leaf: {type: 'string'},
    list: {type: 'array', items: {type: 'string'}},
    alias: {$ref: '#/definitions/list', type: 'array', description: 'Another name'},
  },
}

export const options = {
  readonlyKeyword: true,
}
