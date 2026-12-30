import {afterAll, describe, expect, test} from 'bun:test'
import {spawnSync} from 'child_process'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join, resolve} from 'path'
import {hasOnly} from './e2eCases'

const CLI = resolve('dist/src/cli.js')
const directory = mkdtempSync(join(tmpdir(), 'json2ts-success-'))
afterAll(() => rmSync(directory, {recursive: true, force: true}))

const refs = (...names: string[]) => Object.fromEntries(names.map(_ => [_, {$ref: `#/$defs/${_}`}]))
const SCHEMAS = {
  'name.json': {title: 'Name', type: 'string'},
  // Type aliases, such as `Id`, are printed before interfaces, such as `Person`
  'person.json': {
    title: 'Person',
    type: 'object',
    properties: refs('Id', 'Kind', 'Address', 'City'),
    $defs: {
      Id: {type: 'number', description: 'Of a Person, not an Address'},
      Kind: {type: 'string'},
      Address: {type: 'object', properties: refs('City')},
      City: {type: 'object', properties: {name: {type: 'string'}}},
    },
  },
}

/** What it says. Nothing goes to standard error, as some build tools and scripts fail then */
function run(...args: string[]): string {
  const {status, stdout, stderr} = spawnSync('node', [CLI, ...args], {
    cwd: directory,
    encoding: 'utf-8',
  })
  expect({status, stderr}).toEqual({status: 0, stderr: ''})
  return stdout.replace(/\d+ ms/, 'N ms').replace(/\\/g, '/')
}

describe.skipIf(hasOnly())('json2ts says what it did', () => {
  for (const [file, schema] of Object.entries(SCHEMAS)) {
    writeFileSync(join(directory, file), JSON.stringify(schema))
  }

  test('the file and the types in it, starting with those that no other type uses', () => {
    expect(run('name.json', 'name.d.ts')).toBe('Wrote name.d.ts with Name (N ms)\n')
    expect(run('person.json', 'person.d.ts')).toBe('Wrote person.d.ts with Person, Address, City and 2 more (N ms)\n')
    for (const flag of ['--exportSchema', '--validators']) {
      expect(run('person.json', 'person.ts', flag)).toStartWith('Wrote person.ts with Person, Address, City and')
    }
    expect(run('-i', '*.json', '-o', 'all.ts')).toBe('Wrote all.ts with Name, Person, Address and 3 more (N ms)\n')
  })

  test('the main type first, also if it refers to itself, or if others refer to it', () => {
    const properties = {...refs('A', 'B', 'C', 'Node'), friends: {type: 'array', items: {$ref: '#'}}}
    const Node = {type: 'object', properties: {tree: {$ref: '#'}}}
    const aliases = {A: {type: 'string'}, B: {type: 'number'}, C: {type: 'boolean'}}
    const schema = {title: 'Tree', type: 'object', properties, $defs: {...aliases, Node}}
    writeFileSync(join(directory, 'tree.schema'), JSON.stringify(schema))
    expect(run('tree.schema', 'tree.d.ts')).toStartWith('Wrote tree.d.ts with Tree, Node, ')
  })

  test('the main type first, also if a string looks like a comment', () => {
    const accept = {enum: ['image/*', 'video/*']}
    const Owner = {type: 'object', description: 'Of an Upload'}
    const $defs = {Id: {type: 'string'}, Size: {type: 'number'}, Unit: {type: 'boolean'}, Owner}
    const properties = {accept, ...refs('Id', 'Size', 'Unit', 'Owner')}
    writeFileSync(
      join(directory, 'upload.schema'),
      JSON.stringify({title: 'Upload', type: 'object', properties, $defs}),
    )
    expect(run('upload.schema', 'upload.d.ts')).toStartWith('Wrote upload.d.ts with Upload, Owner, ')
  })

  test('a tidy path', () => {
    expect(run('-i', 'n*.json', '-o', 'tidy/')).toBe('Wrote tidy/name.d.ts with Name (N ms)\n')
  })

  test('the number of files, if there are several', () => {
    expect(run('-i', '*.json', '-o', 'types')).toBe('Wrote 2 files (N ms)\n')
  })

  test('that the types are up to date, with --check', () => {
    run('name.json', 'checked.d.ts')
    expect(run('name.json', 'checked.d.ts', '--check')).toBe('The types are up to date\n')
  })

  test.each(['', '/dev/stdout'])('nothing, if the types go to standard output (%p)', output => {
    if (process.platform === 'win32') {
      return
    }
    // (through `cat`, as Bun gives a process a socket, which has no path to open)
    const command = `node "$0" name.json ${output} --no-bannerComment 2>&1 | cat`
    const {stdout} = spawnSync('sh', ['-c', command, CLI], {cwd: directory, encoding: 'utf-8'})
    expect(stdout).toBe('export type Name = string;\n')
  })

  test.skipIf(process.platform === 'win32')('not in a file of types', () => {
    const command = '{ node "$0" name.json own.d.ts; echo "type A = 1"; } > all.d.ts; cat all.d.ts'
    const {stdout, stderr} = spawnSync('sh', ['-c', command, CLI], {cwd: directory, encoding: 'utf-8'})
    expect(stdout).toBe('type A = 1\n')
    expect(stderr).toStartWith('Wrote own.d.ts')
  })

  test('a warning goes to standard error, and what it did does not', () => {
    mkdirSync(join(directory, 'warned'))
    writeFileSync(join(directory, 'warned/name.ts'), 'vendor: "json-schema-to-typescript"')
    const {stdout, stderr} = spawnSync('node', [CLI, '-i', 'n*.json', '-o', 'warned'], {
      cwd: directory,
      encoding: 'utf-8',
    })
    expect(stdout).toMatch(/^Wrote warned[\\/]name\.d\.ts with Name/)
    expect(stderr).toStartWith('warning: ')
    expect(stderr).not.toContain('Wrote')
  })

  test.skipIf(process.platform === 'win32')('nothing, if the types go to standard error', () => {
    const command = 'node "$0" name.json /dev/stderr --no-bannerComment 2>types.log; cat types.log'
    const {stdout} = spawnSync('sh', ['-c', command, CLI], {cwd: directory, encoding: 'utf-8'})
    expect(stdout).toBe('export type Name = string;\n')
  })
})
