/**
 * "One of these, or any other string". It is written `"a" | (string & {})`, because TypeScript reduces `"a" | string` to
 * `string`, and editors then suggest nothing. See test/suggestions.test.ts.
 */
const listed = () => ({enum: ['bash', 'pwsh']})
const described = () => [{const: 'a', description: 'The a'}, {const: 'b', description: 'The b'}, {minLength: 5}]

export const input = {
  type: 'object',
  definitions: {
    Shell: listed(),
    Text: {type: 'string'},
    OpenShell: {anyOf: [{$ref: '#/definitions/Shell'}, {type: 'string'}]},
  },
  properties: {
    inline: {anyOf: [listed(), {type: 'string'}]},
    withPattern: {anyOf: [listed(), {type: 'string', pattern: '^/'}]},
    nullable: {anyOf: [listed(), {type: ['string', 'null']}]},
    besideType: {type: 'string', anyOf: [listed(), {minLength: 5}]},
    nullableBesideType: {anyOf: [{type: 'string', anyOf: [listed(), {minLength: 5}]}, {type: 'null'}]},
    list: {type: 'array', items: {anyOf: [listed(), {type: 'string'}]}},
    map: {type: 'object', additionalProperties: {anyOf: [listed(), {type: 'string'}]}},
    namedList: {anyOf: [{$ref: '#/definitions/Shell'}, {type: 'string'}]},
    namedString: {anyOf: [listed(), {$ref: '#/definitions/Text'}]},
    bothNamed: {anyOf: [{$ref: '#/definitions/Shell'}, {$ref: '#/definitions/Text'}]},
    namedUnion: {$ref: '#/definitions/OpenShell'},
    namedUnionBesideType: {type: 'string', allOf: [{$ref: '#/definitions/OpenShell'}]},
    deprecatedBranch: {
      anyOf: [
        {type: 'string', deprecated: true, description: 'Old', anyOf: [listed(), {minLength: 5}]},
        {type: 'null'},
      ],
    },
    both: {allOf: [{anyOf: [listed(), {type: 'string'}]}, {anyOf: [{enum: ['zsh']}, {type: 'string'}]}]},
    bothWithName: {allOf: [{$ref: '#/definitions/OpenShell'}, {anyOf: [{enum: ['zsh']}, {type: 'string'}]}]},
    describedValues: {anyOf: [{type: 'null'}, {type: 'string', description: 'Any', anyOf: described()}]},
    mapOfDescribed: {type: 'object', additionalProperties: {type: 'string', anyOf: described()}},
    // these stay as they are
    onlyListed: {type: 'string', anyOf: [listed(), {const: 'zsh'}]},
    numbers: {anyOf: [{enum: [1, 2]}, {type: 'string'}]},
    // `string`, for any key, suggests nothing just because one key has a list
    labels: {type: 'object', properties: {shell: listed()}, additionalProperties: {type: 'string'}},
  },
  additionalProperties: false,
}
