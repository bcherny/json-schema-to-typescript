/** The same in a file that a `$ref` leads to: see definitionsAndDefs.ts */
export const input = {
  title: 'DefinitionsAndDefsExternalFile',
  type: 'object',
  properties: {
    both: {$ref: 'test/resources/DefinitionsAndDefs.json'},
  },
  additionalProperties: false,
}

export const options = {
  unreachableDefinitions: true,
}
