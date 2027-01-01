import {afterEach, describe, expect, test} from 'bun:test'
import {ChildProcess, spawn, spawnSync} from 'child_process'
import {closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {dirname, join, resolve} from 'path'
import ts from 'typescript'
import {hasOnly} from './e2eCases'

const CLI = resolve('dist/src/cli.js')
const suite = hasOnly() ? describe.skip : describe

const ADDRESS = '{"title": "Address", "type": "object", "properties": {"city": {"type": "string"}}}'
const PERSON = '{"title": "Person", "type": "object", "properties": {"home": {"$ref": "address.json"}}}'
const SCHEMAS = {'schemas/address.json': ADDRESS, 'schemas/person.json': PERSON}

/** A project with the package installed */
class Project {
  readonly top = mkdtempSync(join(tmpdir(), 'json2ts-config-'))
  output = ''
  private child: ChildProcess | undefined

  constructor(files: Record<string, string>) {
    this.write('package.json', '{}')
    mkdirSync(join(this.top, 'node_modules'))
    symlinkSync(resolve('.'), join(this.top, 'node_modules/json-schema-to-typescript'), 'junction')
    Object.entries(files).forEach(([path, text]) => this.write(path, text))
  }
  write(path: string, text: string): void {
    mkdirSync(dirname(join(this.top, path)), {recursive: true})
    writeFileSync(join(this.top, path), text)
  }
  config(code: string, name = 'json2ts.config.ts'): void {
    this.write(name, `import {defineConfig} from 'json-schema-to-typescript'\nexport default defineConfig(${code})\n`)
  }
  read(path: string): string | undefined {
    try {
      return readFileSync(join(this.top, path), 'utf-8')
    } catch (error) {
      // (`--watch` may remove it at any time, also right after a look at whether it exists)
      // (on Windows, a file that is being removed can't be opened, which is an EPERM)
      const {code} = error as NodeJS.ErrnoException
      if (code === 'ENOENT' || (code === 'EPERM' && process.platform === 'win32')) {
        return undefined
      }
      throw error
    }
  }
  run(args: string[] = [], options: {cwd?: string; input?: string} = {}) {
    const cwd = join(this.top, options.cwd ?? '')
    const {status, stdout, stderr} = spawnSync('node', [CLI, ...args], {
      cwd,
      input: options.input ?? '',
      encoding: 'utf-8',
      timeout: 20_000,
    })
    return {status, stdout, stderr: stderr.replace(/\\/g, '/')}
  }
  /** Runs it, and expects it to work without a word on stderr, such as a warning of Node's */
  succeed(...args: string[]): string {
    const {status, stdout, stderr} = this.run(args)
    expect({status, stderr}).toEqual({status: 0, stderr: ''})
    return stdout.replace(/\(\d+ ms\)/, '(N ms)')
  }
  fail(...args: string[]): string {
    const {status, stdout, stderr} = this.run(args)
    expect({status, stdout}).toEqual({status: 1, stdout: ''})
    return stderr
  }
  async watch(runtime = 'node'): Promise<void> {
    this.child = spawn(runtime, [CLI, '--watch'], {cwd: this.top})
    for (const stream of [this.child.stdout!, this.child.stderr!]) {
      stream.on('data', data => (this.output += String(data).replace(/\\/g, '/')))
    }
    await this.until(() => this.output.includes('Watching for changes'))
  }
  async until(isDone: () => boolean): Promise<void> {
    for (const start = Date.now(); !isDone(); await Bun.sleep(5)) {
      if (Date.now() - start > 20_000 || this.child?.exitCode != null) {
        throw new Error(`It didn't happen: ${isDone}. The output so far:\n${this.output}`)
      }
    }
  }
  async stop(): Promise<void> {
    if (this.child && this.child.exitCode === null) {
      const exit = new Promise(_ => this.child!.once('exit', _))
      this.child.kill()
      await exit
    }
    rmSync(this.top, {recursive: true, force: true, maxRetries: 5})
  }
}

const projects: Project[] = []
function project(files: Record<string, string> = {}): Project {
  projects.push(new Project(files))
  return projects[projects.length - 1]
}
afterEach(async () => {
  await Promise.all(projects.splice(0).map(_ => _.stop()))
})

suite('json2ts with a config file', () => {
  // Node.js 20, and 22 up to 22.14, run no TypeScript and have no hooks
  const runOnOlderNode = (p: Project) => {
    const older = `require('module').registerHooks = undefined; require(${JSON.stringify(CLI)})`
    const args = ['--no-experimental-strip-types', '-e', older]
    return spawnSync('node', args, {cwd: p.top, input: '', encoding: 'utf-8'})
  }
  test.each([
    ['json2ts.config.ts', `export default {input: 'a.json', output: 'a.ts'}`],
    ['json2ts.config.mjs', `import input from './a.json'\nexport default {input: () => input, output: 'a.ts'}`],
  ])('says which version of Node.js %s needs', (name, code) => {
    const p = project({'a.json': '{"type": "string"}', [name]: code})
    const {status, stderr} = runOnOlderNode(p)
    expect({status, stderr}).toEqual({
      status: 1,
      stderr: expect.stringContaining(
        `error: Unable to run ${name}: this version needs Node.js 22.19 or later, and you have `,
      ),
    })
    expect(stderr).not.toContain('\n    at ')
  })
  test('names a file there that no version of Node.js runs', () => {
    const p = project({'x.css': '', 'json2ts.config.mjs': `import './x.css'`})
    const {status, stderr} = runOnOlderNode(p)
    expect({status, stderr}).toEqual({status: 1, stderr: expect.stringContaining('Unknown file extension ".css"')})
    expect(stderr).not.toContain('this version needs')
  })

  test('compiles each entry with its own options, and says what it wrote', () => {
    const p = project(SCHEMAS)
    p.config(`[
      {input: 'schemas', output: 'types', imports: true, additionalProperties: false},
      {input: 'schemas/*.json', output: 'all.ts', bannerComment: undefined},
      {input: () => ({type: 'object'}), output: 'code/order.d.ts', customName: () => 'Custom'},
      {input: async () => ({type: 'string'}), output: 'named.ts', name: 'Name', bannerComment: ''},
    ]`)
    expect(p.succeed()).toBe('Updated 5 files (N ms)\n')
    expect(p.read('types/person.d.ts')).toContain('import type {Address} from "./address.js"')
    expect(p.read('types/person.d.ts')).not.toContain('[k: string]')
    expect(p.read('all.ts')).toContain('automatically generated')
    expect(p.read('all.ts')).toContain('export interface Address')
    expect(p.read('all.ts')).toContain('[k: string]')
    expect(p.read('code/order.d.ts')).toContain('export interface Custom')
    expect(p.read('named.ts')).toBe('export type Name = string;\n')

    expect(p.succeed()).toBe('No types changed (N ms)\n')
    p.write('schemas/address.json', ADDRESS.replace('string', 'number'))
    expect(p.succeed()).toBe('Updated 2 files (N ms)\n')
  })

  test('validators: true writes code that checks data, and not into a .d.ts file', () => {
    const p = project(SCHEMAS)
    const string = "input: () => ({type: 'string'}), validators: true"
    p.config(`[{input: 'schemas', output: 'src', validators: true}, {${string}, output: 'code/order.ts'}]`)
    p.succeed()
    expect(p.read('src/person.ts')).toContain('export const Person: Validator<Person>')
    expect(p.read('code/order.ts')).toContain('export const Order: Validator<Order>')
    expect(p.succeed()).toBe('No types changed (N ms)\n')

    p.write('src/person.ts', 'export const mine = 1')
    expect(p.fail()).toContain('"src/person.ts" would be replaced')
    for (const entry of [string, "input: 'schemas/person.json', validators: true"]) {
      p.config(`{${entry}, output: 'order.d.ts'}`)
      expect(p.fail()).toContain('"order.d.ts" can\'t hold the code that validators adds')
    }
    p.config("{input: 'schemas', output: 'lib', validators: true, imports: true}")
    p.succeed()
    p.config("{input: 'schemas', output: 'all.ts', validators: true}")
    p.succeed()
    expect(p.read('all.ts')).toContain('export const Person: Validator<Person>')
  })

  test('names a type after its output if nothing else names it', () => {
    const p = project()
    p.config("{input: () => ({type: 'string'}), output: 'types/order-line.d.ts'}")
    expect(p.succeed()).toBe('Updated types/order-line.d.ts with OrderLine (N ms)\n')
    expect(p.read('types/order-line.d.ts')).toContain('export type OrderLine = string')
  })

  test('--check compares all of them, and writes nothing', () => {
    const p = project(SCHEMAS)
    p.config("[{input: 'schemas', output: 'types'}, {input: () => true, output: 'any.ts'}]")
    expect(p.fail('--check')).toContain(
      '  types/address.d.ts (missing)\n  types/person.d.ts (missing)\n  any.ts (missing)\n',
    )
    expect(p.read('any.ts')).toBeUndefined()
    p.succeed()
    expect(p.succeed('--check')).toBe('The types are up to date\n')
    expect(p.fail('--check', '--watch')).toContain("--check can't be combined with --watch")

    // Two entries can share a directory
    p.config("[{input: 'schemas', output: 'types'}, {input: 'schemas/person.json', output: 'types/other.d.ts'}]")
    p.succeed()
    expect(p.succeed('--check')).toBe('The types are up to date\n')
    p.config("{input: 'schemas', output: 'types'}")
    expect(p.fail('--check')).toContain('No schema makes these files any more:\n\n  types/other.d.ts\n')

    // Of a build folder, only what is next to our types counts
    const types = p.read('types/other.d.ts')!
    p.config("[{input: 'schemas', output: 'all'}, {input: 'schemas', output: 'all/dist/types'}]")
    p.succeed()
    p.write('all/dist/other.d.ts', types)
    expect(p.succeed('--check')).toBe('The types are up to date\n')
    p.write('all/dist/types/other.d.ts', types)
    expect(p.fail('--check')).toContain('any more:\n\n  all/dist/types/other.d.ts\n\n')
  })

  test('writes nothing if one entry fails, and tells the mistakes in all of them', () => {
    const p = project({...SCHEMAS, 'bad.json': '{"type": "strng"}'})
    p.config(`[
      {input: 'schemas', output: 'types'},
      {input: 'bad.json', output: 'bad.ts'},
      {input: () => ({type: 'nmber'}), output: 'code.ts'},
    ]`)
    const errors = p.fail()
    expect(errors).toContain('bad.json:1:10')
    expect(errors).toContain('(in the schema for "code.ts")')
    expect(p.read('types/address.d.ts')).toBeUndefined()
  })

  // Node by itself warns about the first, and fails for the second, which is what `npm init` writes
  test.each(['{}', '{"type": "commonjs"}', '{"type": "module"}'])('imports from the project, in a package %s', json => {
    const p = project({
      ...SCHEMAS,
      'package.json': json,
      'src/index.ts': "export {a} from './a.js'\nexport {b} from './b'",
      'src/a.ts': "export const a: object = {type: 'string'}",
      'src/b/index.ts': "export const b = {type: 'number'}",
    })
    p.write(
      'json2ts.config.ts',
      `import {a, b} from './src'
       import address from './schemas/address.json'
       import type {Config} from 'json-schema-to-typescript'
       export default [
         {input: () => a, output: 'a.ts'},
         {input: async () => (await import('./src/b')).b === b && b, output: 'b.ts'},
         {input: () => address, output: 'c.ts'},
       ] satisfies Config[]`,
    )
    p.succeed()
    expect(p.read('a.ts')).toContain('A = string')
    expect(p.read('b.ts')).toContain('B = number')
    expect(p.read('c.ts')).toContain('interface Address')
  })

  test.each(['mts', 'js', 'mjs'])('can be a .%s file', extension => {
    const p = project({...SCHEMAS, 'package.json': '{"type": "module"}'})
    p.config("{input: 'schemas', output: 'types'}", `json2ts.config.${extension}`)
    p.succeed()
    expect(p.read('types/address.d.ts')).toContain('Address')
  })

  test('is only used from its own directory, and without an input', () => {
    const p = project({...SCHEMAS, 'sub/a.json': ADDRESS, 'json2ts.config.ts': "throw new Error('This ran')"})
    const input = '{"title": "Piped"}'
    expect(p.run([], {cwd: 'sub', input}).stdout).toContain('Piped') // (it reads standard input)
    expect(p.run(['schemas/address.json']).stdout).toContain('Address')
    expect(p.run(['--readonly'], {input}).stdout).toContain('Piped')
    expect(p.run(['--help']).stdout).toContain('json2ts init')
    expect(p.fail()).toContain('This ran')
  })

  test('--no-format, from version 17 or older, does nothing', () => {
    const p = project(SCHEMAS)
    p.config("{input: 'schemas', output: 'types', format: false}")
    expect(p.succeed('--no-format')).toContain('Updated 2 files')
    p.succeed('--format', 'false', '--check')
  })

  test('leaves standard input to whoever uses it', async () => {
    const p = project({...SCHEMAS, 'a.json': '{"title": "FromInput"}'})
    p.config("{input: 'schemas', output: 'types'}")
    const input = '{"title": "FromInput"}'
    expect(p.run(['-'], {input}).stdout).toContain('FromInput')
    const file = openSync(join(p.top, 'a.json'), 'r')
    const {stdout} = spawnSync('node', [CLI], {cwd: p.top, stdio: [file, 'pipe', 'pipe'], encoding: 'utf-8'})
    closeSync(file)
    expect(stdout).toContain('FromInput')
  })

  test('leaves what is on standard input to others, and says so where it may be a schema', () => {
    const p = project({...SCHEMAS, 'a.json': '{"title": "FromInput"}'})
    p.config("{input: 'schemas', output: 'types'}")
    const sh = (command: string) =>
      spawnSync('sh', ['-c', command.replace(/json2ts/g, `node '${CLI}'`)], {cwd: p.top, encoding: 'utf-8'})
    if (process.platform !== 'win32') {
      expect(sh('printf "a\\nb\\n" | while read x; do echo $x; json2ts --check >&2 || json2ts >&2; done').stdout).toBe(
        'a\nb\n',
      )
      const {status, stderr} = sh('cat a.json | json2ts > out.ts')
      expect(status).toBe(1)
      expect(stderr).toContain('run json2ts - (with a dash)')
      expect(p.read('out.ts')).toBe('')
    }
    p.succeed()
    expect(p.run(['--check'], {input: 'a.json\n'})).toMatchObject({status: 0, stderr: ''})
  })

  test('fails if a promise never resolves, and ends if something is left open', () => {
    const p = project()
    p.config("{input: () => new Promise<object>(() => {}), output: 'a.ts'}")
    expect(p.fail()).toContain('json2ts.config.ts didn\'t finish: the function for "a.ts" waits for a promise')
    p.write('json2ts.config.ts', 'await new Promise(() => {})')
    expect(p.fail('--check')).toContain("json2ts.config.ts didn't finish")
    p.write('json2ts.config.ts', "setInterval(() => {}, 1000)\nexport default {input: () => true, output: 'a.ts'}")
    p.succeed()
  })

  test('compiles several schemas by name into one output, and again when the config changes', async () => {
    const p = project({'schemas.ts': "export const Id = {type: 'string'}"})
    const config = (rest: string) =>
      p.write(
        'json2ts.config.ts',
        `import * as all from './schemas'\nexport default [
          {schemas: {...all}, output: 'a.ts', bannerComment: '', validators: true},
          {schemas: async () => ({...all, ${rest}}), output: 'b.d.ts', bannerComment: ''},
        ]`,
      )
    config("Order: {type: 'object', properties: {id: {$ref: 'Id'}}, additionalProperties: false}")
    p.succeed()
    expect(p.read('a.ts')).toContain('export const Id: Validator<Id>')
    expect(p.read('b.d.ts')).toBe('export type Id = string;\n\nexport interface Order {\n  id?: Id;\n}\n')
    p.succeed('--check')
    await p.watch()
    config("Count: {type: 'integer'}")
    await p.until(() => p.read('b.d.ts') === 'export type Id = string;\nexport type Count = number;\n')
  })

  test('gives each definition in `schemas` a type, and says which one has none', () => {
    const definitions = "{Color: {enum: ['red']}, Bad: {type: 'strng'}}"
    const p = project({
      'json2ts.config.ts': `export default {schemas: {Name: {type: 'string', definitions: ${definitions}}}, output: 'a.ts'}`,
    })
    const {status, stderr} = p.run([])
    expect(status).toBe(0)
    expect(p.read('a.ts')).toContain('export type Color = "red"')
    expect(stderr).toContain('"Name" has definitions that get no type: "Bad"')
  })

  test('works if the package is not installed in the project', () => {
    const p = project(SCHEMAS)
    rmSync(join(p.top, 'node_modules'), {recursive: true})
    // (`npx json2ts` would run a package of somebody else)
    expect(p.succeed('init')).toContain('run npx json-schema-to-typescript\n')
    expect(p.read('json2ts.config.ts')).not.toContain('npx json2ts')
    p.succeed()
    expect(p.read('types/address.d.ts')).toContain('Address')
  })

  test.each([
    ["{inptu: 'a', output: 'b'}", 'there is no option "inptu". Did you mean "input"?'],
    ["[{input: 'a', output: 'b'}, {input: 'a', output: 'c', maxItems: '3'}]", '(in the entry for "c")'],
    ["{input: 'schemas'}", '"output" has to be the path of a file or directory'],
    ["{output: 'types'}", '"input" has to be the path of a schema'],
    ['[]', 'has nothing to compile'],
    ['undefined', 'has no default export'],
    ["{schemas: [], output: 'a.ts'}", '"schemas" has to be an object with a schema for each name'],
    ["{schemas: () => [], output: 'a.ts'}", 'this is a list. (in the schemas for "a.ts")'],
    [
      "{schemas: {A: {type: 'strng'}, B: {type: 'nmber'}}, output: 'a.ts'}",
      '"nmber" (at key "B" in file "B") (in the schemas for "a.ts")',
    ],
    ["{schemas: {}, input: 'schemas', output: 'a.ts'}", '"input" can\'t be combined with "schemas"'],
    ["{input: {A: {}}, output: 'a.ts'}", 'For several by name, use "schemas"'],
    ["['schemas']", 'expected an object with an input and an output'],
    ["{input: 'schemas', output: 'a.ts', imports: true}", 'config.ts: "imports" needs an output directory ("output")'],
    ["{input: 'schemas', output: 'types', name: 'A'}", '"name" is for a function'],
    ["{input: () => true, output: 'a.ts', imports: true}", '"imports" is for a directory or a glob'],
    ["{input: () => undefined, output: 'a.ts'}", 'this is nothing. (in the schema for "a.ts")'],
    [
      "[{input: 'schemas/person.json', output: 'a.ts'}, {input: () => true, output: './a.ts'}]",
      'two entries write different types to "./a.ts"',
    ],
    ["[{input: 'schemas/person.json', output: 'schemas/address.json'}]", 'is a schema, and would be replaced'],
  ])('says what is wrong with %s', (config, message) => {
    const p = project(SCHEMAS)
    p.config(config)
    const error = p.fail()
    expect(error).toContain(message)
    expect(error).not.toContain('\n    at ') // no stack
  })

  test('says where the code of the config is wrong', () => {
    const p = project({'json2ts.config.ts': 'export default {'})
    expect(p.fail()).toMatch(/^error: .*\/json2ts\.config\.ts:1\nexport default \{\n/)
    p.write('json2ts.config.ts', "import './nope'")
    expect(p.fail()).toMatch(/Cannot find module '.*nope' imported from .*json2ts\.config\.ts\n$/)
    p.write('json2ts.config.ts', "export default {output: 'a.ts', input() { throw new Error('Mine') }}")
    expect(p.fail()).toMatch(/Mine\n    at .*json2ts\.config\.ts:1:/)
    p.write('json2ts.config.js', '')
    expect(p.fail()).toContain('There are two config files, json2ts.config.ts and json2ts.config.js.')
  })
})

suite('json2ts --watch with a config file', () => {
  test('follows the schemas, the config, and what that imports', async () => {
    const p = project({...SCHEMAS, 'order.ts': "export const order = {type: 'string'}"})
    const code = (entries: string) =>
      p.write('json2ts.config.ts', `import {order} from './order'\nexport default [${entries}]`)
    const ORDER = "{input: () => order, output: 'order.d.ts'}"
    code(`{input: 'schemas', output: 'types'}, ${ORDER}`)
    await p.watch()
    expect(p.output).toContain('Compiled 3 schemas')

    p.write('schemas/address.json', ADDRESS.replace('city', 'town'))
    await p.until(() => !!p.read('types/person.d.ts')?.includes('town'))
    p.write('types/person.d.ts', 'older types')
    p.write('order.ts', "export const order = {type: 'number'}")
    await p.until(() => !!p.read('order.d.ts')?.includes('number'))
    await p.until(() => !!p.read('types/person.d.ts')?.includes('town'))
    code(`{input: 'schemas', output: 'types', additionalProperties: false}, ${ORDER}`)
    await p.until(() => !p.read('types/person.d.ts')?.includes('[k: string]'))

    // A mistake removes nothing
    code('{')
    await p.until(() => p.output.includes('ERR_INVALID_TYPESCRIPT_SYNTAX'))
    expect(p.read('order.d.ts')).toContain('number')
    code("{input: 'schemas', output: 'types'}")
    await p.until(() => p.read('order.d.ts') === undefined)

    // Files and folders that are not there yet
    p.write('json2ts.config.ts', "import {a} from './later'\nexport default {input: () => a, output: 'later.d.ts'}")
    await p.until(() => p.output.includes('Cannot find module'))
    p.write('later.ts', "export const a = {type: 'boolean'}")
    await p.until(() => !!p.read('later.d.ts')?.includes('boolean'))
    p.write('json2ts.config.ts', "export default {input: 'new', output: 'types'}")
    await p.until(() => p.output.includes('There is no "new" to watch'))
    p.write('new/a.json', ADDRESS)
    await p.until(() => !!p.read('types/a.d.ts')?.includes('Address'))
  }, 60_000)
})

suite('json2ts --watch with a config file, in a corner case:', () => {
  test('a new entry has no schemas', async () => {
    const p = project(SCHEMAS)
    p.config("{input: 'schemas/*.json', output: 'types'}")
    await p.watch()
    p.config("{input: 'schemas/*.jsn', output: 'types'}")
    await p.until(() => p.output.includes('there are no files that match that pattern'))
    expect(p.read('types/address.d.ts')).toContain('Address')
    p.write('schemas/a.jsn', ADDRESS)
    await p.until(() => !!p.read('types/a.d.ts'))
  }, 60_000)

  test('a CommonJS config, which requires other files', async () => {
    const p = project({
      'schema.js': "module.exports = {...require('./base.json'), title: 'A'}",
      'base.json': '{"type": "string"}',
      'json2ts.config.js': "const s = require('./schema.js'); module.exports = {input: () => s, output: 'a.d.ts'}",
    })
    await p.watch()
    p.write('base.json', '{"type": "number"}')
    await p.until(() => !!p.read('a.d.ts')?.includes('A = number'))
    p.write('schema.js', "module.exports = {type: 'number', title: 'B'}")
    await p.until(() => !!p.read('a.d.ts')?.includes('B = number'))
  }, 60_000)

  test('something in the way of the types, from the start', async () => {
    const p = project({
      'a.json': '{"title": "A", "type": "string"}',
      'json2ts.config.ts': "export default {input: 'a.json', output: 'a.d.ts'}",
    })
    mkdirSync(join(p.top, 'a.d.ts'))
    await p.watch()
    expect(p.output).toContain('which is a directory')
    expect(p.output).toContain('No types changed')
    rmSync(join(p.top, 'a.d.ts'), {recursive: true})
    await p.until(() => p.output.includes('Updated a.d.ts'))
  }, 60_000)

  test('Bun, which has no hooks', async () => {
    const p = project({
      'schema.ts': "export {schema} from './other'",
      'other.ts': "export const schema = {type: 'string'}",
      'json2ts.config.ts': "import {schema} from './schema'\nexport default {input: () => schema, output: 'a.d.ts'}",
    })
    await p.watch(process.execPath)
    p.write('other.ts', "export const schema = {type: 'number'}")
    await p.until(() => !!p.read('a.d.ts')?.includes('A = number'))
  }, 60_000)

  test('a function that failed is tried again when the config is saved', async () => {
    const p = project()
    const config = `import {existsSync} from 'node:fs'
      export default {
        input() {
          if (!existsSync('online')) throw new Error('Offline')
          return {type: 'string'}
        },
        output: 'a.d.ts',
      }`
    p.write('json2ts.config.ts', config)
    await p.watch()
    expect(p.output).toContain('Offline')
    p.write('online', '')
    p.write('json2ts.config.ts', config)
    await p.until(() => !!p.read('a.d.ts'))
  }, 60_000)

  test('a file changes while a slow config loads', async () => {
    const p = project({
      'v.ts': "export const v = 'v1'",
      'json2ts.config.ts': `import {v} from './v'
        await new Promise(_ => setTimeout(_, 300))
        export default {input: () => ({const: v}), output: 'a.d.ts'}`,
    })
    await p.watch()
    for (const v of ['v2', 'v3', 'v4']) {
      p.write('v.ts', `export const v = '${v}'`)
      await Bun.sleep(150)
    }
    await p.until(() => !!p.read('a.d.ts')?.includes('v4'))
  }, 60_000)

  test('the schemas of one entry are deleted', async () => {
    const p = project({...SCHEMAS, 'other/a.json': '{"title": "A", "type": "string"}', 'b.json': '{"title": "B"}'})
    p.config(`[
      {input: 'schemas', output: 'types'},
      {input: 'other', output: 'others', imports: true},
      {input: 'b.json', output: 'b.d.ts'},
    ]`)
    await p.watch()
    rmSync(join(p.top, 'other'), {recursive: true})
    rmSync(join(p.top, 'b.json'))
    await p.until(() => p.output.includes('There is no "other" any more') && p.output.includes('no "b.json" any more'))
    await p.until(() => p.read('others/a.d.ts') === undefined)
    p.write('schemas/address.json', ADDRESS.replace('city', 'town'))
    await p.until(() => !!p.read('types/address.d.ts')?.includes('town'))
    p.write('other/a.json', '{"title": "A", "type": "number"}')
    p.write('b.json', '{"title": "B", "type": "number"}')
    await p.until(() => !!p.read('others/a.d.ts')?.includes('number') && !!p.read('b.d.ts')?.includes('number'))
  }, 60_000)

  test('two entries go on to have one output', async () => {
    const p = project(SCHEMAS)
    p.config("{input: 'schemas/address.json', output: 'a.ts'}")
    await p.watch()
    p.config(`[
      {input: 'schemas/address.json', output: 'a.ts'},
      {input: 'schemas/address.json', output: 'a.ts', additionalProperties: false},
    ]`)
    const errors = () => p.output.split('two entries write different types').length - 1
    await p.until(() => errors() === 1)
    p.write('schemas/address.json', ADDRESS.replace('city', 'town'))
    await p.until(() => errors() === 2)
  }, 60_000)
})

suite('json2ts init', () => {
  test('leaves types alone that are there already', () => {
    const p = project({...SCHEMAS, 'types/address.d.ts': 'export type Mine = 1'})
    p.succeed('init')
    p.succeed()
    expect(p.read('types/address.d.ts')).toBe('export type Mine = 1')
    expect(p.read('types/generated/address.d.ts')).toContain('Address')
  })

  test('writes a config that works', () => {
    const p = project({'src/schemas/address.json': ADDRESS})
    expect(p.succeed('init')).toBe('Wrote json2ts.config.ts. To generate your types, run npx json2ts\n')
    p.succeed()
    expect(p.read('src/types/address.d.ts')).toContain('Address')
    expect(p.read('src/types/address.d.ts')).not.toContain('[k: string]')
    expect(p.fail('init')).toContain('There is a json2ts.config.ts already')
  })

  test('says what to do if it finds no schemas', () => {
    expect(project().succeed('init')).toContain('Set its input to where your schemas are')
  })

  test('is still the path of a schema if there is one', () => {
    const p = project({init: ADDRESS})
    expect(p.succeed('init')).toContain('export interface Address')
    expect(p.read('json2ts.config.ts')).toBeUndefined()
  })
})

suite('defineConfig()', () => {
  test('checks the types of a config', () => {
    const file = resolve('config-types.ts')
    const code = (config: string) =>
      `import {defineConfig} from './dist/src/index.js'\nexport default defineConfig(${config})`
    const errorsOf = (config: string) => {
      const options = {module: ts.ModuleKind.Preserve, noEmit: true, skipLibCheck: true, strict: true, types: ['node']}
      const host = ts.createCompilerHost(options)
      const {fileExists, readFile, getSourceFile} = host
      host.fileExists = _ => resolve(_) === file || fileExists(_)
      host.readFile = _ => (resolve(_) === file ? code(config) : readFile(_))
      host.getSourceFile = (path, version) =>
        resolve(path) === file ? ts.createSourceFile(path, code(config), version) : getSourceFile(path, version)
      const program = ts.createProgram([file], options, host)
      return ts.getPreEmitDiagnostics(program).length
    }
    const accepted = `[
      {input: 'a', output: 'b', imports: true, customName: schema => schema.title},
      {input: () => ({type: 'object', properties: {a: {type: ['string', 'null']}}}), output: 'c.ts', name: 'C'},
      {input: async () => JSON.parse('{}'), output: 'd.ts'},
    ]`
    expect(errorsOf(accepted)).toBe(0)
    expect(errorsOf("{input: 'a', output: 'b', redonly: true}")).toBeGreaterThan(0)
    expect(errorsOf("{input: 'a', output: 'b', name: 'A'}")).toBeGreaterThan(0)
    expect(errorsOf("{input: 'a'}")).toBeGreaterThan(0)
  }, 60_000)
})
