// What `extends` allows without a name for the items, it allows with one. (An `interface` for them would not compile)
const string = {type: 'string'}
const closed = {additionalProperties: false}
const object = (properties: object, rest: object = {}) => ({type: 'object', properties, ...rest})
const list = (items: object) => ({type: 'array', maxItems: 5, items})
const item = {type: 'object', properties: {name: string}, extends: {$ref: '#/definitions/NameOrPerson'}}

export const input = {
  title: 'Root',
  type: 'object',
  properties: {
    sub: object(
      {friends: list(object({name: string, address: string, language: string}, closed))},
      {title: 'Sub', extends: object({friends: {type: 'array', items: {type: 'object'}}}, {title: 'Base'})},
    ),
    // the items are also a member of what they extend
    people: {...list(item), maxItems: 3},
  },
  definitions: {NameOrPerson: {anyOf: [string, item]}},
  additionalProperties: false,
}
