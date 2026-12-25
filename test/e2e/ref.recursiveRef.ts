/** `$recursiveRef` (2019-09): the outermost schema that has a `$recursiveAnchor`, else its own */
export const input = {
  $schema: 'https://json-schema.org/draft/2019-09/schema',
  $id: 'https://example.com/tree',
  $recursiveAnchor: true,
  title: 'Tree',
  type: 'object',
  properties: {
    value: {type: 'string'},
    children: {type: 'array', items: {$recursiveRef: '#'}},
  },
  additionalProperties: false,
}
