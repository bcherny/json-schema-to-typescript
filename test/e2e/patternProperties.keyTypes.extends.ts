// An interface can't extend one with a key type if its own properties contradict that, so it is an intersection then
const base = {$ref: '#/definitions/Base'}
const base2 = {$ref: '#/definitions/Base2'}

export const input = {
  type: 'object',
  properties: {
    property: {title: 'Property', extends: base, properties: {'x-a': {type: 'number'}}},
    typedRest: {title: 'TypedRest', extends: base, additionalProperties: {type: 'number'}},
    pattern: {title: 'Pattern', extends: base, patternProperties: {'^x-a': {type: 'number'}}},
    twoBases: {title: 'TwoBases', extends: [base, base2], properties: {a: {type: 'number'}}},
    grandchild: {
      title: 'Grandchild',
      extends: {title: 'Child', extends: base, properties: {b: {type: 'number'}}},
      properties: {'x-b': {type: 'boolean'}},
    },
    otherKeys: {title: 'OtherKeys', extends: base, properties: {a: {type: 'number'}}},
  },
  additionalProperties: false,
  definitions: {
    Base: {type: 'object', patternProperties: {'^x-': {type: 'string'}}},
    Base2: {type: 'object', properties: {'x-size': {type: 'number'}}},
  },
}
