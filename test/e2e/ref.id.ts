/**
 * A subschema's `$id` makes it a resource of its own: a `$ref` can name it, relative to the `$id`
 * around the reference, and a `#/...` inside it starts there. What names no `$id` is a file still.
 */
export const input = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://example.com/schemas/order',
  title: 'Order',
  type: 'object',
  properties: {
    item: {$ref: 'item'},
    itemByPath: {$ref: '/schemas/item'},
    sku: {$ref: 'https://example.com/schemas/item#/$defs/sku'},
    file: {$ref: 'test/resources/ReferencedType.json'},
  },
  additionalProperties: false,
  $defs: {
    sku: {title: 'NotThisSku', type: 'boolean'},
    item: {
      $id: 'item',
      title: 'Item',
      type: 'object',
      properties: {sku: {$ref: '#/$defs/sku'}, parts: {type: 'array', items: {$ref: '#'}}},
      additionalProperties: false,
      $defs: {sku: {title: 'Sku', type: 'string'}},
    },
  },
}
