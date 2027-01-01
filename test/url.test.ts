import {afterAll, afterEach, beforeAll, describe, expect, test} from 'bun:test'
import {ChildProcess, spawn} from 'child_process'
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join, resolve} from 'path'
import {compileFiles, compileFromFile, Options} from '../src'
import {hasOnly} from './e2eCases'

const CLI = resolve('dist/src/cli.js')
const suite = hasOnly() ? describe.skip : describe

const DEFINITION = {type: 'object', properties: {q: {type: 'number'}}}
const API = `
openapi: 3.1.1
info: {title: Pets, version: 1.0.0}
paths: {}
components:
  schemas:
    Pet: {type: object, properties: {name: {type: string}}}
`

/** What the server answers, by path */
const PAGES: Record<string, unknown> = {
  '/person.json': {
    type: 'object',
    // (what was typed, but for the password)
    properties: {a: {$ref: '#/definitions/Q'}, b: {$ref: 'person.json?key=SECRET&all=*#/definitions/Q'}},
    definitions: {Q: DEFINITION},
  },
  '/api': API,
  '/beside.json': {type: 'object', properties: {name: {$ref: 'name.json'}}},
  '/name.json': {title: 'Name', type: 'string'},
  '/local.json': {properties: {a: {$ref: 'file:///etc/hosts'}}},
  '/root.json': {properties: {a: {$ref: '/etc/hosts'}}},
  '/other/query.json': {properties: {a: {$ref: '?name=B'}, b: {$ref: 'query.json'}}},
  '/flow.yaml': '{type: object, properties: {a: {type: string}}}',
  '/id.json': {$id: '{origin}/there/id.json', properties: {a: {$ref: 'name-by-id'}, b: {$ref: 'name.json'}}},
  '/there/name-by-id': {title: 'ById', type: 'string'},
  '/there/name.json': {title: 'Wrong', type: 'string'},
  '/Order%20Item.json': DEFINITION,
  '/page': '<!DOCTYPE html><p>Hello',
  '/syntax.json': '{"type": }',
  '/mistake.json': {type: 'strng'},
  '/list.json': [1],
  '/pointer.json': {$ref: '#/definitions/none'},
  '/draft.json': {$schema: 'http://json-schema.org/draft-07/schema#', properties: {a: {$ref: 'name.json'}}},
}

