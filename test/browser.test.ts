import {beforeAll, describe, expect, test} from 'bun:test'
import {buildSync} from 'esbuild'
import {readdirSync, readFileSync} from 'fs'
import {join, posix} from 'path'
import {createContext, runInContext, runInNewContext} from 'vm'
import {browserPath} from '../src/node'
import {isDeepEqual} from '../src/objects'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

suite('in a browser', () => {
  // The built package, bundled without any setup, where there is no Node. (run.js does it in a real browser)
  let compile: (schema: string) => Promise<string>
  let browser: ReturnType<typeof createContext>
  beforeAll(() => {
    const {outputFiles} = buildSync({
      bundle: true,
      entryPoints: [join(__dirname, 'browser/entry.mjs')],
      platform: 'browser',
      write: false,
    })
    browser = createContext({AbortSignal, console, fetch, TextDecoder, URL})
    runInContext(outputFiles[0]!.text, browser)
    compile = runInContext('schema => compile(JSON.parse(schema), "Root", {bannerComment: ""})', browser)
  })

  test('a $ref with an equal and another list beside it', async () => {
    const definitions = {size: {type: 'string', enum: ['s', 'm']}}
    const schema = {
      properties: {
        same: {$ref: '#/definitions/size', enum: ['s', 'm']},
        less: {$ref: '#/definitions/size', enum: ['s']},
      },
      additionalProperties: false,
      definitions,
    }
    expect(await compile(JSON.stringify(schema))).toBe(`export type Size = "s" | "m";

export interface Root {
  same?: Size;
  less?: "s";
}
`)
  })

  test('several schemas', async () => {
    const schemas = {
      Owner: {type: 'object', properties: {pet: {$ref: 'Pet'}}, additionalProperties: false},
      Pet: {type: 'string'},
    }
    for (const cwd of [undefined, 'https://example.com/schemas']) {
      const options = JSON.stringify({bannerComment: '', cwd, validators: true})
      const types = await runInContext(`compileAll(${JSON.stringify(schemas)}, ${options})`, browser)
      expect(types).toContain('export type Pet = string;\n\nexport interface Owner {\n  pet?: Pet;\n}\n')
    }
  })

  test('files are an error', async () => {
    const message = (code: string) => runInContext(`(async () => ${code})().catch(_ => _.message)`, browser)
    expect(await message('compileFromFile("a.json")')).toBe(
      'Unable to read file "a.json" (there are no files in a browser)',
    )
    expect(await message('compile({properties: {a: {$ref: "b.json"}}}, "A")')).toBe(
      'Unable to read "/b.json", which a $ref leads to: there are no files in a browser',
    )
  })

  const schemas = join(__dirname, 'corpus/schemas')
  for (const file of readdirSync(schemas)) {
    test(file, async () => {
      expect(await compile(readFileSync(join(schemas, file), 'utf8'))).toContain('export ')
    })
  }
})

suite('browserPath', () => {
  const paths = [
    '',
    '/',
    '.',
    '..',
    'a',
    'a/',
    '/a',
    'a//b/',
    '/a/b.c.d',
    '.x',
    '/a/.x',
    'x.',
    'a/..',
    '../b/./c',
    '/a/bc',
  ]

  test.each(['basename', 'dirname', 'extname'] as const)('%s is that of Node', name => {
    expect(paths.map(_ => browserPath[name](_))).toEqual(paths.map(_ => posix[name](_)))
  })

  test.each(['relative', 'resolve'] as const)('%s is that of Node', name => {
    const pairs = paths.flatMap(a => paths.map(b => [`/r/${a}`, name === 'relative' ? `/r/${b}` : b] as const))
    expect(pairs.map(_ => browserPath[name](..._))).toEqual(pairs.map(_ => posix[name](..._)))
  })
})

suite('isDeepEqual', () => {
  const circular = () => {
    const schema: Record<string, unknown> = {type: 'object'}
    schema.properties = {self: schema}
    return schema
  }
  /** The same, but it takes another step to get back */
  const longer = () => {
    const schema = circular()
    schema.properties = {self: {type: 'object', properties: {self: schema}}}
    return schema
  }
  /** A date of another realm */
  const date = (time: number) => runInNewContext(`new Date(${time})`)
  const equal: [unknown, unknown][] = [
    [NaN, NaN],
    [{a: [1, {b: null}]}, {a: [1, {b: null}]}],
    [
      {a: 1, b: 2},
      {b: 2, a: 1},
    ],
    [new Date(5), new Date(5)],
    [new Set(['a']), new Set(['a'])],
    [new Map([['a', {b: 1}]]), new Map([['a', {b: 1}]])],
    [new Uint8Array([1]), new Uint8Array([1])],
    [new URL('http://a'), new URL('http://a')],
    [date(5), date(5)],
    [circular(), circular()],
    [circular(), longer()],
  ]
  const different: [unknown, unknown][] = [
    [1, '1'],
    [null, {}],
    [[], {}],
    [
      [1, 2],
      [2, 1],
    ],
    [{a: undefined}, {b: undefined}],
    [{a: 1}, {a: 1, b: 2}],
    [new Date(5), new Date(6)],
    [new Set(['a']), new Set(['b'])],
    [new Map([['a', {b: 1}]]), new Map([['a', {b: 2}]])],
    [new Uint8Array([1]), new Uint8Array([2])],
    [new URL('http://a'), new URL('http://b')],
    [/a/, /b/],
    [new ArrayBuffer(1), new ArrayBuffer(2)],
    [date(5), date(6)],
    [circular(), {type: 'object', properties: {self: {type: 'object'}}}],
  ]
  test.each(equal)('%p equals %p', (a, b) => expect(isDeepEqual(a, b)).toBe(true))
  test.each(different)('%p is not %p', (a, b) => expect(isDeepEqual(a, b)).toBe(false))
})
