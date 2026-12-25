import type {JSONSchema4} from 'json-schema'

/** `customName` is only ever given schema objects, and not those for which there is no type to name */
export const input = {
  title: 'SchemasOnly',
  type: 'object',
  properties: {
    any: {anyOf: [true, {type: 'string'}]},
    list: {type: 'array', items: {type: 'string'}, examples: [{title: 'NotASchema'}]},
  },
  additionalProperties: false,
}

export const options = {
  customName(schema: JSONSchema4, keyNameFromDefinition: string | undefined) {
    if (schema.title === 'NotASchema') {
      throw new Error('This is an example')
    }
    return 'title' in schema ? schema.title : keyNameFromDefinition
  },
}
