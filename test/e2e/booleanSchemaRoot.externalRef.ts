/** A root whose `$ref` leads to a file that is `true` keeps what else it says, its definitions included */
export const input = {
  title: 'Zed',
  description: 'Whatever you like',
  $ref: 'test/resources/BooleanRoot/Anything.json',
  definitions: {A: {type: 'string'}},
}
export const options = {unreachableDefinitions: true}
