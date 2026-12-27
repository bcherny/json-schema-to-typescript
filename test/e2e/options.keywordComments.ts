// @see https://github.com/bcherny/json-schema-to-typescript/issues/237
const limits = {type: 'number', minimum: 0, maximum: 150, multipleOf: 0.5}

export const input = {
  title: 'KeywordComments',
  description: 'All of it',
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  definitions: {
    age: {description: 'Has a name, so the comment is on the type', ...limits},
  },
  properties: {
    described: {description: 'Age in years', ...limits, default: 18, examples: [18, 42]},
    undescribed: limits,
    draft4: {type: 'number', minimum: 0, exclusiveMinimum: true, exclusiveMaximum: false},
    text: {type: 'string', minLength: 2, maxLength: 5, pattern: '^[A-Z]+$', format: 'code'},
    age: {$ref: '#/definitions/age'},
    falsy: {type: 'boolean', default: false},
    nothing: {type: 'array', items: {type: 'string'}, uniqueItems: false},

    // The tags of items would be about the array, and must not hide what the items are
    items: {type: 'array', uniqueItems: true, items: {description: 'Score of a player', ...limits}},
    undescribedItems: {type: 'array', items: limits},
    titledItems: {type: 'array', items: {title: 'Score', ...limits}},
    tuple: {type: 'array', minItems: 2, maxItems: 2, items: {description: 'Side', ...limits}},
    long: {description: 'Many', type: 'array', maxItems: 300, uniqueItems: true, items: {type: 'string'}},

    // `@deprecated` stays where it is without the option
    old: {description: 'Old score', deprecated: true, ...limits},
    oldAndTagged: {description: 'Old score, see {@link described}', deprecated: true, ...limits},

    // Nothing in a value ends the comment, or starts another tag. It still means the same
    endsComment: {type: 'string', pattern: '^a*/b$', default: '*/', examples: ['*/ {']},
    startsTag: {type: 'string', pattern: '^by @\\w+$', default: 'by @me'},
    severalLines: {type: 'string', pattern: '^a\n@b$', default: 'a\n@b'},

    // A property can have the name of a keyword
    default: {type: 'string'},
    pattern: {type: 'string', pattern: '^x$'},
    minimum: limits,

    // Different limits, different types. The same limits, one type
    p1: {title: 'Point', type: 'object', additionalProperties: false, properties: {x: {type: 'number', minimum: 0}}},
    p2: {title: 'Point', type: 'object', additionalProperties: false, properties: {x: {type: 'number', minimum: 5}}},
    p3: {title: 'Point', type: 'object', additionalProperties: false, properties: {x: {type: 'number', minimum: 0}}},
  },
}

export const options = {
  keywordComments: true,
}
