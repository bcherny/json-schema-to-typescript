// `description: 12` reached the generator and threw `comment.split is not a function`.
export const input = {
  title: 'NonStringDescription',
  type: 'object',
  properties: {
    a: {type: 'string', description: 12},
  },
}

export const error = true
