// An interface can't extend these bases, so it is an intersection then (each name says what they disagree on)
const string = {type: 'string'}
const number = {type: 'number'}
const letters = {enum: ['a', 'b']}
const ref = (name: string) => ({$ref: `#/definitions/${name}`})
const object = (properties: object, rest: object = {}) => ({type: 'object', properties, ...rest})
const inherit = (names: string[], properties: object = {}, rest: object = {}) =>
  object(properties, {extends: names.map(ref), ...rest})

const steps = (properties: object, rest: object) => ({type: 'array', items: object(properties, rest)})
const pair = {type: 'array', items: [string, number], minItems: 2, maxItems: 2}

const conflicts = {
  Required: inherit(['Optional', 'Needed']),
  Type: inherit(['Optional', 'Letters']),
  TypeOfGrandparent: inherit(['Child', 'Letters']),
  OwnIsWider: inherit(['Letters'], {a: string}),
  OwnMayBeNull: inherit(['Optional'], {a: {type: ['string', 'null']}}),
  OwnItemsAreWider: inherit(['List'], {list: {type: 'array', items: string}}),
  OwnRefersToItself: inherit(['Recursive'], {a: ref('NestedLetters')}),
  RestOfBase: inherit(['Strings'], {n: number}, {required: ['n']}),
  RestOfTwoBases: inherit(['Strings', 'Numbers']),
  OwnIsListed: inherit(['Optional'], {}, {patternProperties: {'^a$': {type: 'string', tsType: 'Date'}}}),
  OwnExtendsItself: inherit(['HasLetters'], {has: ref('Circular')}),
  Itself: inherit(['Circular', 'Letters'], {b: string}, {required: ['b']}),
}
const interfaces = {
  Same: inherit(['Optional', 'AlsoOptional']),
  OwnSettlesIt: inherit(['Optional', 'Needed'], {a: letters}, {required: ['a']}),
  OwnIsTheSame: inherit(['Inline'], {a: object({b: string}), pair}),
  OwnIsNullToo: inherit(['Nullable'], {a: {enum: ['x', null]}}),
  OnlyOneIsReadOnly: inherit(['Optional', 'ReadOnly']),
  RestOfBaseMayBeUndefined: inherit(['StringsWithA'], {b: string}, {additionalProperties: false}),
  OwnIsVerbatim: inherit(['Verbatim'], {a: {type: 'string', tsType: "'x' | 'y'"}}),
  OwnHasAName: inherit(['Optional'], {a: ref('Text')}),
  OwnIsNull: inherit(['ListsNull'], {a: {type: 'null'}}),
  OwnIsDescribed: inherit(['Optional'], {a: {allOf: [ref('Kind')], description: 'The kind'}}),
  SameConst: inherit(['Const', 'AlsoConst']),
  OwnIsNarrower: inherit(['Optional'], {a: letters}),
  OwnItemsAreNarrower: inherit(['List'], {list: {type: 'array', items: {enum: ['a']}, minItems: 1}}),
  OwnItemsHaveMore: inherit(['Steps'], {steps: steps({kind: letters, timeout: number}, {additionalProperties: false})}),
  OwnIsLonger: inherit(['Longer'], {l: {type: 'array', items: string, minItems: 2, maxItems: 3}}),
  OwnIsNever: inherit(['Optional'], {a: {not: {}}}),
  OwnItemsLackOptional: inherit(['Steps'], {
    steps: steps({timeout: number, kind: letters}, {additionalProperties: false}),
  }),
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
    Circular: inherit(['Itself'], {c: string}, {required: ['c']}),
    Nullable: object({a: {type: ['string', 'null']}}),
    ReadOnly: object({a: {type: 'string', readOnly: true}}),
    StringsWithA: object({a: string}, {additionalProperties: string}),
    Steps: object({steps: steps({kind: string, name: string}, {additionalProperties: false})}),
    HasLetters: object({has: ref('Letters')}),
    Longer: object({l: {type: 'array', items: string, minItems: 1}}),
    Text: string,
    Kind: letters,
    ListsNull: object({a: {enum: ['x', null]}}),
    Const: object({v: {const: {x: 1}}}),
    AlsoConst: object({v: {const: {x: 1}}}),
    Json: {anyOf: [string, {type: 'array', items: ref('Json')}]},
    NestedLetters: {anyOf: [letters, {type: 'array', items: ref('NestedLetters')}]},
    Recursive: object({a: ref('Json')}),
    Inline: object({a: object({b: string}), pair}),
    Verbatim: object({a: string}),
    ...conflicts,
    ...interfaces,
  },
}
