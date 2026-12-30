// An interface can't extend these bases, so it is an intersection then (each name says what they disagree on)
const string = {type: 'string'}
const letters = {enum: ['a', 'b']}
const list = {type: 'array', items: string}
const ref = (name: string) => ({$ref: `#/definitions/${name}`})
const object = (properties: object, rest: object = {}) => ({type: 'object', properties, ...rest})
const inherit = (names: string[], properties: object = {}, rest: object = {}) =>
  object(properties, {extends: names.map(ref), ...rest})

const conflicts = {
  Required: inherit(['Optional', 'Needed']),
  RequiredList: inherit(['List', 'NeededList']),
  Values: inherit(['Optional', 'Letters']),
  SomeValues: inherit(['Letters', 'OtherLetters']),
  ValuesOfGrandparent: inherit(['Child', 'Letters']),
  OwnValues: inherit(['Letters'], {a: string}),
  OwnMayBeNull: inherit(['Optional'], {a: {type: ['string', 'null']}}),
  OwnMayBeAnything: inherit(['Optional'], {a: {}}),
}
const interfaces = {
  Same: inherit(['Optional', 'AlsoOptional']),
  SameNames: inherit(['Letters', 'Kinds', 'OtherKinds']),
  OwnSettlesIt: inherit(['Optional', 'Needed'], {a: letters}, {required: ['a']}),
  OwnHasFewer: inherit(['Optional', 'List'], {a: letters, list: {...list, minItems: 1}}),
  Diamond: inherit(['Child', 'OtherChild']),
}

export const input = {
  title: 'Root',
  ...object(Object.fromEntries(Object.keys({...conflicts, ...interfaces}).map(_ => [_, ref(_)]))),
  additionalProperties: false,
  definitions: {
    Optional: object({a: string}),
    AlsoOptional: object({a: string}),
    Needed: object({a: string}, {required: ['a']}),
    Letters: object({a: letters}),
    OtherLetters: object({a: {enum: ['b', 'c']}}),
    Kind: letters,
    Kinds: object({a: {...ref('Kind'), description: 'The kind'}}),
    OtherKinds: object({a: ref('Kind')}),
    List: object({list}),
    NeededList: object({list}, {required: ['list']}),
    Child: inherit(['Optional'], {b: string}),
    OtherChild: inherit(['Optional'], {c: string}),
    ...conflicts,
    ...interfaces,
  },
}
