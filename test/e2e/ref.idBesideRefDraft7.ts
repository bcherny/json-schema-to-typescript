/** Up to draft 7 what sits beside a `$ref` doesn't count, so its `$id` is no base for the `$ref` */
export const input = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'http://example.com/root/base/',
  title: 'IdBesideRef',
  type: 'object',
  properties: {
    a: {$id: 'http://example.com/other/', $ref: 'target.json'},
  },
  additionalProperties: false,
  definitions: {
    right: {$id: 'http://example.com/root/base/target.json', title: 'Right', type: 'string'},
    wrong: {$id: 'http://example.com/other/target.json', title: 'Wrong', type: 'number'},
  },
}
