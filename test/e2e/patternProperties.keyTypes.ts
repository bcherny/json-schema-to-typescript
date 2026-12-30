/** @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.2 */
const name = () => ({type: 'string'})
const size = () => ({type: 'number'})

export const input = {
  title: 'KeyTypes',
  type: 'object',
  properties: {
    open: {type: 'object', patternProperties: {'^x-': name()}, additionalProperties: true},
    closed: {
      type: 'object',
      properties: {a: size(), 'x-size': size()},
      patternProperties: {'^x-': name(), _at$: size()},
      additionalProperties: false,
    },
    typedRest: {type: 'object', patternProperties: {'^x-': name()}, additionalProperties: size()},
    listed: {
      type: 'object',
      properties: {include: {const: 'all'}},
      patternProperties: {'^(in|ex)clude$': name(), '^(sort|group)_by_': name()},
      required: ['exclude'],
      additionalProperties: false,
    },
    listedTwice: {
      type: 'object',
      patternProperties: {'^(a|b)$': name(), '^(b|c)$': {enum: ['x', 1]}},
      additionalProperties: false,
    },
    escaped: {type: 'object', patternProperties: {'^`\\$\\{a\\}\\\\': name()}, additionalProperties: false},
    // What a key type can't say
    wider: {type: 'object', patternProperties: {'^x-[a-z]+$': name()}, additionalProperties: false},
    widerAndOther: {
      type: 'object',
      patternProperties: {'^x-[a-z]+$': name(), '^x-1': size(), '^y-': size()},
      additionalProperties: false,
    },
    widerAndTypedRest: {type: 'object', patternProperties: {'^x-[a-z]+$': name()}, additionalProperties: size()},
    widerAndOpen: {type: 'object', patternProperties: {'^x-[a-z]+$': name()}, additionalProperties: true},
    sameKeys: {
      type: 'object',
      patternProperties: {'^x-[a-z]+$': name(), '^x-\\d+$': size()},
      additionalProperties: false,
    },
    // A pattern for all keys leaves none to `additionalProperties`
    all: {type: 'object', patternProperties: {'.*': name(), '^x-': {enum: ['a']}}, additionalProperties: true},
    // TypeScript allows a key type once
    someOfTheSameKeys: {
      type: 'object',
      patternProperties: {'^(x|y)-': name(), '^x-': size()},
      additionalProperties: false,
    },
    // It can't say which keys, and the schema allows others
    widerAndUnsaid: {type: 'object', patternProperties: {'^x-[a-z]+$': name(), '^y-': size()}},
    // The types that the object doesn't use are still there to import
    declared: {
      type: 'object',
      properties: {a: size()},
      patternProperties: {'^a$': {title: 'OfListedKey', type: 'object'}, '.*': name()},
      additionalProperties: {title: 'OfNoKey', type: 'object'},
    },
    shared: {
      type: 'object',
      patternProperties: {'^(get|put)$': {$ref: '#/definitions/Shared', description: 'For this key'}},
      additionalProperties: false,
    },
    forbidden: {type: 'object', patternProperties: {'^x-': false}},
    forbiddenAndClosed: {type: 'object', patternProperties: {'^x-': false}, additionalProperties: false},
  },
  additionalProperties: false,
  definitions: {Shared: {type: 'object', description: 'Shared', properties: {a: size()}}},
}
