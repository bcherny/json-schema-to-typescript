import {expect, test} from 'bun:test'
import * as fc from 'fast-check'
import type {JSONSchema7} from 'json-schema'
import {compile} from '../src'
import {keysOfPattern} from '../src/keyPatterns'
import {PatternReader, Patterns} from '../src/patterns'

const FLAGS = ['u', ''] as const

const matchesPattern = (pattern: string, text: string, flags: 'u' | '') => new Patterns().test(pattern, text, flags)

function compare(pattern: string, texts: string[]) {
  for (const flags of FLAGS) {
    let regExp: RegExp
    try {
      regExp = new RegExp(pattern, flags)
    } catch {
      continue
    }
    // (`Patterns` leaves those that can't be slow to `RegExp`)
    const patterns = new Patterns()
    const reader = new PatternReader(pattern, flags)
    for (const text of texts) {
      const found = [reader.follow(text, 1e6).isMatch, patterns.test(pattern, text, flags)]
      const isMatch = regExp.test(text)
      expect({pattern, flags, text, found}).toEqual({pattern, flags, text, found: [isMatch, isMatch]})
    }
  }
}

const TEXTS = ['', 'a', 'b', 'ab', 'aab', 'abc', 'A', '1', '12', 'a-b', 'a b', 'a.b', 'a\nb', '_', ']', '\\', '{', '}']
const UNUSUAL = ['😀', '\ud83d', '\ude00', 'é', 'u', 'uu', 'p{L}', 'x', 'x4', '\u0001', '\b', '\0', '-', '^', '$', '/']

test.each([
  ...['', '^', '$', '^$', 'a', '^a', 'b$', '^ab$', 'a|b', '^a|b$', '|a', '^(|a)$', '^(?:a|ab)(?:c|bcd)?$', '^(?<n>a)b'],
  ...['a*', '^a*$', '^a+$', '^a?$', '^a+?b$', '^a{2}b', '^a{1,}b$', '^a{0,1}b$', '^a{0}$', '^(a|b){2,3}$', '^(a*)*$'],
  ...['^(a?){3}$', '^(a|)+b$', '^(?:a{0,2}){2}b$', '^(ab?)+c$', '^a{,5}$', 'a{', '^{$', '}', ']', '^a{1,2$'],
  ...['.', '^.$', '^..$', '^[ab]+$', '[^a]', '^[^]$', '[]', '^[a-c\\d]+$', '^[\\]]$', '[\\b]', '^[\\w.-]+$', '^[\\-]$'],
  ...[
    '^\\w+$',
    '\\d',
    '\\D',
    '\\s',
    '^\\S+$',
    '\\W',
    '\\n',
    '\\0',
    '\\x61',
    '\\x4',
    '\\u0061',
    '^\\u{61}$',
    '^\\u{2}$',
  ],
  ...['^\\ud83d\\ude00$', '^[\\ud83d\\ude00]$', '^\\ud83d', '^😀$', '^😀+$', '^[😀]$', '\\p{L}', '^\\p{L}$', '\\P{L}'],
  ...['\\p{Script=Latin}', '\\cA', '\\ca', '\\/', '\\-', '^\\.$', '^\\$', '^\\\\$', '\\K', '\\C', '\\U', '\\X', '\\P'],
  ...['a\\b', '\\bb', '\\Bb', 'a\\B', '^\\b', '\\B', '(?=b)', '^(?=.*b)a', '^(?!a)', '^(?!.*b).*$', 'a(?!b)', '(?=a)*'],
  ...['(?<=a)b', '(?<!a)b', '(?<=^a+)b', '(?<=ab?)c', '(?<=(a|b)b)c', '(?<=a(?=b))b', '(?<=\\ba)b', '(?<!^)b'],
])('%s matches what it matches in JavaScript', pattern => compare(pattern, [...TEXTS, ...UNUSUAL]))

