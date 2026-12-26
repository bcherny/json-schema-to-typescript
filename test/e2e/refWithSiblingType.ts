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
