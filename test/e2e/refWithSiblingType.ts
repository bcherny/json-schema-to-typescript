/**
 * A `type` beside a `$ref`. One that repeats the target's needs no copy of the target, and one that adds
 * `null` makes a union with it, whether or not the target refers to itself, and in any order.
 */
export const input = {
  title: 'RefWithSiblingType',
  type: 'object',
  properties: {
    first: {$ref: '#/definitions/node', type: 'object', description: 'The first node'},
    last: {$ref: '#/definitions/node', type: ['object', 'null']},
    plain: {$ref: '#/definitions/node'},
    // through an alias, and one that says its type itself
    alias: {$ref: '#/definitions/alias', type: 'object'},
    typedAlias: {$ref: '#/definitions/typedAlias', type: 'object'},
    untyped: {$ref: '#/definitions/untyped', type: 'object'},
    // the comment is the target's
    email: {$ref: '#/definitions/email', type: ['string', 'null']},
    ownComment: {$ref: '#/definitions/email', type: ['string', 'null'], description: 'Where to send the bill'},
    alreadyNullable: {$ref: '#/definitions/nullable', type: ['string', 'null']},
    // through a definition whose `$ref` gets moved into a union with null
    member: {$ref: '#/definitions/maybe/properties/next'},
    notNull: {$ref: '#/definitions/maybe', type: 'object'},
    onlyNull: {$ref: '#/definitions/untypedUnion', type: ['null']},
    nullableLabels: {
      $ref: '#/definitions/node',
      type: ['object', 'null'],
      additionalProperties: {type: 'string'},
    },
    // says nothing about a string
    notAnObject: {$ref: '#/definitions/email', additionalProperties: {type: 'string'}},
    // the property stays required
    draft3: {$ref: '#/definitions/email', type: ['string', 'null'], required: true},
    // the copy of `list` that `parent.children` needs is made while `list` is being read
    list: {$ref: '#/definitions/list', type: 'array'},
    // not the target's type: left to the merged copy
    narrower: {$ref: '#/definitions/nullable', type: 'string'},
    // an index signature is one more thing to intersect with
    labels: {$ref: '#/definitions/node', type: 'object', additionalProperties: {type: 'string'}},
  },
  additionalProperties: false,
  definitions: {
    node: {
      type: 'object',
      properties: {
        next: {$ref: '#/definitions/node', type: ['object', 'null']},
        previous: {$ref: '#/definitions/node', type: 'object'},
      },
      additionalProperties: false,
    },
    alias: {$ref: '#/definitions/node', description: 'Another name'},
    typedAlias: {$ref: '#/definitions/node', type: 'object', description: 'Another name'},
    untyped: {properties: {a: {type: 'string'}}, additionalProperties: false},
    email: {type: 'string', description: 'An email address'},
    nullable: {type: ['string', 'null']},
    maybe: {$ref: '#/definitions/node', type: ['object', 'null']},
    untypedUnion: {anyOf: [{type: 'string'}, {type: 'null'}]},
    list: {type: 'array', items: {$ref: '#/definitions/parent'}},
    parent: {
      type: 'object',
      properties: {children: {$ref: '#/definitions/list', minItems: 1}},
      additionalProperties: false,
    },
    // the schema with an index signature refers to the one that it is in
    tree: {
      type: 'object',
      additionalProperties: {$ref: '#/definitions/tree', additionalProperties: {type: 'string'}},
    },
  },
}

export const options = {
  unreachableDefinitions: true,
}
