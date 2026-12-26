/** `$dynamicRef` (2020-12) to an anchor that the root fills in: a list, made a list of strings */
export const input = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://example.com/strings',
  title: 'Strings',
  type: 'object',
  properties: {list: {$ref: 'list'}},
  additionalProperties: false,
  $defs: {
    item: {$dynamicAnchor: 'item', title: 'StringItem', type: 'string'},
    list: {
      $id: 'list',
      title: 'List',
      type: 'array',
      items: {$dynamicRef: '#item'},
      $defs: {item: {$comment: 'What an item is unless told otherwise', $dynamicAnchor: 'item'}},
    },
  },
}
