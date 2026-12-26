/**
 * The `additionalProperties` option doesn't close a base that has no properties: `{[k: string]: never}` would
 * reject every property of the types that extend it. (`Closed` says so itself, and is.)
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
    closed: {
      title: 'Closed',
      type: 'object',
      extends: {title: 'ClosedBase', type: 'object', additionalProperties: false},
    },
    // accepts only `{}`, like its base
    memberless: {title: 'Memberless', type: 'object', extends: {title: 'MemberlessBase', type: 'object'}},
    notABase: {title: 'NotABase', type: 'object'},
  },
}

export const options = {
  additionalProperties: false,
}
