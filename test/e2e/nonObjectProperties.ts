// `properties: "a"` was read as a map, so the string index `0` became a property
// typed as the letter `"a"`. An array or `null` was ignored.
export const input = {
  title: 'NonObjectProperties',
  type: 'object',
  properties: 'a',
}

export const error = true
