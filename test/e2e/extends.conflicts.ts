// An interface can't extend these bases, so it is an intersection then (each name says what they disagree on)
const string = {type: 'string'}
const number = {type: 'number'}
const letters = {enum: ['a', 'b']}
const ref = (name: string) => ({$ref: `#/definitions/${name}`})
const object = (properties: object, rest: object = {}) => ({type: 'object', properties, ...rest})
const inherit = (names: string[], properties: object = {}, rest: object = {}) =>
  object(properties, {extends: names.map(ref), ...rest})

const conflicts = {
  Required: inherit(['Optional', 'Needed']),
  Type: inherit(['Optional', 'Letters']),
  TypeOfGrandparent: inherit(['Child', 'Letters']),
  OwnIsWider: inherit(['Letters'], {a: string}),
  OwnMayBeNull: inherit(['Optional'], {a: {type: ['string', 'null']}}),
  OwnItemsAreWider: inherit(['List'], {list: {type: 'array', items: string}}),
  RestOfBase: inherit(['Strings'], {n: number}, {required: ['n']}),
  RestOfTwoBases: inherit(['Strings', 'Numbers']),
  Itself: inherit(['Circular']),
}
const interfaces = {
  Same: inherit(['Optional', 'AlsoOptional']),
  OwnSettlesIt: inherit(['Optional', 'Needed'], {a: letters}, {required: ['a']}),
  OwnIsNarrower: inherit(['Optional'], {a: letters}),
  OwnItemsAreNarrower: inherit(['List'], {list: {type: 'array', items: {enum: ['a']}, minItems: 1}}),
  OwnExtendsIt: inherit(['Nested'], {nested: ref('Child')}),
  OwnSaysMoreOfAnObject: inherit(['AnyObject'], {nested: object({a: string}, {additionalProperties: false})}),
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
    List: object({list: {type: 'array', items: letters}}),
    Strings: object({}, {additionalProperties: string}),
    Numbers: object({}, {additionalProperties: number}),
    Nested: object({nested: ref('Optional')}),
    AnyObject: object({nested: {type: 'object'}}),
    Child: inherit(['Optional'], {b: string}),
    OtherChild: inherit(['Optional'], {c: string}),
    Circular: inherit(['Itself']),
    ...conflicts,
    ...interfaces,
  },
}
