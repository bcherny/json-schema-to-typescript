import {beforeAll, describe, expect, test} from 'bun:test'
import {readdirSync, readFileSync} from 'fs'
import {join} from 'path'
import {createContext, runInContext, runInNewContext} from 'vm'
import {isDeepEqual} from '../src/objects'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

suite('in a browser', () => {
  // The built package, with the stand-ins for Node's modules that a bundler adds, where there is no Node
  let compile: (schema: string) => Promise<string>
  beforeAll(async () => {
    const {outputs} = await Bun.build({
      entrypoints: [join(__dirname, 'browserEntry.mjs')],
      target: 'browser',
    })
    const browser = createContext({AbortSignal, console, fetch, TextDecoder, URL})
    runInContext('globalThis.process = {env: {}, cwd: () => "/"}', browser)
    runInContext(await outputs[0]!.text(), browser)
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

  const schemas = join(__dirname, 'corpus/schemas')
  for (const file of readdirSync(schemas)) {
    test(file, async () => {
      expect(await compile(readFileSync(join(schemas, file), 'utf8'))).toContain('export ')
    })
  }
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
