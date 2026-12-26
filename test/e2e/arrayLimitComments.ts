/**
 * `@minItems` and `@maxItems` are only in the comment where the type doesn't already say so
 *
 * @see https://github.com/bcherny/json-schema-to-typescript/issues/536
 */
const string = {type: 'string'}
export const input = {
  title: 'ArrayLimits',
  type: 'object',
  properties: {
    pair: {description: 'A pair', type: 'array', items: [string, {type: 'number'}], minItems: 2, maxItems: 2},
    atLeastOne: {type: 'array', items: string, minItems: 1},
    upToTwo: {type: 'array', items: string, maxItems: 2},
    anything: {type: 'array', minItems: 2},
    empty: {type: 'array', maxItems: 0},
    maxTooBig: {description: 'Only the minimum shows', type: 'array', items: string, minItems: 1, maxItems: 1000},
    minBeyondItems: {type: 'array', items: [string], additionalItems: string, minItems: 3},
    any: {type: 'any', minItems: 1, maxItems: 2},
    shared: {$ref: '#/definitions/Shared'},
    sharedNarrowed: {$ref: '#/definitions/Shared', type: 'array'},
    custom: {type: 'array', tsType: 'Set<string>', minItems: 1, maxItems: 2},
  },
  additionalProperties: false,
  definitions: {
    Shared: {
      anyOf: [
        {title: 'Names', type: ['array', 'string'], items: string, minItems: 1, maxItems: 1000},
        {type: 'number'},
      ],
    },
  },
}
