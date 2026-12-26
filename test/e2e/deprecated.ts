const pet = {
  type: 'object',
  deprecated: true,
  properties: {
    name: {type: 'string'},
  },
  additionalProperties: false,
  allOf: [{$ref: '#/definitions/animal'}],
}

export const input = {
  $schema: 'http://json-schema.org/draft/2019-09/schema#',
  title: 'Example Schema',
  type: 'object',
  deprecated: true,
  description: 'comment',
  properties: {
    // https://github.com/bcherny/json-schema-to-typescript/issues/548
    firstName: {
      type: 'string',
      deprecated: true,
    },
    middleName: {
      type: 'string',
      deprecated: true,
      description: "Hi, my name's Doechii, this will be in a  comment",
    },
    lastName: {
      type: 'string',
      deprecated: false,
      description: 'nested comment',
    },
    // https://github.com/bcherny/json-schema-to-typescript/issues/540
    description: {
      type: 'string',
    },
    nickname: {
      $ref: '#/definitions/nickname',
    },
    title: {
      $ref: '#/definitions/honorific',
    },
    contact: {
      $ref: '#/definitions/contact',
    },
    // The same type twice: only its name is printed
    // A tag in the description could take what comes after it for its own text
    paths: {
      type: 'string',
      deprecated: true,
      description: 'Where to look.\nUsed to resolve @import declarations.',
    },
    // So could an unclosed link
    link: {type: 'string', deprecated: true, description: 'Use {@link Foo'},
    // Already says so, with a reason
    reason: {type: 'string', deprecated: true, description: '@deprecated Use `link` instead.'},
    list: {type: 'array', items: {type: 'string'}, minItems: 1, deprecated: true, description: 'Use `tree` instead.'},
    // Gets a name only because it refers to itself
    tree: {
      deprecated: true,
      oneOf: [{type: 'string'}, {type: 'array', items: {$ref: '#/properties/tree'}}],
      anyOf: [{type: 'string'}, {type: 'array', items: {$ref: '#/properties/tree'}}],
    },
    pets: {
      oneOf: [{$ref: '#/definitions/pet'}, {...pet}],
    },
    size: {
      oneOf: [{$ref: '#/definitions/size'}, {type: 'number'}],
    },
    // The whole of the first branch has no declaration for the tag to go on, so its own object keeps it
    branch: {
      oneOf: [
        {
          type: 'object',
          deprecated: true,
          properties: {a: {type: 'string'}},
          additionalProperties: false,
          allOf: [{type: 'object', properties: {b: {type: 'string'}}, additionalProperties: false}],
        },
        {type: 'string'},
      ],
    },
  },
  definitions: {
    // The enum is what gets declared
    size: {
      type: 'string',
      deprecated: true,
      enum: ['s'],
      tsEnumNames: ['Small'],
      allOf: [{type: 'string'}],
    },
    nickname: {
      type: 'string',
      deprecated: true,
    },
    honorific: {
      type: 'string',
      deprecated: true,
      description: 'comment on a type alias',
    },
    // An object next to an `anyOf` is an intersection, and the whole of it is deprecated
    contact: {
      type: 'object',
      deprecated: true,
      properties: {
        note: {type: 'string'},
      },
      anyOf: [{required: ['email']}, {required: ['phone']}],
      additionalProperties: false,
    },
    animal: {type: 'object', properties: {legs: {type: 'number'}}, additionalProperties: false},
    pet,
  },
  additionalProperties: false,
  required: ['firstName'],
}
