/*
 * What "Try it" shows for a row of a table in the docs. site.test.ts checks that each row has one, or is listed below as
 * one that can't.
 */

export interface Tryout {
  schema: object | boolean
  /** Besides the option that it is about */
  options?: Record<string, unknown>
}

const closed = {additionalProperties: false}

/** By the option's name in docs/options.md, with the value to switch it to */
export const OPTIONS: Record<string, Tryout & {value: unknown}> = {
  additionalProperties: {value: false, schema: {title: 'Person', properties: {name: {type: 'string'}}}},
  bannerComment: {value: '/* Made from person.json */', schema: {title: 'Name', type: 'string'}},
  declarationStyle: {
    value: 'type',
    options: closed,
    schema: {title: 'Person', properties: {name: {type: 'string'}}},
  },
  enableConstEnums: {
    value: false,
    schema: {title: 'Level', enum: [1, 2], tsEnumNames: ['Low', 'High']},
  },
  exportSchema: {
    value: true,
    options: closed,
    schema: {title: 'Person', properties: {name: {type: 'string', minLength: 1}}},
  },
  formatTypes: {
    value: {'date-time': 'Date'},
    options: closed,
    schema: {title: 'Post', properties: {written: {type: 'string', format: 'date-time'}}},
  },
  ignoreMinAndMaxItems: {
    value: true,
    options: closed,
    schema: {title: 'Team', properties: {members: {type: 'array', items: {type: 'string'}, minItems: 2}}},
  },
  inferStringEnumKeysFromValues: {
    value: true,
    options: closed,
    schema: {title: 'Shirt', properties: {size: {title: 'Size', type: 'string', enum: ['small', 'large']}}},
  },
  maxItems: {
    value: 2,
    schema: {title: 'Tags', type: 'array', items: {type: 'string'}, maxItems: 3},
  },
  readonly: {
    value: true,
    schema: {title: 'Person', properties: {friends: {type: 'array', items: {type: 'string'}}}},
  },
  readonlyKeyword: {
    value: true,
    options: closed,
    schema: {title: 'Person', properties: {id: {type: 'integer', readOnly: true}, name: {type: 'string'}}},
  },
  removeOptionalIfDefaultExists: {
    value: true,
    options: closed,
    schema: {title: 'Page', properties: {size: {type: 'integer', default: 20}, after: {type: 'string'}}},
  },
  strictIndexSignatures: {
    value: true,
    schema: {title: 'Ages', type: 'object', additionalProperties: {type: 'number'}},
  },
  style: {
    value: {semi: false, singleQuote: true},
    options: closed,
    schema: {title: 'Shirt', properties: {size: {enum: ['s', 'm', 'l']}}},
  },
  undefinedOptionalProperties: {
    value: true,
    options: closed,
    schema: {title: 'Person', properties: {name: {type: 'string'}}},
  },
  unknownAny: {value: false, options: closed, schema: {title: 'Message', properties: {body: {}}}},
  unreachableDefinitions: {
    value: false,
    schema: {title: 'Name', type: 'string', $defs: {Age: {type: 'integer'}}},
  },
}

/** These need files or functions of yours, or have a page of their own */
export const OPTIONS_WITHOUT = [
  'customName',
  'cwd',
  'declareExternallyReferenced',
  'validateFormats',
  'validators',
  '$refOptions',
]

