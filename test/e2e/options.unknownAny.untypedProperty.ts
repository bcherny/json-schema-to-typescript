import {Options} from '../../src'

/**
 * `{"a": 1}` is valid here: `additionalProperties` doesn't apply to what `properties` lists.
 * TypeScript checks every property against the index signature, so that has to be `any` too.
 *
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
}

export const options: Partial<Options> = {
  unknownAny: false,
}
