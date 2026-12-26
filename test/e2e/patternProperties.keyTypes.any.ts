// TypeScript checks these keys against `[k: string]` too, so that can't be `number`
export const input = {
  type: 'object',
  properties: {
    listed: {type: 'object', patternProperties: {'^(a|b)$': {}}, additionalProperties: {type: 'number'}},
    keyType: {type: 'object', patternProperties: {'^x-': {tsType: 'any'}}, additionalProperties: {type: 'number'}},
  },
  additionalProperties: false,
}

export const options = {
  unknownAny: false,
}
