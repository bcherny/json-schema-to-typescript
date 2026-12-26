// `$dynamicRef: "#node"` was ignored, so `n` came out `unknown`. `$dynamicAnchor: "node"`
// is the plain-name target, the same fragment `$ref: "#node"` uses for `$anchor`.
export const input = {
  title: 'DynamicRef',
  type: 'object',
  additionalProperties: false,
  properties: {
    n: {$dynamicRef: '#node'},
    tree: {$dynamicRef: '#'},
  },
  $defs: {
    Node: {$dynamicAnchor: 'node', type: 'string'},
  },
}
