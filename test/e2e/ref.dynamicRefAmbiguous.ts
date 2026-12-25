/** What a `$dynamicRef` means depends on how it was reached; where a type can't say, it's `unknown` */
export const input = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://example.com/lists',
  title: 'Lists',
  type: 'object',
  properties: {strings: {$ref: 'strings'}, numbers: {$ref: 'numbers'}},
  additionalProperties: false,
  $defs: {
    strings: {$id: 'strings', title: 'Strings', $ref: 'list', $defs: {item: {$dynamicAnchor: 'item', type: 'string'}}},
    numbers: {$id: 'numbers', title: 'Numbers', $ref: 'list', $defs: {item: {$dynamicAnchor: 'item', type: 'number'}}},
    list: {
      $id: 'list',
      title: 'List',
      type: 'array',
      items: {$dynamicRef: '#item'},
      $defs: {item: {$dynamicAnchor: 'item'}},
    },
  },
}
