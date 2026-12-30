// A closed base with a pattern whose keys are not allowed (`false`) is not the closed empty object: it has a
// property. So the child keeps its `extends`. The pattern adds nothing, as no other keys are allowed either.
export const input = {
  title: 'Child',
  type: 'object',
  extends: [
    {
      title: 'Base',
      type: 'object',
      properties: {
        a: {type: 'string'},
      },
      patternProperties: {
        '^x-': false,
      },
      additionalProperties: false,
    },
  ],
  properties: {
    x: {type: 'string'},
  },
  required: ['x'],
  additionalProperties: false,
}
