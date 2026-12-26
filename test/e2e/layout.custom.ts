import {input as layout} from './layout'

// What test/layout.test.ts can't compare with Prettier: a `tsType` is printed as it is, and Prettier moves some
// comments each time it runs
export const input = {
  title: 'Layout',
  type: 'object',
  definitions: layout.definitions,
  properties: {
    named: {$ref: '#/definitions/named'},
    custom: {tsType: 'Record<string, () => void>'},
    // a `tsType`'s own lines keep their columns: inside a template literal they are part of the type
    customMultiline: {
      type: 'object',
      properties: {template: {tsType: '`first line\n  second line ${string}\nthird`'}},
      additionalProperties: false,
    },
    // a described `enum` too long for a line brings its own lines; its comment goes right above them.
    // (Prettier moves it to before the `?:`, but only the second time)
    describedLongEnum: {
      type: 'array',
      items: {oneOf: [{enum: Array.from({length: 8}, (_, i) => `enum-member-value-${i}`), description: 'Many'}]},
    },
    // a `tsType` that would not parse behind a `|` is parenthesized, and the union laid out like any other
    customInLongUnion: {
      anyOf: [
        {tsType: '(event: string) => void'},
        ...Array.from({length: 6}, (_, i) => ({$ref: `#/definitions/member${i + 1}`})),
      ],
    },
    // a rest type keeps its parentheses unless it plainly needs none
    tupleWithCustomRest: {
      type: 'array',
      items: [{type: 'string'}],
      additionalItems: {tsType: 'keyof Named'},
      minItems: 1,
    },
  },
  additionalProperties: false,
}
