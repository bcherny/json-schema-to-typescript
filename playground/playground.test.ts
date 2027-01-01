import {beforeAll, describe, expect, test} from 'bun:test'
import {existsSync, readFileSync} from 'fs'
import {join} from 'path'
import {deflateRawSync} from 'zlib'
import {DEFAULT_OPTIONS} from '../src'
import {EXAMPLES} from './src/examples'
import {formatJSON, isYAML} from './src/language'
import {fromHash, toHash, TooLarge} from './src/link'
import {OPTIONS, toCommand, toLibraryOptions} from './src/options'
import type {Response, SchemaRequest} from './src/protocol'

const linkTo = (text: string) => `#code=${deflateRawSync(text).toString('base64url')}`

describe('links', () => {
  test('hold the schema and the options', async () => {
    const state = {schema: '{"title": "Ünïcode & #100% 🎉"}', options: {'style.semi': false, maxItems: 5}}
    expect(await fromHash(await toHash(state))).toEqual(state)
    const example = {example: 'compose', options: {declarationStyle: 'type'}}
    expect(await toHash(example)).toBe('#example=compose&declarationStyle=type')
    expect(await fromHash(await toHash(example))).toEqual(example)
  })

  test('end in a character that sites do not take for punctuation', async () => {
    // (varied enough that about one in ten ends so)
    const words = (seed: number) => Array.from({length: 40}, (_, i) => ((seed * (i + 7) * 7919) % 9973).toString(36))
    const schemas = Array.from({length: 100}, (_, i) => JSON.stringify({description: words(i + 1).join(' ')}))
    const links = await Promise.all(schemas.map(schema => toHash({schema, options: {}})))
    expect(links.filter(_ => !/[a-z0-9]$/i.test(_))).toEqual([])
    const ended = links.findIndex(_ => _.endsWith('&end'))
    expect(await fromHash(links[ended]!)).toEqual({schema: schemas[ended]!, options: {}})
    expect(await fromHash(links[ended]!.replace('&end', ''))).toEqual({schema: schemas[ended]!, options: {}})
  })

  test('of the previous demo still work', async () => {
    const schema = '{\n  "$ref": "#/definitions/a&b", "description": "50% = 1/2"\n}'
    expect(await fromHash(`#schema=${encodeURI(schema)}`)).toEqual({schema, options: {}})
  })

  test('set no option that has no control, and none to what it cannot be', async () => {
    const hash = `${linkTo('{}')}&bannerComment=x&$refOptions=1&__proto__=1&declarationStyle=class&maxItems=1e9&readonly=1`
    expect(await fromHash(hash)).toEqual({schema: '{}', options: {}})
  })

  test('that are damaged, or unpack to too much, are an error', async () => {
    await expect(fromHash('#code=!!!')).rejects.toThrow()
    await expect(fromHash(linkTo('{"a": "some text to pack"}').slice(0, 20))).rejects.toThrow()
    await expect(fromHash(linkTo(' '.repeat(50_000_000)))).rejects.toBeInstanceOf(TooLarge)
    await expect(toHash({schema: ' '.repeat(50_000_000), options: {}})).rejects.toBeInstanceOf(TooLarge)
  })
})

test('a link keeps that extra properties are allowed, which is not the default for an OpenAPI document', async () => {
  const state = {schema: '{}', options: {additionalProperties: true}}
  expect(await fromHash(await toHash(state))).toEqual(state)
})

test('the options have the defaults of the library', () => {
  const {style, ...others} = DEFAULT_OPTIONS
  // (not set, it is on, but leaves out definitions with a mistake)
  expect(others.unreachableDefinitions).toBeUndefined()
  others.unreachableDefinitions = true
  const defaults = {...others, ...Object.fromEntries(Object.entries(style).map(([key, _]) => [`style.${key}`, _]))}
  expect(defaults).toMatchObject(Object.fromEntries(OPTIONS.map(_ => [_.key, _.default])))
  expect(toLibraryOptions({readonly: true, 'style.semi': false})).toEqual({readonly: true, style: {semi: false}})
  expect(toCommand({readonly: true, 'style.semi': false, maxItems: 5}, true)).toBe(
    'npx --package=json-schema-to-typescript json2ts -i schema.yaml -o schema.d.ts --readonly --no-style.semi --maxItems=5',
  )
})

test('the examples exist', () => {
  expect(EXAMPLES.filter(_ => !existsSync(join(import.meta.dir, _.file)))).toEqual([])
})

test('YAML is told from JSON', () => {
  expect(['', ' {"a": 1}', '{', 'true', '[1]', '"a"'].filter(isYAML)).toEqual([])
  expect(['"title": A\ntype: object', 'title: A', '# {', '- a', 'true: 1'].filter(_ => !isYAML(_))).toEqual([])
})

