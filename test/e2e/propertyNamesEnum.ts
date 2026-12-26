// `propertyNames` with an enum was ignored, so the object was `{[k: string]: number}`.
// The enum names are the only keys, each typed by `additionalProperties` (#337).
export const input = {
  title: 'WorkingHours',
  type: 'object',
  additionalProperties: {type: 'number'},
  propertyNames: {$ref: '#/definitions/weekdays'},
  definitions: {
    weekdays: {
      type: 'string',
      enum: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
    },
  },
}
