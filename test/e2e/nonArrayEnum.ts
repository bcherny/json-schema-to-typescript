// `enum: "x"` reached the parser and threw `schema.enum.map is not a function`.
export const input = {
  title: 'NonArrayEnum',
  enum: 'x',
}

export const error = true