/** By the text of the first cell in docs/json-schema.md */
export const KEYWORDS: Record<string, Tryout> = {
  'type: "object"': {schema: {title: 'Person', type: 'object', properties: {name: {type: 'string'}}}, options: closed},
  'type: "string", "number", "integer", "boolean", "null"': {
    schema: {title: 'Person', properties: {name: {type: 'string'}, age: {type: 'integer'}, isAdmin: {type: 'boolean'}}},
    options: closed,
  },
  'type: ["string", "null"]': {
    schema: {title: 'Person', properties: {nickname: {type: ['string', 'null']}}},
    options: closed,
  },
  'enum: ["a", 1], const: "a"': {
    schema: {title: 'Order', properties: {status: {enum: ['pending', 'shipped']}, version: {const: 2}}},
    options: closed,
  },
  'anyOf: [{enum: ["a"]}, {type: "string"}]': {
    schema: {title: 'Color', anyOf: [{enum: ['black', 'white']}, {type: 'string'}]},
  },
  required: {
    schema: {title: 'Person', properties: {name: {type: 'string'}, age: {type: 'integer'}}, required: ['name']},
    options: closed,
  },
  additionalProperties: {schema: {title: 'Ages', type: 'object', additionalProperties: {type: 'integer'}}},
  patternProperties: {
    schema: {
      title: 'Headers',
      type: 'object',
      patternProperties: {'^x-': {type: 'string'}},
      additionalProperties: false,
    },
  },
  'items: {…}': {
    schema: {title: 'Person', properties: {tags: {type: 'array', items: {type: 'string'}}}},
    options: closed,
  },
  'not: {required: ["a", "b"]}': {
    schema: {
      title: 'Search',
      type: 'object',
      properties: {before: {type: 'string'}, after: {type: 'string'}},
      not: {required: ['before', 'after']},
    },
    options: closed,
  },
  'not: {type: "null"}': {schema: {title: 'Id', type: ['string', 'null'], not: {type: 'null'}}},
  'not: {enum: ["a"]}': {schema: {title: 'Size', enum: ['s', 'm', 'l'], not: {enum: ['m']}}},
  'not: {}': {schema: {title: 'Person', properties: {password: {not: {}}}}, options: closed},
  'minItems, maxItems': {
    schema: {title: 'Tags', type: 'array', items: {type: 'string'}, minItems: 1, maxItems: 3},
  },
  'items: [A, B] or prefixItems: [A, B]': {
    schema: {
      title: 'Point',
      type: 'array',
      prefixItems: [{type: 'number'}, {type: 'number'}],
      items: false,
      minItems: 2,
    },
  },
  allOf: {
    schema: {
      title: 'Employee',
      allOf: [{$ref: '#/$defs/Person'}, {properties: {badge: {type: 'integer'}}}],
      $defs: {Person: {properties: {name: {type: 'string'}}}},
    },
    options: closed,
  },
  'anyOf, oneOf': {
    schema: {
      title: 'Source',
      oneOf: [
        {properties: {path: {type: 'string'}}, required: ['path'], additionalProperties: false},
        {properties: {git: {type: 'string'}}, required: ['git'], additionalProperties: false},
      ],
    },
  },
  $ref: {
    schema: {
      title: 'Order',
      properties: {billTo: {$ref: '#/$defs/Address'}, shipTo: {$ref: '#/$defs/Address'}},
      $defs: {Address: {properties: {city: {type: 'string'}}}},
    },
    options: closed,
  },
  'extends (draft 3)': {
    schema: {
      title: 'Employee',
      extends: {$ref: '#/definitions/Person'},
      properties: {badge: {type: 'integer'}},
      definitions: {Person: {properties: {name: {type: 'string'}}}},
    },
    options: closed,
  },
  'description, deprecated': {
    schema: {title: 'Person', properties: {fax: {type: 'string', description: 'With area code', deprecated: true}}},
    options: closed,
  },
  default: {schema: {title: 'Page', properties: {size: {type: 'integer', default: 20}}}, options: closed},
  'true or false as a schema': {schema: {title: 'Box', properties: {content: true, lid: false}}, options: closed},
  propertyNames: {
    schema: {
      title: 'Hours',
      type: 'object',
      propertyNames: {enum: ['sat', 'sun']},
      additionalProperties: {type: 'integer'},
    },
  },
  '$id, $anchor': {
    schema: {
      title: 'Order',
      properties: {shipTo: {$ref: '#address'}},
      $defs: {Address: {$anchor: 'address', properties: {city: {type: 'string'}}}},
    },
    options: closed,
  },
  readOnly: {
    schema: {title: 'Person', properties: {id: {type: 'integer', readOnly: true}}},
    options: {...closed, readonlyKeyword: true},
  },
  $defs: {
    schema: {
      title: 'Order',
      properties: {shipTo: {$ref: '#/$defs/Address'}},
      $defs: {Address: {properties: {city: {type: 'string'}}}},
    },
    options: closed,
  },
  '$ref next to other keywords': {
    schema: {
      title: 'Order',
      properties: {shipTo: {$ref: '#/$defs/Address', required: ['city']}},
      $defs: {Address: {properties: {city: {type: 'string'}}}},
    },
    options: closed,
  },
  'unevaluatedProperties, unevaluatedItems': {
    schema: {title: 'Person', type: 'object', properties: {name: {type: 'string'}}, unevaluatedProperties: false},
  },
  dependentRequired: {
    schema: {
      title: 'Payment',
      type: 'object',
      properties: {card: {type: 'string'}, address: {type: 'string'}},
      dependentRequired: {card: ['address']},
    },
    options: closed,
  },
  dependentSchemas: {
    schema: {
      title: 'Payment',
      type: 'object',
      properties: {card: {type: 'string'}, address: {type: 'string'}},
      dependentSchemas: {card: {required: ['address']}},
    },
    options: closed,
  },
  'if, then, else': {
    schema: {
      title: 'Message',
      type: 'object',
      properties: {by: {enum: ['email', 'post']}, to: {type: 'string'}},
      required: ['by'],
      if: {properties: {by: {const: 'email'}}},
      then: {required: ['to']},
    },
    options: closed,
  },
  '$dynamicRef, $recursiveRef': {
    schema: {
      title: 'Tree',
      $dynamicAnchor: 'node',
      properties: {children: {type: 'array', items: {$dynamicRef: '#node'}}},
    },
    options: closed,
  },
}

/** JSON as in the docs: on one line where that is short */
export function toJSON(value: unknown, indent = ''): string {
  const inner = `${indent}  `
  if (typeof value !== 'object' || value === null) {
    return JSON.stringify(value)
  }
  const isList = Array.isArray(value)
  const [open, close] = isList ? '[]' : '{}'
  const parts = (indent: string | undefined) =>
    Object.entries(value).map(([key, _]) => {
      const text = indent === undefined ? short(_) : toJSON(_, indent)
      return isList ? text : `${JSON.stringify(key)}: ${text}`
    })
  const line = `${open}${parts(undefined).join(', ')}${close}`
  // (a whole schema is easier to edit on several lines)
  if (line.length + indent.length <= (indent ? 50 : 24)) {
    return line
  }
  return `${open}\n${parts(inner)
    .map(_ => inner + _)
    .join(',\n')}\n${indent}${close}`
}

function short(value: unknown): string {
  if (typeof value !== 'object' || value === null) {
    return JSON.stringify(value)
  }
  return Array.isArray(value)
    ? `[${value.map(short).join(', ')}]`
    : `{${Object.entries(value)
        .map(([key, _]) => `${JSON.stringify(key)}: ${short(_)}`)
        .join(', ')}}`
}
