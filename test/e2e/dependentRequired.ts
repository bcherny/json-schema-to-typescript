/**
 * Properties that need others: https://json-schema.org/draft/2020-12/json-schema-validation#section-6.5.4
 */
const properties = {name: {type: 'string'}, card: {type: 'number'}, address: {type: 'string'}}

export const input = {
  title: 'DependentRequired',
  type: 'object',
  properties: {
    one: {type: 'object', properties, dependentRequired: {card: ['address']}},
    // as it was up to draft 7
    dependencies: {type: 'object', properties, dependencies: {card: ['address']}},
    eachOther: {
      title: 'EachOther',
      type: 'object',
      properties,
      dependentRequired: {card: ['address'], address: ['card']},
      additionalProperties: false,
    },
    // `card` is there, so `address` is, and so is `name`
    required: {
      type: 'object',
      properties,
      required: ['card'],
      dependentRequired: {card: ['address'], address: ['name']},
    },
    undeclared: {type: 'object', properties, dependentRequired: {name: ['nickname']}},
    // says nothing
    empty: {type: 'object', properties, dependentRequired: {card: [], name: ['name']}},
    // a schema isn't a list of properties, and is ignored
    schema: {type: 'object', properties, dependencies: {card: {required: ['address']}}},
    // `null` has no properties
    nullable: {type: ['object', 'null'], properties, dependentRequired: {card: ['address']}},
    open: {type: 'object', dependentRequired: {card: ['address']}},
    // TypeScript would have to try 64 combinations
    many: {
      type: 'object',
      dependentRequired: {a: ['x'], b: ['x'], c: ['x'], d: ['x'], e: ['x'], f: ['x']},
      additionalProperties: {type: 'number'},
    },
    manyTogether: {
      type: 'object',
      allOf: [
        {type: 'object', properties: {a: {}}, dependentRequired: {a: ['x'], b: ['x'], c: ['x']}},
        {type: 'object', properties: {d: {}}, dependentRequired: {d: ['x'], e: ['x'], f: ['x']}},
      ],
    },
    // (the `allOf` members are for objects, which `null` isn't)
    manyTogetherOrNull: {
      type: ['object', 'null'],
      allOf: [
        {properties: {a: {}}, dependentRequired: {a: ['x'], b: ['x'], c: ['x']}},
        {properties: {d: {}}, dependentRequired: {d: ['x'], e: ['x'], f: ['x']}},
      ],
    },
    extended: {
      title: 'Extended',
      extends: {title: 'Base', type: 'object', properties, dependencies: {card: ['address']}},
    },
  },
}
