import {Options} from '../../src'

/**
 * https://github.com/bcherny/json-schema-to-typescript/issues/311
 *
 * Nothing here is from another file, so `declareExternallyReferenced: false` leaves nothing out:
 * not a subschema named by its `title`, nor a definition.
 */
export const input = {
  title: 'Package',
  type: 'object',
  properties: {
    template: {title: 'Template', type: 'string', description: 'Name of the template'},
    configuration: {title: 'Configuration', type: 'object', properties: {}},
    author: {$ref: '#/definitions/Person'},
    reviewers: {title: 'Reviewers', type: 'array', items: {$ref: '#/definitions/Person'}},
  },
  required: ['template'],
  additionalProperties: false,
  definitions: {
    Person: {
      type: 'object',
      properties: {manager: {$ref: '#/definitions/Person'}},
      additionalProperties: false,
    },
  },
}

export const options: Partial<Options> = {
  declareExternallyReferenced: false,
}