test('random patterns match what they match in JavaScript', () => {
  const atom = fc.constantFrom('a', 'b', '.', '[ab]', '[^a]', '\\w', '\\W', '^', '$', '\\b', '\\B', '-', '')
  const {pattern} = fc.letrec<{pattern: string; term: string}>(tie => ({
    pattern: fc.oneof(
      {maxDepth: 4},
      atom,
      fc.array(tie('term'), {minLength: 1, maxLength: 4}).map(_ => _.join('')),
      fc.tuple(tie('pattern'), tie('pattern')).map(_ => _.join('|')),
    ),
    term: fc.oneof(
      {maxDepth: 4},
      atom,
      fc
        .tuple(
          fc.constantFrom('(', '(?:', '(?=', '(?!', '(?<=', '(?<!'),
          tie('pattern'),
          fc.constantFrom('', '', '*', '+', '?', '{2}', '{1,2}', '{2,}', '*?'),
        )
        .map(([start, inner, quantifier]) => `${start}${inner})${quantifier}`),
    ),
  }))
  const text = fc.string({unit: fc.constantFrom('a', 'b', '-', '\n'), maxLength: 6})
  fc.assert(fc.property(pattern, fc.array(text, {minLength: 5, maxLength: 5}), compare), {numRuns: 3000})
})

test('an invalid pattern throws', () => {
  const patterns = new Patterns()
  expect(() => patterns.test('(', 'a', '')).toThrow()
  expect(() => patterns.test('(', 'a', '')).toThrow()
  expect(() => matchesPattern('(', 'a', '')).toThrow()
  expect(() => matchesPattern('\\-', 'a', 'u')).toThrow()
})

test.each(['(a)\\1', '(?<n>a)\\k<n>', '\\012', '^(.*)-\\1$'])('%s is left to `RegExp`', pattern => {
  for (const text of ['', 'aa', '\n', 'a-a']) {
    expect(matchesPattern(pattern, text, '')).toBe(new RegExp(pattern).test(text))
  }
})

test.each(['()\\1{1000000}b', '^(a)\\1(b+)+$', '^(?<n>a)\\k<n>(b+)+$', '^(a+)+\\012$'])('%s is undecided', pattern => {
  expect(matchesPattern(pattern, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '')).toBeUndefined()
})

test('many slow tests take no more than seconds together, and then ordinary ones are undecided too', () => {
  const patterns = new Patterns()
  expect(patterns.test('^b', 'b', 'u')).toBe(true)
  const start = performance.now()
  for (let i = 0; i < 20_000; i++) {
    patterns.test('^(?:(?:(?:(?:a?){99}){99}){99}){99}0$', 'a'.repeat(20) + i, 'u')
  }
  expect(performance.now() - start).toBeLessThan(30_000) // (about 2 seconds)
  expect(patterns.test('^a', 'a', 'u')).toBeUndefined()
  expect(patterns.test('^b', 'b', 'u')).toBe(true) // (as before)
  expect(new Patterns().test('^a', 'a', 'u')).toBe(true)
})

test('ordinary patterns are decided, however many there are', () => {
  const names = Array.from({length: 3000}, (_, i) => `some-property-name-${i}`)
  const list = new Patterns()
  expect(names.every(_ => list.test(`^(${names.join('|')})$`, _, 'u') === true)).toBe(true)
  expect(list.test(names.join('|'), 'some-other-name', 'u')).toBe(false)
  const many = new Patterns()
  for (let i = 0; i < 200; i++) {
    const isMatch = names.slice(0, 1000).map(_ => many.test(`^prefix-${i}-[a-zA-Z0-9_-]+$`, _, 'u'))
    expect(isMatch.every(_ => _ === false)).toBe(true)
  }
  const words = ['alpha', 'bravo', 'charlie', 'delta', 'total', 'count', 'id', 'name', 'size', 'x-kind']
  const keys = names.slice(0, 1000).map(_ => _.replace(/\d/g, digit => `_${words[+digit]}`))
  const ends = new Patterns()
  for (const word of words) {
    const isMatch = keys.map(_ => ends.test(`^(?:x-)?[a-z-]+(?:_[a-z]+){0,2}_${word}$`, _, 'u'))
    expect(isMatch).not.toContain(undefined)
  }
  const unanchored = Array.from({length: 3000}, (_, i) => `${i}`.padStart(40, 'name-'))
  expect(new Patterns().test(unanchored.join('|'), 'n'.repeat(100), 'u')).toBe(false)
  const urls = names.map(_ => `https://example\\.com/schemas/${_}/v1/${'x'.repeat(40)}`)
  expect(new Patterns().test(`^(${urls.join('|')})$`, urls[0].replace('\\', ''), 'u')).toBe(true)
  const alike = new Patterns()
  expect(urls.slice(0, 1500).every(_ => alike.test(`^(${urls.join('|')})$`, _.replace('\\', ''), 'u') === true)).toBe(
    true,
  )
  const isRepeated = (_: string) => new Patterns().test('^([a-z]+)_\\1_(id|name|type)$', _, 'u')
  expect(isRepeated('widget_widget_name')).toBe(true)
  expect(isRepeated('some_long_property_name')).toBe(false)
})

