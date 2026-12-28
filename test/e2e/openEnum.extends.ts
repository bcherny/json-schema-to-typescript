// TypeScript doesn't take `"bash" | (string & {})` and `string` for the same type, so an interface can't extend both
const open = (...values: string[]) => ({anyOf: [{enum: values}, {type: 'string'}]})
const base = (shell: unknown) => ({type: 'object', properties: {shell}, required: ['shell']})

export const input = {
  type: 'object',
  definitions: {
    Open: base(open('bash')),
    Other: base(open('pwsh')),
    Text: base({type: 'string'}),
    List: base({type: 'array', items: open('bash')}),
    TextList: base({type: 'array', items: {type: 'string'}}),
    WithText: {type: 'object', extends: [{$ref: '#/definitions/Open'}, {$ref: '#/definitions/Text'}]},
    WithOther: {type: 'object', extends: [{$ref: '#/definitions/Open'}, {$ref: '#/definitions/Other'}]},
    WithList: {type: 'object', extends: [{$ref: '#/definitions/List'}, {$ref: '#/definitions/TextList'}]},
    // an interface can say itself what the property is
    WithOwn: {
      type: 'object',
      extends: [{$ref: '#/definitions/Open'}, {$ref: '#/definitions/Text'}],
      properties: {shell: {enum: ['bash']}},
      required: ['shell'],
    },
  },
  properties: {
    a: {$ref: '#/definitions/WithText'},
    b: {$ref: '#/definitions/WithOther'},
    c: {$ref: '#/definitions/WithList'},
    d: {$ref: '#/definitions/WithOwn'},
  },
  additionalProperties: false,
}
