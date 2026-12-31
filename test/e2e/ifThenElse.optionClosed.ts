/** The option closes objects, but not one where only a `then`, `else` or `if` names some property */
const when = (type: string, then: object) => ({if: {properties: {type: {const: type}}, required: ['type']}, then})

export const input = {
  title: 'Site',
  type: 'object',
  properties: {
    version: {enum: [1, 2]},
    routes: {type: 'array', items: {$ref: '#/definitions/route'}},
    shortcut: {$ref: '#/definitions/shortcut'},
    server: {$ref: '#/definitions/server'},
    labels: {$ref: '#/definitions/labels'},
    payment: {$ref: '#/definitions/payment'},
    limits: {$ref: '#/definitions/limits'},
    list: {$ref: '#/definitions/list'},
    closed: {$ref: '#/definitions/closed'},
    nullable: {$ref: '#/definitions/nullable'},
    listed: {$ref: '#/definitions/listed'},
    nested: {$ref: '#/definitions/nested'},
    tested: {$ref: '#/definitions/tested'},
    forbidden: {$ref: '#/definitions/forbidden'},
    copies: {$ref: '#/definitions/copies'},
    uses: {$ref: '#/definitions/uses'},
    shared: {$ref: '#/definitions/shared'},
    values: {$ref: '#/definitions/values'},
    evaluated: {$ref: '#/definitions/evaluated'},
  },
  required: ['version'],
  if: {properties: {version: {const: 2}}},
  then: {properties: {theme: {type: 'string'}}, required: ['theme']},
  definitions: {
    route: {
      type: 'object',
      properties: {route: {type: 'string'}, type: {enum: ['text', 'uri']}},
      required: ['route', 'type'],
      allOf: [
        when('text', {properties: {content: {type: 'string'}}, required: ['content']}),
        when('uri', {properties: {source: {type: 'string'}}, required: ['source']}),
      ],
    },
    // no properties of its own: used to accept only `{}`
    shortcut: {
      type: 'object',
      if: {properties: {global: {const: true}}, required: ['global']},
      then: {
        properties: {global: {type: 'boolean'}, key: {type: 'string', pattern: '^Ctrl'}},
        additionalProperties: false,
      },
      else: {properties: {global: {type: 'boolean'}, key: {type: 'string'}}, additionalProperties: false},
    },
    // the `if` is beside the object
    server: {
      allOf: [
        {type: 'object', properties: {tls: {type: 'boolean'}}, required: ['tls']},
        {if: {properties: {tls: {const: true}}}, then: {properties: {certificate: {type: 'string'}}}},
      ],
    },
    // so do patterns count
    labels: {
      type: 'object',
      properties: {name: {type: 'string'}},
      dependentSchemas: {name: {properties: {color: {type: 'string'}}, patternProperties: {'^x-': {type: 'number'}}}},
    },
    // and the names here
    payment: {type: 'object', dependentRequired: {card: ['address']}},
    // these say nothing of certain properties, or something of all: they stay open
    limits: {type: 'object', if: {minProperties: 2}, then: {maxProperties: 4}},
    list: {
      type: 'object',
      properties: {name: {type: 'string'}},
      if: {required: ['name']},
      then: {additionalProperties: {type: 'string'}},
    },
    // the schema closes this one itself
    closed: {
      type: 'object',
      properties: {name: {type: 'string'}},
      additionalProperties: false,
      if: {required: ['name']},
      then: {properties: {color: {type: 'string'}}},
    },
    nullable: {
      type: ['object', 'null'],
      properties: {type: {enum: ['a', 'b']}},
      required: ['type'],
      ...when('a', {properties: {size: {type: 'number'}}}),
    },
    // the schema lists all that the conditions name: closed
    listed: {
      type: 'object',
      properties: {type: {enum: ['a', 'b']}, size: {type: 'number'}},
      required: ['type'],
      allOf: [when('a', {required: ['size']})],
    },
    // only the inner object stays open
    nested: {
      type: 'object',
      properties: {type: {enum: ['a', 'b']}, inner: {type: 'object', properties: {x: {type: 'string'}}}},
      required: ['type'],
      ...when('a', {properties: {inner: {properties: {y: {type: 'string'}}}}}),
    },
    // the `if` names more of what the `then` describes
    tested: {
      type: 'object',
      properties: {type: {enum: ['a', 'b']}},
      required: ['type'],
      if: {properties: {type: {const: 'a'}, item: {required: ['mode']}}},
      then: {properties: {item: {type: 'object', properties: {x: {type: 'string'}}}}},
    },
    // no object can have it
    forbidden: {type: 'object', properties: {name: {type: 'string'}}, if: {required: ['old']}, then: false},
    // each adds to the same definition, which stays closed
    copies: {
      type: 'object',
      properties: {
        base: {$ref: '#/definitions/base'},
        one: {$ref: '#/definitions/base', dependentRequired: {a: ['b']}},
        two: {$ref: '#/definitions/base', dependentRequired: {c: ['d']}},
      },
    },
    // only the first use of the definition stays open
    uses: {
      type: 'object',
      properties: {first: {$ref: '#/definitions/base'}, second: {$ref: '#/definitions/base'}},
      if: {required: ['second']},
      then: {properties: {first: {required: ['size']}}},
    },
    // the condition is a definition
    shared: {type: 'object', allOf: [{$ref: '#/definitions/base'}, {$ref: '#/definitions/condition'}]},
    condition: {if: {required: ['name']}, then: {properties: {color: {type: 'string'}}}},
    // in a union, a map and a list
    values: {
      type: 'object',
      properties: {
        type: {enum: ['a', 'b']},
        union: {anyOf: [{type: 'object', properties: {x: {type: 'string'}}}, {type: 'null'}]},
        map: {type: 'object', additionalProperties: {type: 'object', properties: {x: {type: 'string'}}}},
        list: {type: 'array', items: {type: 'object', properties: {x: {type: 'string'}}}},
      },
      ...when('a', {
        properties: {
          union: {properties: {y: {type: 'string'}}},
          map: {additionalProperties: {properties: {y: {type: 'string'}}}},
          list: {items: {properties: {y: {type: 'string'}}}},
        },
      }),
    },
    // the schema closes this one itself too
    evaluated: {
      type: 'object',
      properties: {name: {type: 'string'}},
      dependentRequired: {name: ['size']},
      unevaluatedProperties: false,
    },
    base: {type: 'object', properties: {name: {type: 'string'}}},
  },
}

export const options = {
  additionalProperties: false,
}
