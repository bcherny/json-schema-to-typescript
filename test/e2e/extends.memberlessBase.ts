/**
 * The `additionalProperties` option doesn't close an object that names no keys: `{[k: string]: never}` would reject every
 * property of a type that extends it. As a base, it is `object`. One with an empty `properties` is only left open if it is
 * nothing but a base. (And `Closed` says so itself.)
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
    memberless: {title: 'Memberless', type: 'object', extends: {title: 'MemberlessBase', type: 'object'}},
    notABase: {title: 'NotABase', type: 'object'},
    // (a copy is made of its first member)
    copied: {
      type: 'object',
      anyOf: [{type: ['object', 'null']}, {type: 'object', properties: {a: {type: 'string'}}}],
    },
    enum: {
      title: 'Enum',
      extends: {title: 'EnumBase', properties: {}, enum: [{a: 'x'}]},
      properties: {a: {type: 'string'}},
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
