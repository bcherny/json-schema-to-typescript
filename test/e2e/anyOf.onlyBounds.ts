// An `anyOf` or `oneOf` that says nothing about the type of an object leaves it an object
const bounds = () => [{minProperties: 1}, {description: 'No keys'}]

export const input = {
  title: 'OnlyBounds',
  type: 'object',
  properties: {
    object: {type: 'object', anyOf: bounds()},
    objectOrNull: {type: ['object', 'null'], oneOf: bounds()},
    // these keep their names
    phone: {title: 'Phone', type: 'string', oneOf: [{pattern: '^0'}, {pattern: '^[+]'}]},
    bag: {title: 'Bag', type: 'object', oneOf: bounds()},
  },
  additionalProperties: false,
}
