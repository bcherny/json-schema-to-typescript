// TypeScript doesn't take `"bash" | (string & {})` and `string` for the same type, so an interface can't extend both
const open = (...values: string[]) => ({anyOf: [{enum: values}, {type: 'string'}]})
const base = (shell: unknown) => ({type: 'object', properties: {shell}, required: ['shell']})
const ref = (name: string) => ({$ref: `#/definitions/${name}`})
const inherit = (...names: string[]) => ({type: 'object', extends: names.map(ref)})
const map = (values: unknown) => ({
  type: 'object',
  properties: {name: {type: 'string'}},
  required: ['name'],
  additionalProperties: values,
})

export const input = {
  type: 'object',
  definitions: {
    Open: base(open('bash')),
    Other: base(open('pwsh')),
    Text: base({type: 'string'}),
    List: base({type: 'array', items: open('bash')}),
    TextList: base({type: 'array', items: {type: 'string'}}),
    InAllOf: base({anyOf: [{enum: ['bash']}, {allOf: [{type: 'string'}]}]}),
    Nested: base(ref('Open')),
    NestedText: base(ref('Text')),
    Map: base(map({enum: ['bash']})),
    TextMap: base(map({type: 'string'})),
    Same: base(open('bash')),
    Closed: {...base({enum: ['bash']}), extends: ref('Open')},

    WithText: inherit('Open', 'Text'),
    WithOther: inherit('Open', 'Other'),
    WithList: inherit('List', 'TextList'),
    WithAllOf: inherit('InAllOf', 'Text'),
    WithNested: inherit('Nested', 'NestedText'),
    WithMap: inherit('Map', 'TextMap'),
    // these can be interfaces
    WithSame: inherit('Open', 'Same'),
    WithClosed: inherit('Closed'),
    WithOwn: {...inherit('Open', 'Text'), ...base({enum: ['bash']})},
  },
  properties: Object.fromEntries(
    ['Text', 'Other', 'List', 'AllOf', 'Nested', 'Map', 'Same', 'Closed', 'Own'].map(_ => [_, ref(`With${_}`)]),
  ),
  additionalProperties: false,
}
