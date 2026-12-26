import {expect, test} from 'bun:test'
import {ANYTHING, isWithin, keysOfPattern, KeyTemplate, matchesKey, mayOverlap} from '../src/keyPatterns'

/** `x-*` for `x-${string}` */
const show = (key: KeyTemplate) => key.map(_ => (typeof _ === 'string' ? _ : '*')).join('')
const read = (text: string): KeyTemplate =>
  text
    .split(/(\*)/)
    .filter(Boolean)
    .map(_ => (_ === '*' ? ANYTHING : _))

const EXACT: Record<string, string[]> = {
  '^x-': ['x-*'],
  '^x-.*$': ['x-*'],
  'f.*o': ['*f*o*'],
  _at$: ['*_at'],
  '^\\$ref$': ['$ref'],
  '^\\/': ['/*'],
  '^[.]': ['.*'],
  '^x\\x2d\\u0061$': ['x-a'],
  '^(in|ex)clude$': ['include', 'exclude'],
  '^branches(-ignore)?$': ['branches-ignore', 'branches'],
  '^(?:a|b)-(c|d)': ['a-c*', 'a-d*', 'b-c*', 'b-d*'],
  '^a|b$': ['a*', '*b'],
  '^a|^ab': ['a*'],
  '^$': [''],
  '': ['*'],
  '.*': ['*'],
}

/** For more keys than the pattern */
const WIDER: Record<string, string[]> = {
  '^x-[a-z]+$': ['x-*'],
  '^x-.+': ['x-*'],
  '^\\d{3}-id$': ['*-id'],
  '^[^a]$': ['*'],
  '^.$': ['*'],
  '^(?!x)': ['*'],
  '^(?<name>x)': ['*'],
  '^(a$|b)': ['*'],
  'a^b': ['*'],
  '\\bx': ['*'],
  '(a)\\1': ['*'],
  '^(a|b|c|d)(a|b|c|d)(a|b|c|d)$': ['*'],
  '[': ['*'],
}

test.each([
  ...Object.entries(EXACT).map(_ => [..._, true] as const),
  ...Object.entries(WIDER).map(_ => [..._, false] as const),
])('the keys of /%s/', (pattern, keys, isExact) => {
  expect({keys: keysOfPattern(pattern).keys.map(show), isExact: keysOfPattern(pattern).isExact}).toEqual({
    keys: [...keys],
    isExact,
  })
})

test('agrees with the regular expression', () => {
  const texts = [
    '',
    'a',
    'b',
    'x-',
    'x-a',
    'x-a-id',
    'ax-',
    'f',
    'foo',
    'of',
    'foobar',
    '$ref',
    '/a',
    '.a',
    'include',
    'aca-c',
  ]
  for (const [patterns, isExact] of [
    [EXACT, true],
    [WIDER, false],
  ] as const) {
    for (const pattern of Object.keys(patterns).filter(_ => _ !== '[')) {
      const {keys} = keysOfPattern(pattern)
      for (const text of texts) {
        const isKey = keys.some(_ => matchesKey(_, text))
        const isMatch = new RegExp(pattern).test(text)
        expect([pattern, text, isExact ? isKey : isKey || !isMatch]).toEqual([pattern, text, isExact ? isMatch : true])
      }
    }
  }
})

test('compares keys', () => {
  expect(isWithin(read('x-a*'), read('x-*'))).toBe(true)
  expect(isWithin(read('x-*'), read('x-a*'))).toBe(false)
  expect(isWithin(read('a*a'), read('a*'))).toBe(true)
  expect(isWithin(read('aba'), read('ab*ba'))).toBe(false)
  expect(isWithin(read('*b*a*'), read('*a*b*'))).toBe(false)
  expect(mayOverlap(read('x-*'), read('*-id'))).toBe(true)
  expect(mayOverlap(read('x-*'), read('y-*'))).toBe(false)
  expect(mayOverlap(read('x-id'), read('*-id'))).toBe(true)
  expect(mayOverlap(read('*-a'), read('y-b'))).toBe(false)
})
