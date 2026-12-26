import type {JSONSchema4} from 'json-schema'

/**
 * `customName` is only ever given schema objects, and not those for which there is no type to name. A name
 * it gives is that schema's own, which an enum named after the array around it makes way for.
 */
export const input = {
  title: 'SchemasOnly',
  type: 'object',
  properties: {
    any: {anyOf: [true, {type: 'string'}]},
    list: {type: 'array', items: {type: 'string'}, examples: [{title: 'NotASchema'}]},
    roles: {type: 'array', items: {enum: ['a'], tsEnumNames: ['A']}},
    other: {type: 'object', properties: {id: {type: 'string'}}, additionalProperties: false, 'x-name': 'RolesItems'},
    colors: {type: 'array', items: {enum: ['b'], tsEnumNames: ['B']}},
    renamed: {title: 'ColorsItems', type: 'object', additionalProperties: false, 'x-name': 'Renamed'},
  },
  additionalProperties: false,
}

export const options = {
  customName(schema: JSONSchema4, keyNameFromDefinition: string | undefined) {
    if (schema.title === 'NotASchema') {
      throw new Error('This is an example')
    }
    return 'x-name' in schema ? schema['x-name'] : 'title' in schema ? schema.title : keyNameFromDefinition
  },
}
