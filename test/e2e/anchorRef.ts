// Draft 2019-09 `$anchor: "foo"` is referenced as `$ref: "#foo"`. `$id: "#foo"` already
// resolved; `$anchor` was left untouched and compile() failed with a cycle error.
export const input = {
  title: 'AnchorRef',
  type: 'object',
  additionalProperties: false,
  properties: {
    fromDefs: {$ref: '#foo'},
    fromSibling: {$ref: '#bar'},
    barHost: {
      $anchor: 'bar',
      type: 'number',
    },
  },
  $defs: {
    Foo: {$anchor: 'foo', type: 'string'},
  },
}
