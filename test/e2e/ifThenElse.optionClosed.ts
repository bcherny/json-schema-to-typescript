/** The option closes objects, but not to properties that only a `then`, `else` or `if` names */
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
    // a pattern has to be allowed too
    labels: {
      type: 'object',
      properties: {name: {type: 'string'}},
      dependentSchemas: {name: {properties: {color: {type: 'string'}}, patternProperties: {'^x-': {type: 'number'}}}},
    },
    // so are the names here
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
  },
}

export const options = {
  additionalProperties: false,
}
