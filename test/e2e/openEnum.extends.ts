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
    // (the types of A and B are made while Recursive is not finished)
    A: {type: 'object', properties: {id: {oneOf: [{enum: ['auto']}, {type: ['string', 'integer']}]}}},
    B: {type: 'object', properties: {id: {type: ['string', 'integer']}}},
    WithAAndB: inherit('A', 'B'),
    WithRecursive: {
      ...inherit('WithAAndB'),
      properties: {children: {type: 'array', items: {oneOf: [ref('WithRecursive'), ref('Text')]}}},
    },
    WithPattern: {...inherit('Open', 'Text'), patternProperties: {shell: {}}},
    // (it could be an interface)
    WithSame: inherit('Open', 'Same'),
    // these are interfaces
    Described: base({...ref('OpenShell'), description: 'Of one'}),
    AlsoDescribed: base({...ref('OpenShell'), description: 'Of the other'}),
    OpenShell: open('bash'),
    WithDescribed: inherit('Described', 'AlsoDescribed'),
    WithMap: inherit('Map', 'TextMap'),
    WithClosed: inherit('Closed'),
    WithOwn: {...inherit('Open', 'Text'), ...base({enum: ['bash']})},
  },
  properties: Object.fromEntries(
    [
      'Text',
      'Other',
      'List',
      'AllOf',
      'Nested',
      'Map',
      'Recursive',
      'Described',
      'Pattern',
      'Same',
      'Closed',
      'Own',
    ].map(_ => [_, ref(`With${_}`)]),
  ),
  additionalProperties: false,
}
