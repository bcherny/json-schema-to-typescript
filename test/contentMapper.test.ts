import {afterAll, beforeAll, describe, expect, test} from 'bun:test'
import {execFile} from 'child_process'
import {mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'fs'
import {createServer} from 'http'
import {AddressInfo} from 'net'
import {tmpdir} from 'os'
import {dirname, join, resolve} from 'path'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

const PACKAGE = {package: 'json-schema-to-typescript'}
const PORT = '{"title": "Config", "type": "object", "properties": {"port": {"type": "integer"}}}'
const WRONG_PORT = `import type {Config} from './config.jsonschema'\nexport const config: Config = {port: 'x'}`

// Runs the real compiler on a project that has this package installed
suite('content mapper', () => {
  let dir: string
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'json2ts-')))
    mkdirSync(join(dir, 'node_modules'))
    symlinkSync(resolve('.'), join(dir, 'node_modules', PACKAGE.package), 'junction')
  })
  afterAll(() => rmSync(dir, {recursive: true}))

  let projects = 0
  function project(files: Record<string, string>, mapper: object = PACKAGE) {
    const cwd = join(dir, `project${projects++}`)
    const write = (files: Record<string, string>) => {
      for (const name in files) {
        mkdirSync(dirname(join(cwd, name)), {recursive: true})
        writeFileSync(join(cwd, name), files[name])
      }
    }
    const compilerOptions = {module: 'esnext', moduleResolution: 'bundler', noEmit: true, strict: true, types: []}
    write({'tsconfig.json': JSON.stringify({compilerOptions, contentMappers: [mapper]}), ...files})
    // (not `execFileSync`: a test's own server has to answer meanwhile)
    const tsc = (...args: string[]): Promise<string> => {
      const compiler = resolve('node_modules/@typescript/native/bin/tsc')
      return new Promise(done =>
        execFile('node', [compiler, ...args, '--runExternalCode'], {cwd, timeout: 30_000}, (_, stdout) => done(stdout)),
      )
    }
    return {tsc, write}
  }

  test('types an import of a schema', async () => {
    const {tsc} = project({'config.jsonschema': PORT, 'a.ts': WRONG_PORT})
    expect(await tsc()).toBe("a.ts(2,32): error TS2322: Type 'string' is not assignable to type 'number'.\n")
  })

  test('types JSON and YAML schemas that a schema points to', async () => {
    const {tsc} = project({
      'schemas.jsonschema': '{"$defs": {"Config": {"$ref": "a.json"}, "Log": {"$ref": "b.yaml"}}}',
      'a.json': PORT,
      'b.yaml': 'title: Log\nenum: [debug, info]',
      'a.ts': `import type {Config, Log} from './schemas.jsonschema'
export const config: Config = {port: 'x'}
export const log: Log = 'warn'`,
    })
    expect(await tsc()).toBe(
      "a.ts(2,32): error TS2322: Type 'string' is not assignable to type 'number'.\n" +
        "a.ts(3,14): error TS2322: Type '\"warn\"' is not assignable to type 'Log'.\n",
    )
  })

  test('an incremental build sees a change to a file that a schema refers to', async () => {
    const {tsc, write} = project({
      'config.jsonschema': '{"properties": {"home": {"$ref": "d\\/a b%23.json"}}}',
      'd/a b#.json': '{"type": "string"}',
      'a.ts': "import type {Config} from './config.jsonschema'\nexport const config: Config = {home: 'x'}",
    })
    expect(await tsc('--incremental')).toBe('')
    write({'d/a b#.json': '{"type": "number"}'})
    expect(await tsc('--incremental')).toContain("Type 'string' is not assignable to type 'number'")
  })

  test.each([
    ['a syntax error', '{"type": "object",,}', '(1,19)', 'Expected double-quoted property name'],
    ['a wrong keyword', '{"properties": {"a": {"type": "strng"}}}', '(1,18)', 'it is the string "strng"'],
    ['a $ref to a missing file', '{"properties": {"a": {"$ref": "b.json"}}}', '(1,32)', 'no such file'],
    ['a $ref to a missing definition', '{"items": {"$ref": "#/$defs/A"}}', '(1,', 'Missing $ref pointer'],
    ['a $ref that is badly encoded', '{"items": {"$ref": "%E0%A4%A"}}', '(1,', 'which a $ref leads to'],
  ])('points at %s in the schema', async (_, schema, position, message) => {
    const output = await project({'config.jsonschema': schema, 'a.ts': WRONG_PORT}).tsc()
    expect(output).toStartWith(`config.jsonschema${position}`)
    expect(output).toContain(message)
  })

  test('takes options, and reports wrong ones in tsconfig.json', async () => {
    const files = {'config.jsonschema': PORT, 'a.ts': WRONG_PORT.replace("'x'", '1, other: 2')}
    expect(await project(files).tsc()).toBe('')
    expect(await project(files, {...PACKAGE, options: {additionalProperties: false}}).tsc()).toContain(
      "'other' does not exist",
    )
    expect(await project(files, {...PACKAGE, options: {maxitems: 1}}).tsc()).toMatch(
      /^tsconfig\.json.*There is no option "maxitems"/,
    )
    expect(await project(files, {...PACKAGE, options: {maxItems: -5}}).tsc()).toMatch(
      /^tsconfig\.json.*Expected options\.max/,
    )
  })

  test('reports a schema that TypeScript would miss changes for', async () => {
    const shared = '{"title": "Config", "properties": {"port": {"$ref": "port.json"}}}'
    const {tsc, write} = project({
      '../shared/config.jsonschema': shared,
      '../shared/port.json': '{"type": "integer"}',
      'a.ts': WRONG_PORT.replace('./', '../shared/'),
    })
    expect(await tsc()).toContain(
      '../shared/config.jsonschema(1,54): error json2ts2: This schema refers to "port.json"',
    )
    write({'config.jsonschema': '{"$ref": "../shared/config.jsonschema"}', 'a.ts': WRONG_PORT})
    expect(await tsc('--incremental')).toContain("Type 'string' is not assignable to type 'number'")
    write({'../shared/port.json': '{"type": "string"}'})
    expect(await tsc('--incremental')).toBe('')
  })

  test('an unchanged project is up to date', async () => {
    const folders = Array.from({length: 12}, (_, i) => [`d${i}/a.jsonschema`, PORT])
    const {tsc} = project({...Object.fromEntries(folders), 'a.ts': 'export {}'})
    expect(await tsc('--build', '--incremental')).toBe('')
    for (let i = 0; i < 3; i++) {
      expect(await tsc('--build', '--incremental', '--verbose')).toContain('is up to date')
    }
  })

  test('types an enum with `erasableSyntaxOnly`', async () => {
    const {tsc} = project({
      'config.jsonschema': '{"properties": {"a": {"enum": ["a"], "tsEnumNames": ["A"]}}}',
      'a.ts':
        "import type {Config, A} from './config.jsonschema'\nexport const config: Config = {a: 1}\nexport type B = A",
    })
    expect(await tsc('--erasableSyntaxOnly')).toBe(
      "a.ts(2,32): error TS2322: Type 'number' is not assignable to type 'A'.\n",
    )
  })

  // A schema can come from anywhere, and an editor reads it as soon as it opens the project
  test('a schema downloads nothing, unless the project allows it', async () => {
    let requests = 0
    const server = createServer((_, response) => {
      requests++
      response.end('{}')
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.json`
      const files = {'config.jsonschema': `{"properties": {"port": {"$ref": "${url}"}}}`, 'a.ts': WRONG_PORT}
      const refused = 'no resolver in $refOptions.resolve is for it'
      expect(await project(files).tsc()).toContain(refused)
      expect(await project(files, {...PACKAGE, options: {maxitems: 1}}).tsc()).toContain(refused)
      expect(requests).toBe(0)
      const options = {$refOptions: {resolve: {http: {safeUrlResolver: false}}}}
      expect(await project(files, {...PACKAGE, options}).tsc()).toBe('')
      expect(requests).toBe(1)
    } finally {
      server.close()
    }
  })

  test.each([
    ...(process.platform === 'win32' ? [] : ['/dev/zero', '/dev/zero?x', 'file:///dev/zero']),
    '//example.com/share/a.json',
    '\\\\\\\\example.com\\\\share\\\\a.json',
    'file://example.com/share/a.json',
    'file:////example.com/share/a.json',
  ])("a schema can't make the compiler open %s", async $ref => {
    const files = {'config.jsonschema': `{"items": {"$ref": "${$ref}"}}`, 'a.ts': WRONG_PORT}
    for (const options of [{}, {$refOptions: {resolve: {file: true}}}]) {
      expect(await project(files, {...PACKAGE, options}).tsc()).toContain(
        'no resolver in $refOptions.resolve is for it',
      )
    }
  })
})
