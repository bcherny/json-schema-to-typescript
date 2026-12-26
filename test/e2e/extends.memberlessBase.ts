/**
 * The `additionalProperties` option doesn't close a base that has no properties: `{[k: string]: never}` would
 * reject every property of the types that extend it. (`Closed` says so itself, and is. And so is what is in
 * use as a type of its own, or as the only thing that a type is made of.)
 */
export const input = {
  title: 'Extending',
  type: 'object',
  properties: {
    single: {
      title: 'Single',
      type: 'object',
      extends: {title: 'SingleBase', type: 'object'},
      properties: {a: {type: 'string'}},
    },
    list: {
      title: 'List',
      type: 'object',
      extends: [{title: 'ListBase', type: 'object'}],
      properties: {a: {type: 'string'}},
    },
    untyped: {title: 'Untyped', extends: {title: 'UntypedBase', properties: {}}, properties: {a: {type: 'string'}}},
    // (both hold the same base)
    held: {$ref: '#/definitions/Held'},
    heldTwice: {$ref: '#/definitions/Held', type: 'object'},
    closed: {
      title: 'Closed',
      type: 'object',
      extends: {title: 'ClosedBase', type: 'object', additionalProperties: false},
    },
    memberless: {title: 'Memberless', type: 'object', extends: [{title: 'MemberlessBase', type: 'object'}]},
    notABase: {title: 'NotABase', type: 'object'},
    // (its first member is no base, though a copy of it is made)
    copied: {
      type: 'object',
      anyOf: [{type: ['object', 'null']}, {type: 'object', properties: {a: {type: 'string'}}}],
    },
    notJustABase: {$ref: '#/definitions/NotJustABase'},
    another: {
      title: 'Another',
      type: 'object',
      extends: {$ref: '#/definitions/NotJustABase'},
      properties: {a: {type: 'string'}},
    },
  },
  definitions: {
    Held: {type: 'object', extends: {title: 'HeldBase', type: 'object'}, properties: {a: {type: 'string'}}},
    NotJustABase: {type: 'object'},
  },
}

export const options = {
  additionalProperties: false,
}
