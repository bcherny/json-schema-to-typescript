import {Options} from '../../src'

/**
 * `{"a": 1}` is valid here: `additionalProperties` doesn't apply to what `properties` lists.
 * TypeScript checks every property against the index signature, so that has to be `any` too.
 * It keeps its type in the others, whose keys do have to match it: `patternProperties` also
 * applies to the keys in `properties`, and `additionalProperties` to those of other schemas.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.2
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.3
 */
export const input = {
  title: 'UntypedProperty',
  type: 'object',
  properties: {
    a: {},
    b: {type: 'string'},
  },
  additionalProperties: {type: 'boolean'},
  definitions: {
    MatchesPattern: {
      type: 'object',
      properties: {'x-a': {}},
      patternProperties: {'^x-': {type: 'string'}},
      additionalProperties: false,
    },
    Inherits: {
      type: 'object',
      extends: {title: 'Base', type: 'object', properties: {a: {}}, additionalProperties: false},
      additionalProperties: {type: 'boolean'},
    },
    OnlyRequires: {
      allOf: [
        {type: 'object', properties: {a: {}}},
        {type: 'object', required: ['a'], additionalProperties: {type: 'boolean'}},
      ],
    },
  },
}

export const options: Partial<Options> = {
  unknownAny: false,
  unreachableDefinitions: true,
}
