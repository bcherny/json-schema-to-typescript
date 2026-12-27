/** ref.pointerThroughComposedRef.ts, for a pointer into a root that is itself a `$ref` with siblings */
export const input = {
  $ref: '#/definitions/Base',
  properties: {
    first: {title: 'Item', type: 'object', properties: {name: {type: 'string'}}, additionalProperties: false},
    second: {$ref: '#/properties/first'},
  },
  definitions: {
    Base: {type: 'object', properties: {id: {type: 'number'}}},
  },
}
