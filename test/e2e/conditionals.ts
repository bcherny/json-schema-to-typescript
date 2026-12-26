/**
 * `if`, `then` and `else`: https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2
 */
const kind = {enum: ['circle', 'square', 'dot']}
const is = (value: unknown) => ({properties: {kind: {const: value}}})
const size = {properties: {size: {type: 'number'}}, required: ['size']}

export const input = {
  title: 'Conditionals',
  type: 'object',
  definitions: {
    Circle: {type: 'object', properties: {kind: {const: 'circle'}, radius: {type: 'number'}}, required: ['kind']},
    Square: {type: 'object', properties: {side: {type: 'number'}}},
  },
  properties: {
    // without a `kind`, the `if` holds too
    optional: {type: 'object', properties: {kind}, if: is('circle'), then: size},
    required: {type: 'object', properties: {kind}, required: ['kind'], if: is('circle'), then: size, else: {}},
    closed: {
      type: 'object',
      properties: {kind, size: {type: 'number'}},
      required: ['kind'],
      additionalProperties: false,
      if: is('dot'),
      then: {properties: {size: false}},
    },
    // one union for all of them
    several: {
      type: 'object',
      properties: {kind, name: {type: 'string'}},
      required: ['kind'],
      allOf: [
        {if: is('circle'), then: {$ref: '#/definitions/Circle'}},
        {if: is('square'), then: {$ref: '#/definitions/Square'}},
        {if: {properties: {kind: {enum: ['circle', 'square']}}}, then: {required: ['name']}},
      ],
    },
    elseIf: {
      type: 'object',
      properties: {kind},
      required: ['kind'],
      if: is('circle'),
      then: {$ref: '#/definitions/Circle'},
      else: {if: is('square'), then: {$ref: '#/definitions/Square'}, else: false},
    },
    present: {
      type: 'object',
      properties: {card: {type: 'string'}, address: {type: 'string'}},
      if: {required: ['card']},
      then: {required: ['address']},
    },
    // https://github.com/bcherny/json-schema-to-typescript/issues/426
    nextToARef: {$ref: '#/definitions/Circle', if: {required: ['radius']}, then: {required: ['unit']}},
    // the values aren't known, but one of the two applies
    either: {type: 'object', if: is('circle'), then: size, else: {$ref: '#/definitions/Square'}},
    ofAnyType: {if: {type: 'object'}, then: {$ref: '#/definitions/Square'}, else: {type: 'string'}},
    // TypeScript has no type for "any other string"
    openValues: {
      type: 'object',
      properties: {kind: {type: 'string'}, name: {type: 'string'}},
      allOf: [
        {if: is('circle'), then: size},
        {if: is('square'), then: {properties: {size: {type: 'string'}, name: {type: 'number'}, sides: {type: 'null'}}}},
      ],
    },
    // (the `name` would never be allowed)
    openValuesClosed: {
      type: 'object',
      properties: {kind: {type: 'string'}},
      additionalProperties: false,
      if: is('circle'),
      then: {properties: {name: {type: 'string'}}},
    },
    // says nothing about the type
    bounds: {
      type: 'object',
      properties: {kind, name: {type: 'string'}},
      if: is('dot'),
      then: {properties: {name: {maxLength: 1}}},
    },
    // 512 combinations
    tooMany: {
      type: 'object',
      allOf: 'abcdefghi'
        .split('')
        .map(_ => ({if: {required: [_]}, then: {required: [_ + '1'], properties: {[_ + '1']: {type: 'number'}}}})),
    },
    // `'circle'` isn't a `Shape`
    typeScriptEnum: {
      type: 'object',
      properties: {
        kind: {title: 'Shape', type: 'string', enum: ['circle', 'square'], tsEnumNames: ['Circle', 'Square']},
      },
      if: is('circle'),
      then: size,
    },
  },
  additionalProperties: false,
}
