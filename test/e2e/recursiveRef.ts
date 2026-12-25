// `$recursiveRef: "#"` was ignored, so `next` came out `unknown`. It is the same
// pointer as `$ref: "#"`, which already emits the recursive type.
export const input = {
  title: 'Node',
  $recursiveAnchor: true,
  type: 'object',
  additionalProperties: false,
  properties: {
    next: {$recursiveRef: '#'},
    child: {$recursiveRef: '#/$defs/Leaf'},
  },
  $defs: {
    Leaf: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: {type: 'string'},
      },
    },
  },
}