suite('a URL as the input', () => {
  let server: ReturnType<typeof Bun.serve>
  let top: string
  let child: ChildProcess | undefined
  /** The answer of `/live`; undefined is an error */
  let live: string | undefined
  let asked = 0

  const at = (path: string, host = 'localhost') => `http://ada:SECRET@${host}:${server.port}${path}?key=SECRET&all=*`
  const compiled = (path: string, options: Partial<Options> = {}) =>
    compileFromFile(at(path), {bannerComment: '', additionalProperties: false, ...options})
  const trusting = {$refOptions: {resolve: {http: {safeUrlResolver: false}}}}

  beforeAll(() => {
    top = mkdtempSync(join(tmpdir(), 'json2ts-url-'))
    server = Bun.serve({
      port: 0,
      fetch(request) {
        const {pathname} = new URL(request.url)
        if (pathname === '/live') {
          asked++
          return new Response(live ?? '', {status: live === undefined ? 503 : 200})
        }
        if (pathname.startsWith('/moved')) {
          const location = new URL(pathname.slice('/moved'.length), request.url)
          return new Response('', {status: 302, headers: {location: `${location}?key=SECRET`}})
        }
        if (pathname === '/other/query.json' && !request.url.includes('SECRET')) {
          return Response.json({title: request.url.includes('name=B') ? 'B' : 'Plain', type: 'string'})
        }
        if (pathname === '/who') {
          const {authorization, 'x-name': name} = Object.fromEntries(request.headers)
          return Response.json({enum: [authorization, name]})
        }
        const page = PAGES[pathname]
        return typeof page === 'string'
          ? new Response(page)
          : page
            ? new Response(JSON.stringify(page).replace('{origin}', new URL(request.url).origin))
            : new Response('', {status: 404})
      },
    })
  })
  afterEach(async () => {
    if (child && child.exitCode === null) {
      const exit = new Promise(_ => child!.once('exit', _))
      child.kill()
      await exit
    }
    child = undefined
  })
  afterAll(() => {
    server?.stop(true)
    rmSync(top, {recursive: true, force: true, maxRetries: 5})
  })

  /** (not `spawnSync`, as the server is in this process) */
  async function run(...args: string[]): Promise<{code: number | null; stdout: string; stderr: string}> {
    const child = spawn('node', [CLI, ...args], {cwd: top, stdio: ['ignore', 'pipe', 'pipe']})
    let [stdout, stderr] = ['', '']
    child.stdout.on('data', _ => (stdout += String(_)))
    child.stderr.on('data', _ => (stderr += String(_)))
    const code = await new Promise<number | null>(_ => child.once('close', _))
    return {code, stdout, stderr}
  }

  test('compiles it, on this machine too, and names it after the path', async () => {
    const types = await compiled('/person.json')
    expect(types).toContain('export interface Person {\n  a?: Q;\n  b?: Q;\n}')
    expect(types.match(/interface/g)).toHaveLength(2)
    expect(await compiled('/person.json', {declareExternallyReferenced: false})).toBe(types)
    expect(await compiled('/Order%20Item.json')).toContain('interface OrderItem {')
    const others = await compiled('/other/query.json', {...trusting, declareExternallyReferenced: false})
    expect(others).toContain('  b?: Plain;')
    expect(others).not.toContain('type Plain')
  })

  test('takes the options as they are when it is called', async () => {
    const options = {bannerComment: '', additionalProperties: false}
    const types = compileFromFile(at('/person.json'), options)
    options.additionalProperties = true
    expect(await types).not.toContain('unknown')
  })

  test('takes YAML without an extension', async () => {
    expect(await compiled('/api')).toContain('export interface Pet {\n  name?: string;\n}')
    expect(await compiled('/flow.yaml')).toContain('  a?: string;')
  })

  test('sends the password and the headers', async () => {
    const http = {headers: {'x-name': 'Bo'}}
    const login = `Basic ${Buffer.from('ada:SECRET').toString('base64')}`
    expect(await compiled('/who', {$refOptions: {resolve: {http}}})).toContain(`"${login}" | "Bo"`)
  })

  test('works with http: false, and with a read function', async () => {
    expect(await compiled('/person.json', {$refOptions: {resolve: {http: false}}})).toContain('interface Person')
    const read = ({url}: {url: string}) => ({title: url.includes('key=SECRET') ? 'Whole' : 'Part', type: 'string'})
    for (const resolver of [{http: {read}}, {mine: {order: 1, canRead: /^http:/, read}}]) {
      expect(await compiled('/person.json', {$refOptions: {resolve: resolver}})).toContain('type Whole = string')
    }
    const reading = (read: () => unknown) => compiled('/person.json', {$refOptions: {resolve: {http: {read}}}})
    const node: Record<string, unknown> = {title: 'Node'}
    node.properties = {next: node}
    expect(await reading(() => node)).toContain('interface Node {\n  next?: Node;')
    expect(await reading(async () => new TextEncoder().encode('{"type": "string"}').buffer)).toContain('= string')
    const mine = {canRead: /^http/, read: {title: 'Mine', type: 'string'}}
    expect(await compiled('/person.json', {$refOptions: {resolve: {http: false, mine}}})).toContain('type Mine')
    const nothing = {mine: {order: 1, canRead: true, read: async () => undefined}}
    expect(await compiled('/person.json', {$refOptions: {resolve: nothing}})).toContain('interface Person')
  })

  test('a $ref or a redirect to a private network still needs an option', async () => {
    await expect(compiled('/beside.json')).rejects.toThrow('is in a private network')
    expect(await compiled('/beside.json', trusting)).toContain('name?: Name;')
    await expect(compiled('/moved/person.json')).rejects.toThrow(
      /it redirects, and localhost:\d+ is in a private network/,
    )
  })

  test('$refs start from what it redirects to, or from its $id if there is nothing', async () => {
    expect(await compiled('/moved/beside.json', trusting)).toContain('name?: Name;')
    expect(await compiled('/moved/who', trusting)).toContain('"Basic ')
    expect(await compiled('/other/query.json', trusting)).toContain('  a?: B;\n  b?: Plain;')
    expect(await compiled('/id.json', trusting)).toContain('  a?: ById;\n  b?: Name;')
  })

  test('resolve: false switches $refs off, and not the input', async () => {
    const off = {$refOptions: {resolve: false}} as unknown as Partial<Options>
    expect(await compiled('/name.json', off)).toContain('type Name = string')
    await expect(compiled('/beside.json', off)).rejects.toThrow('external is off')
  })

  test('the schema can not read local files', async () => {
    await expect(compiled('/local.json', trusting)).rejects.toThrow('to a local file')
    // (a path is one on the server)
    await expect(compiled('/root.json', trusting)).rejects.toThrow('HTTP status 404')
    await expect(compiled('/root.json', {...trusting, cwd: undefined})).rejects.toThrow('HTTP status 404')
    await expect(compiled('/person.json', {cwd: top})).rejects.toThrow("cwd can't be a directory")
  })

  test('errors and types have no part of the URL that can be secret', async () => {
    const paths = Object.keys(PAGES).concat('/moved/person.json', '/none')
    for (const options of [{}, trusting, {...trusting, validators: true, exportSchema: true}]) {
      for (const path of paths) {
        const result = await compiled(path, options).catch(error => Bun.inspect(error) + String(error.stack))
        expect(result).not.toContain('SECRET')
        expect(result).not.toContain('ada')
      }
    }
    await expect(compiled('/none')).rejects.toThrow(
      /^Unable to read "http:\/\/localhost:\d+\/none\?…": HTTP status 404$/,
    )
    const http = {read: ({url}: {url: string}) => Promise.reject(new Error(`no ${url}`))}
    await expect(compiled('/none', {$refOptions: {resolve: {http}}})).rejects.toThrow(/: no http:\S+\/none\?…$/)
    await expect(compiled('/page')).rejects.toThrow('it is a web page')
    await expect(compiled('/syntax.json')).rejects.toThrow(
      /Error parsing JSON at "http:\/\/localhost:\d+\/syntax.json"/,
    )
    await expect(compiled('/mistake.json')).rejects.toThrow('Did you mean "string"?')
    await expect(compileFromFile('https://ada:SECRET@:1')).rejects.toThrow('not a valid one')
    const file = {filename: at('/person.json'), outputPath: 'a.d.ts'}
    await expect(compileFiles([file, file])).rejects.toThrow('Only files')
  })

  test('the command line and --check', async () => {
    live = JSON.stringify({title: 'Live', type: 'string'})
    const args = [at('/live'), 'live.d.ts']
    expect(await run(...args)).toMatchObject({code: 0, stderr: '', stdout: expect.stringContaining('with Live')})
    expect(await run(...args, '--check')).toMatchObject({code: 0, stdout: 'The types are up to date\n'})
    live = undefined
    const failed = await run(...args, '--check')
    expect(failed).toMatchObject({code: 1, stdout: ''})
    expect(failed.stderr).toMatch(
      /^error: Unable to read "\S+\/live\?…": HTTP status 503.* --check has nothing to compare/,
    )

    const free = Bun.serve({port: 0, fetch: () => new Response()})
    const {port} = free
    free.stop(true)
    const {stderr} = await run(`http://localhost:${port}/a.json?key=SECRET`, 'a.d.ts')
    expect(stderr).toBe(
      `error: Unable to read "http://localhost:${port}/a.json?…": nothing answers there (ECONNREFUSED). Is the server running?\n`,
    )
    for (const more of [
      ['-o', at('/person.json')],
      ['--imports'],
      ['b', 'c'],
      ['-i', 'x'],
      ['--cwd', '.'],
      ['-o', 'x', '-o', 'y'],
    ]) {
      const {code, stderr} = await run('-i', at('/person.json'), ...more)
      expect(code).toBe(1)
      expect(stderr).not.toContain('SECRET')
      expect((await run('-i', 'https://ada:a#SECRET@x.test/a', ...more)).stderr).not.toContain('SECRET')
    }
  }, 30_000)

  test('--watch follows it, from a config file too, and tells about a server that is gone only once', async () => {
    const config = [
      {input: at('/live'), output: 'watched.d.ts', ...trusting},
      {input: at('/live'), output: 'watched.ts', validators: true},
    ]
    writeFileSync(join(top, 'json2ts.config.js'), `export default ${JSON.stringify(config)}`)
    writeFileSync(join(top, 'package.json'), '{"type": "module"}')
    live = undefined
    let output = ''
    child = spawn('node', [CLI, '--watch'], {cwd: top})
    child.stdout!.on('data', _ => (output += String(_)))
    child.stderr!.on('data', _ => (output += String(_)))
    const until = async (isDone: () => boolean) => {
      for (const start = Date.now(); !isDone(); await Bun.sleep(20)) {
        if (Date.now() - start > 40_000 || child!.exitCode !== null) {
          throw new Error(`It didn't happen: ${isDone}. The output so far:\n${output}`)
        }
      }
    }
    const types = () => (existsSync(join(top, 'watched.d.ts')) ? readFileSync(join(top, 'watched.d.ts'), 'utf-8') : '')
    const errors = () => output.split('HTTP status 503').length - 1

    // It need not be there yet
    await until(() => output.includes('Watching for changes'))
    expect(errors()).toBe(1)
    live = JSON.stringify({title: 'Live', type: 'string'})
    await until(() => types().includes('Live = string'))
    await until(() => existsSync(join(top, 'watched.ts')))

    // While it restarts, nothing is said at first
    const before = asked
    live = undefined
    await until(() => asked >= before + 2)
    expect(errors()).toBe(1)
    await until(() => errors() === 2)
    expect(types()).toContain('Live = string')
    live = JSON.stringify({title: 'Live', type: 'number'})
    await until(() => types().includes('Live = number'))
    expect(errors()).toBe(2)

    // What a $ref leads to can be there later
    live = JSON.stringify({title: 'Live', properties: {later: {$ref: 'later.json'}}})
    await until(() => output.includes('HTTP status 404'))
    PAGES['/later.json'] = {title: 'Later', type: 'string'}
    await until(() => types().includes('later?: Later'))
    expect(output.split('HTTP status 404')).toHaveLength(2)
    expect(output).not.toContain('SECRET')
  }, 120_000)
})