test('formatting changes only the layout', () => {
  const text = '{"b":{"maximum":9223372036854775807,"a":[]},"1":[1.0,"{,}\\"[",{}],"c":true}'
  expect(formatJSON(text)).toBe(`{
  "b": {
    "maximum": 9223372036854775807,
    "a": []
  },
  "1": [
    1.0,
    "{,}\\"[",
    {}
  ],
  "c": true
}
`)
  const schema = JSON.stringify(
    EXAMPLES.filter(_ => /json$/.test(_.file)).map(_ =>
      JSON.parse(readFileSync(join(import.meta.dir, _.file), 'utf8')),
    ),
  )
  expect(formatJSON(schema)).toBe(JSON.stringify(JSON.parse(schema), null, 2) + '\n')
})

describe('the worker', () => {
  // As the page gets it, and without Bun's `process`, as browsers have none
  let script: string
  // What runs validators needs a package that is only installed here, and not in the folder above, which has these tests too
  const withoutCheck: Bun.BunPlugin = {
    name: 'without check.ts',
    setup: build => void build.onLoad({filter: /src.check\.ts$/}, () => ({contents: 'export {}', loader: 'ts'})),
  }
  beforeAll(async () => {
    const entrypoints = [join(import.meta.dir, 'src/worker.ts')]
    const {outputs} = await Bun.build({entrypoints, target: 'browser', plugins: [withoutCheck]})
    const text = `globalThis.process = undefined\n${await outputs[0]!.text()}`
    script = URL.createObjectURL(new Blob([text], {type: 'text/javascript'}))
  })

  async function ask(text: string, {options = {}, hosts = []}: Partial<SchemaRequest> = {}): Promise<Response> {
    const worker = new Worker(script)
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = ({data}) => data !== 'ready' && resolve(data)
        worker.onerror = reject
        worker.postMessage({id: 1, text, options, hosts} satisfies SchemaRequest & {id: number})
      })
    } finally {
      worker.terminate()
    }
  }

  test('compiles JSON and YAML', async () => {
    const typescript = 'export interface Schema {\n  a?: string;\n}\n'
    const options = {additionalProperties: false}
    expect(await ask('{"properties": {"a": {"type": "string"}}}', {options})).toMatchObject({id: 1, typescript})
    expect(await ask('properties:\n  a:\n    type: string', {options})).toMatchObject({typescript})
    expect(await ask(' ')).toMatchObject({typescript: ''})
  })

  test('says what is wrong, and where', async () => {
    expect(await ask('{"a": }')).toMatchObject({
      problem: {message: expect.stringMatching(/^This isn’t valid JSON/), offset: -1},
    })
    expect(await ask('a: [\nb: 1')).toMatchObject({
      problem: {message: expect.stringMatching(/^This isn’t valid YAML/), offset: 5},
    })
    expect(await ask('{"properties": {"a": {"type": "strng"}}}')).toMatchObject({problem: {key: 'a'}})
    expect(await ask('{"properties": {"a": {"minItems": 2, "maxItems": 1}}}')).toMatchObject({problem: {key: 'a'}})
    expect(await ask('{"properties": {"a": {"$ref": "#/$defs/b"}}}')).toMatchObject({problem: {$ref: '#/$defs/b'}})
    expect(await ask('{"properties": {"a": {"$ref": "b.json"}}}')).toMatchObject({problem: {$ref: 'b.json'}})
  })

  test('downloads only from sites that the person allows', async () => {
    let downloads = 0
    const server = Bun.serve({port: 0, fetch: () => (downloads++, Response.json({type: 'string'}))})
    try {
      const {host} = server.url
      const byRef = JSON.stringify({properties: {a: {$ref: `${server.url}a.json`}}})
      const byId = JSON.stringify({$id: `${server.url}`, properties: {a: {$ref: 'a.json'}}})
      for (const schema of [byRef, byId]) {
        expect(await ask(schema)).toMatchObject({problem: {host}})
        expect(await ask(schema, {hosts: ['example.com']})).toMatchObject({problem: {host}})
      }
      expect(downloads).toBe(0)
      for (const schema of [byRef, byId]) {
        expect(await ask(schema, {hosts: [host]})).toMatchObject({typescript: expect.stringContaining('a?: string')})
      }
      expect(downloads).toBe(2)
    } finally {
      await server.stop(true)
    }
  })
  test('says why a download failed, and follows no redirect', async () => {
    let other = 0
    const elsewhere = Bun.serve({port: 0, fetch: () => (other++, Response.json({type: 'string'}))})
    const server = Bun.serve({
      port: 0,
      fetch: ({url}) =>
        url.endsWith('moved.json') ? Response.redirect(elsewhere.url.href) : new Response('', {status: 404}),
    })
    try {
      const hosts = [server.url.host]
      const ask404 = ask(JSON.stringify({$id: server.url.href, properties: {a: {$ref: 'a.json'}}}), {hosts})
      expect(await ask404).toMatchObject({problem: {message: expect.stringContaining('HTTP status 404')}})
      const askMoved = ask(JSON.stringify({properties: {a: {$ref: `${server.url}moved.json`}}}), {hosts})
      expect(await askMoved).toMatchObject({problem: {message: expect.stringContaining('it redirects')}})
      expect(other).toBe(0)
    } finally {
      await Promise.all([server.stop(true), elsewhere.stop(true)])
    }
  })
})
