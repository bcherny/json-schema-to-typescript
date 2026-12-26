/** `$anchor` (2019-09) names a place for a `$ref`, in this document or in another */
export const input = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'AnchorRef',
  type: 'object',
  properties: {
    home: {$ref: 'test/resources/Anchors.json#address'},
    owner: {$ref: '#person'},
    // Not anchors: a property that is named like the keyword, and an example of one
    $anchor: {type: 'string', examples: [{$anchor: 'person', type: 'null'}]},
  },
  additionalProperties: false,
  $defs: {
    Person: {
      $anchor: 'person',
      title: 'Person',
      type: 'object',
      properties: {parent: {$ref: '#person'}},
      additionalProperties: false,
    },
  },
}
