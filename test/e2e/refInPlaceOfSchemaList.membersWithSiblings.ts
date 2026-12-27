/** The members of a list in a file of its own mean what they do in place: a `$ref` there may have siblings */
export const input = {
  title: 'MembersWithSiblings',
  type: 'object',
  properties: {person: {oneOf: {$ref: 'test/resources/SchemaLists/WithSiblings.json'}}},
  additionalProperties: false,
}
