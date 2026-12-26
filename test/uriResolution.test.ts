import {expect, test} from 'bun:test'
import {compile, JSONSchema} from '../src'
import {locationOf} from '../src/pointer'

// https://www.rfc-editor.org/rfc/rfc3986#section-5.4
test('every example of RFC 3986 resolves as it says', () => {
  const examples = {
    'g:h': 'g:h',
    g: 'http://a/b/c/g',
    './g': 'http://a/b/c/g',
    'g/': 'http://a/b/c/g/',
    '/g': 'http://a/g',
    '//g': 'http://g/', // (`http://g`, which is the same)
    '?y': 'http://a/b/c/d;p?y',
    'g?y': 'http://a/b/c/g?y',
    '#s': 'http://a/b/c/d;p?q#s',
    'g#s': 'http://a/b/c/g#s',
    'g?y#s': 'http://a/b/c/g?y#s',
    ';x': 'http://a/b/c/;x',
    'g;x': 'http://a/b/c/g;x',
    'g;x?y#s': 'http://a/b/c/g;x?y#s',
    '': 'http://a/b/c/d;p?q',
    '.': 'http://a/b/c/',
    './': 'http://a/b/c/',
    '..': 'http://a/b/',
    '../': 'http://a/b/',
    '../g': 'http://a/b/g',
    '../..': 'http://a/',
    '../../': 'http://a/',
    '../../g': 'http://a/g',
    // 5.4.2, the abnormal ones
    '../../../g': 'http://a/g',
    '../../../../g': 'http://a/g',
    '/./g': 'http://a/g',
    '/../g': 'http://a/g',
    'g.': 'http://a/b/c/g.',
    '.g': 'http://a/b/c/.g',
    'g..': 'http://a/b/c/g..',
    '..g': 'http://a/b/c/..g',
    './../g': 'http://a/b/g',
    './g/.': 'http://a/b/c/g/',
    'g/./h': 'http://a/b/c/g/h',
    'g/../h': 'http://a/b/c/h',
    'g;x=1/./y': 'http://a/b/c/g;x=1/y',
    'g;x=1/../y': 'http://a/b/c/y',
    'g?y/./x': 'http://a/b/c/g?y/./x',
    'g?y/../x': 'http://a/b/c/g?y/../x',
    'g#s/./x': 'http://a/b/c/g#s/./x',
    'g#s/../x': 'http://a/b/c/g#s/../x',
    'http:g': 'http://a/b/c/g', // (what it allows "for backward compatibility")
  }
  const resolved = Object.keys(examples).map(_ => [_, locationOf(_, 'http://a/b/c/d;p?q')])
  expect(Object.fromEntries(resolved)).toEqual(examples)
})

// https://www.rfc-editor.org/rfc/rfc6901#section-6, with schemas for the numbers
test('every example of RFC 6901 leads to what it says', async () => {
  const keys = {'': 0, 'a/b': 1, 'c%d': 2, 'e^f': 3, 'g|h': 4, 'i\\j': 5, 'k"l': 6, ' ': 7, 'm~n': 8}
  const pointers = ['#/', '#/a~1b', '#/c%25d', '#/e%5Ef', '#/g%7Ch', '#/i%5Cj', '#/k%22l', '#/%20', '#/m~0n']
  const schema = {
    foo: [{const: 'bar'}, {const: 'baz'}],
    ...Object.fromEntries(Object.entries(keys).map(([key, value]) => [key, {const: value}])),
    properties: {
      first: {$ref: '#/foo/0'},
      ...Object.fromEntries(pointers.map(($ref, i) => [`p${i}`, {$ref}])),
    },
  }
  const output = await compile(schema as unknown as JSONSchema, 'Root', {bannerComment: ''})
  expect(output).toContain('  first?: "bar";')
  pointers.forEach((_, i) => expect(output).toContain(`  p${i}?: ${i};`))
})