const LONG = 'a'.repeat(1000)

test.each<[string, boolean | undefined]>([
  ['^(a+)+$', false],
  ['^(a*)*$', false],
  ['^(a|a)*$', false],
  ['^(a|aa)+$', false],
  ['^(.*a){20}$', false],
  ['a*a*a*a*b', false],
  ['^((a{1,1000}){1,1000}){1,1000}$', false],
  [`^${'a?'.repeat(500)}$`, false],
  ['^(((a{999}){999}){999}){999}$', false],
  ['^((((()){99999}){99999}){99999}){99999}$', undefined],
  [`^${'('.repeat(50)}a${')*'.repeat(50)}$`, undefined],
  ['^(?!(a+)+$)', true],
  ['^(?:((a+)+)+){0}(a+)+$', false],
  ['^(?:(?!.*--).)*-$', false],
  ['^(?:(?=[^!]*[^!]$)a)*-$', false],
  [`^b${'(?:a)'.repeat(100_000)}`, false],
])('%s takes no time', (pattern, isMatch) => {
  const start = performance.now()
  expect(matchesPattern(pattern, `${LONG}!`, 'u')).toBe(isMatch)
  expect(performance.now() - start).toBeLessThan(1000)
})

test('a list of keys with a long text after it is read', () => {
  const names = Array.from({length: 50}, (_, i) => `some-property-name-${i}`)
  expect(keysOfPattern(`^(${names.join('|')})/${'x'.repeat(200)}$`)).toEqual({
    keys: names.map(_ => [`${_}/${'x'.repeat(200)}`]),
    isExact: true,
  })
})

test('reading the keys of a very long pattern takes no time', () => {
  const start = performance.now()
  keysOfPattern('a.'.repeat(100_000))
  keysOfPattern('(a|b)c.'.repeat(5) + 'xy.'.repeat(100_000))
  keysOfPattern(`${'(?:'.repeat(3000)}a${')?'.repeat(3000)}`)
  expect(performance.now() - start).toBeLessThan(3000)
})

const options = {bannerComment: ''}

test('a schema with a slow pattern compiles, with the right types', async () => {
  const key = `${'a'.repeat(50)}!`
  const patternProperties = await compile(
    {
      type: 'object',
      required: [key],
      patternProperties: {'^(a+)+$': {type: 'number'}},
      additionalProperties: {type: 'string'},
    },
    'Slow',
    options,
  )
  expect(patternProperties).toContain(`"${key}": string;`)
  const condition = await compile(
    {
      type: 'object',
      properties: {kind: {enum: [key, 'a']}, value: {type: 'string'}},
      if: {properties: {kind: {pattern: '^(a+)+$'}}, required: ['kind']},
      then: {required: ['value']},
    },
    'Slow',
    options,
  )
  expect(condition).toMatch(/kind: "a";\s+value: string;/)
})

test('a property that may match an undecided pattern can be anything', async () => {
  const schema: JSONSchema7 = {
    type: 'object',
    required: ['aa'],
    patternProperties: {'^()\\1{10000000}aa$': {type: 'number'}},
    additionalProperties: {type: 'string'},
  }
  expect(await compile({...schema}, 'Undecided', options)).toContain('aa: unknown;')
  expect(await compile({...schema, additionalProperties: false}, 'Undecided', options)).toContain('aa: unknown;')
  // One that surely matches still counts
  const patternProperties: JSONSchema7['patternProperties'] = {...schema.patternProperties, '^a': {type: 'boolean'}}
  expect(await compile({...schema, patternProperties}, 'Undecided', options)).toContain('aa: boolean;')
})
