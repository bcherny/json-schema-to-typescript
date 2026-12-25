import {describe, expect, test} from 'bun:test'
import {execFileSync} from 'child_process'
import {compile, DEFAULT_OPTIONS, Options} from '../src'
import {format} from '../src/formatter'
import {format as prettify} from 'prettier'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

// A generated file as `generate` returns it: banner, type aliases, interfaces, enums, split
// before each declaration. It includes the things a batch boundary has to get right: blank lines
// between the groups and after each root schema's enums, comments ahead of declarations, and
// user-supplied text (tsType, bannerComment) with stray whitespace and line endings at the edges.
const PIECES = [
  '/* A banner */\n/**\n* over several lines\n*/',
  '\n\nexport type A = string',
  '\n/**\n * With a comment\n */\nexport type B = "a" | "b" |    "c"',
  '\nexport type C = Map<string,\n  number>   ',
  '\nexport type D = {a: 1} // trailing comment\n',
  '\nexport type D1 = string\n// prettier-ignore',
  '\nexport type D2 = {  ignored:1}|2',
  '\n\nexport interface E {\na?: A;\n"b-c": B[];\n[k: string]: unknown;\n}',
  '\nexport interface F extends E {\r\nf: F;\r\n}',
  '\n\nexport enum G {\n  One = "one",\n  Two = 2\n}\n',
  '\nexport const enum H {}',
  '\n/** I */\nexport enum I { A = "a" }\n\n',
]

function inOnePiece(pieces: string[], options: Options) {
  return format(pieces, options, {batchSize: Infinity})
}

suite('formatter', () => {
  test('a user-supplied style.filepath takes precedence over the default .d.ts filepath', async () => {
    // An angle-bracket type assertion parses in a .ts/.d.ts file, but not in a .tsx file
    const code = ['export const x = <number>y']
    expect(await format(code, DEFAULT_OPTIONS)).toBe('export const x = <number>y;\n')
    await expect(
      format(code, {...DEFAULT_OPTIONS, style: {...DEFAULT_OPTIONS.style, filepath: 'schema.tsx'}}),
    ).rejects.toThrow()
  })

  test('format: false returns the generated text as is', async () => {
    expect(await format(PIECES, {...DEFAULT_OPTIONS, format: false})).toBe(PIECES.join(''))
  })

  test('format: false does not load prettier', () => {
    // In a process of its own, since this one has prettier loaded. Prettier is looked for in both
    // ways it can load: as CommonJS (`require.cache`) and as ESM, which that doesn't list but
    // which loads `node:v8`.
    const script = `
      const prettierLoaded = () =>
        Object.keys(require.cache).some(_ => /[\\\\/]prettier[\\\\/]/.test(_)) ||
        process.moduleLoadList.includes('NativeModule v8')
      const {compile} = require('./dist/src/index.js')
      const loaded = []
      compile({type: 'string'}, 'A', {format: false})
        .then(() => loaded.push(prettierLoaded()))
        .then(() => compile({type: 'string'}, 'A'))
        .then(() => loaded.push(prettierLoaded()))
        .then(() => console.log(JSON.stringify(loaded)))
    `
    // (the second one shows that the check can tell)
    expect(JSON.parse(execFileSync('node', ['-e', script], {encoding: 'utf-8'}))).toEqual([false, true])
  })

  test('formatting a large file in batches of declarations gives the same text as formatting it whole', async () => {
    const expected = await inOnePiece(PIECES, DEFAULT_OPTIONS)
    for (const batchSize of [1, 40, 120, 100_000]) {
      expect(await format(PIECES, DEFAULT_OPTIONS, {batchSize})).toBe(expected)
    }
  })

  test('generated text formats the same through the faster parser as through the `typescript` one', async () => {
    const pieces = [
      ...PIECES,
      '\nexport type J =\n  /** c1 */\n  | "a"[]\n  /** c2 */\n  | {\n      a: (A | B)[];\n    }',
      '\nexport type K = [] | [readonly string[], ...("it\'s" | 1.5e+21)[]] & {[k: string]: never}',
      '\nexport type L = string?', // no type, but the `typescript` parser lets it through: `babel-ts` does not
    ]
    for (const code of [pieces.slice(0, -1), pieces]) {
      expect(await format(code, DEFAULT_OPTIONS, {hasCustomTypes: false})).toBe(
        await prettify(code.join(''), {parser: 'typescript', filepath: 'schema.d.ts', ...DEFAULT_OPTIONS.style}),
      )
    }
  })

  test('user-supplied text that is not TypeScript is an error, also where the faster parser would let it through', async () => {
    const schema = {type: 'object', properties: {a: {type: 'string', format: 'x'}}} as const
    for (const text of ['{', '01', 'null.a', '"\\07"']) {
      await expect(compile(schema, 'A', {formatTypes: {x: text}})).rejects.toThrow()
      await expect(compile({...schema, properties: {a: {tsType: text}}}, 'A')).rejects.toThrow()
      const banner = `/* a */ type B = ${text} /* b */`
      await expect(compile(schema, 'A', {bannerComment: banner})).rejects.toThrow()
    }
  })

  test('nothing in a schema can end a comment early', async () => {
    const key = 'a*/b*/ y: 01; /* '
    for (const schema of [
      {type: 'object', patternProperties: {[key]: {type: 'string'}}},
      {type: 'object', properties: {a: {type: 'array', minItems: '*/ y: 01; /*', items: {type: 'string'}}}},
    ]) {
      const output = await compile(schema as any, 'A')
      expect(output.replace(/\/\*[^]*?\*\//g, '')).not.toContain('01')
    }
  })

  test('batches are joined with the configured line ending', async () => {
    for (const endOfLine of ['crlf', 'cr'] as const) {
      const options = {...DEFAULT_OPTIONS, style: {...DEFAULT_OPTIONS.style, endOfLine}}
      expect(await format(PIECES, options, {batchSize: 1})).toBe(await inOnePiece(PIECES, options))
    }
  })

  test('options that concern the file as a whole are applied to the file as a whole', async () => {
    for (const style of [{insertPragma: true}, {requirePragma: true}, {endOfLine: 'auto' as const}, {rangeEnd: 30}]) {
      const options = {...DEFAULT_OPTIONS, style: {...DEFAULT_OPTIONS.style, ...style}}
      // what prettier itself makes of the whole file (not `inOnePiece`, which takes the same code
      // path as the batched call and so could share its mistake)
      const whole = await prettify(PIECES.join(''), {parser: 'typescript', filepath: 'schema.d.ts', ...options.style})
      expect(await format(PIECES, options, {batchSize: 1})).toBe(whole)
    }
  })
})
