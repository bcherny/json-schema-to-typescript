export const input = {
  type: 'object',
  properties: {
    // Not `{}`, which allows every key
    onlyForbidden: {type: 'object', patternProperties: {'^x-': false}},
    wider: {type: 'object', patternProperties: {'^x-[a-z]+$': {type: 'string'}}},
  },
}

export const options = {
  additionalProperties: false,
}
