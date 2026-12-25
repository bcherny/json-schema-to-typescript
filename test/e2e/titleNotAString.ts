// The schema of a definition called `title` sits where a title would. (With `unreachableDefinitions`,
// `common` is read as a schema.)
export const input = {
  type: 'object',
  definitions: {common: {title: {type: 'string'}}},
  properties: {
    a: {title: 404, type: 'object', properties: {b: {type: 'string'}}},
  },
  required: 'a',
}

export const options = {
  unreachableDefinitions: true,
}
