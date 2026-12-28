import {afterEach, describe, expect, test} from 'bun:test'
import {ChildProcess, spawn, spawnSync} from 'child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {dirname, join, resolve} from 'path'
import {hasOnly} from './e2eCases'
import {isEditorFile} from '../src/watch'

const CLI = resolve('dist/src/cli.js')
const suite = hasOnly() ? describe.skip : describe
const schema = (type: string, title = 'Foo') => JSON.stringify({title, type})

/** `json2ts --watch` in a folder of its own */
class Project {
  readonly top = mkdtempSync(join(tmpdir(), 'json2ts-watch-'))
  output = ''
  private child: ChildProcess | undefined

  constructor(files: Record<string, string>) {
    Object.entries(files).forEach(([path, text]) => this.write(path, text))
  }
  path(path: string): string {
    return join(this.top, path)
  }
  write(path: string, text: string): void {
    mkdirSync(dirname(this.path(path)), {recursive: true})
    writeFileSync(this.path(path), text)
  }
  read(path: string): string {
    return existsSync(this.path(path)) ? readFileSync(this.path(path), 'utf-8') : ''
  }
  async start(...args: string[]): Promise<void> {
    this.child = spawn('node', [CLI, ...args, '--watch'], {cwd: this.top})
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
  /** Until there are types with `text` in them */
  async types(path: string, text: string): Promise<void> {
    await this.until(() => this.read(path).includes(text))
  }
  /** Runs `change`, and waits for `text` to be printed after it */
  async prints(text: string, change: () => void): Promise<void> {
    const {length} = this.output
    change()
    await this.until(() => this.output.slice(length).includes(text))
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

suite('--watch', () => {
  const projects: Project[] = []
  const project = (files: Record<string, string>) => {
    projects.push(new Project(files))
    return projects[projects.length - 1]
  }
  afterEach(async () => {
    await Promise.all(projects.splice(0).map(_ => _.stop()))
  })

  test('follows schemas that are changed, added, moved and deleted', async () => {
    const p = project({'schemas/a.json': schema('string'), 'schemas/b.json': schema('string')})
    await p.start('-i', 'schemas', '-o', 'types')
    expect(p.output).toContain('Compiled 2 schemas')
    expect(p.read('types/a.d.ts')).toContain('Foo = string')

    await p.prints('Updated types/a.d.ts (', () => p.write('schemas/a.json', schema('number')))
    expect(p.read('types/a.d.ts')).toContain('Foo = number')

    p.write('schemas/v1/deep/c.json', schema('number'))
    await p.types('types/v1/deep/c.d.ts', 'number')

    // What was in the folder has moved with it, and is still watched
    renameSync(p.path('schemas/v1'), p.path('schemas/v2'))
    await p.types('types/v2/deep/c.d.ts', 'number')
    await p.until(() => !existsSync(p.path('types/v1/deep/c.d.ts')))
    p.write('schemas/v2/deep/c.json', schema('boolean'))
    await p.types('types/v2/deep/c.d.ts', 'boolean')

    // Types that somebody has changed since aren't deleted
    p.write('types/b.d.ts', 'mine')
    await p.prints('No types changed', () => rmSync(p.path('schemas/b.json')))
    expect(p.read('types/b.d.ts')).toBe('mine')
  })

  test('follows files that a $ref leads to, also if they are missing', async () => {
    const p = project({
      'schemas/a.json': '{"title": "A", "properties": {"b": {"$ref": "../shared/b c.json"}}}',
      'schemas/other.json': schema('string'),
      'shared/b c.json': '{"properties": {"d": {"$ref": "more/d.json"}}}',
      'shared/more/d.json': schema('string', 'D'),
    })
    await p.start('-i', 'schemas', '-o', 'types')
    await p.prints('Updated types/a.d.ts', () => p.write('shared/more/d.json', '{"title": "D", "enum": [1, 2]}'))
    expect(p.read('types/a.d.ts')).toContain('1 | 2')

    await p.prints('errors in schemas/a.json', () => rmSync(p.path('shared/more'), {recursive: true}))
    expect(p.read('types/a.d.ts')).toContain('1 | 2')
    p.write('shared/more/d.json', '{"title": "D", "enum": [3, 4]}')
    await p.types('types/a.d.ts', '3 | 4')
  })

  test('goes on after an error, with the other schemas too', async () => {
    const p = project({'schemas/a.json': '{"title": ', 'schemas/b.json': schema('string')})
    await p.start('-i', 'schemas', '-o', 'types')
    expect(p.output).toContain('error: Error parsing JSON in file "schemas/a.json"')
    expect(p.output).toContain('Compiled 1 schema, errors in schemas/a.json')

    await p.prints('Updated types/b.d.ts, errors in schemas/a.json', () => p.write('schemas/b.json', schema('number')))
    expect(p.output.match(/Error parsing/g)).toHaveLength(1)
    await p.prints('Updated types/a.d.ts (', () => p.write('schemas/a.json', schema('number')))
    await p.prints('errors in schemas/a.json', () => p.write('schemas/a.json', '{"minItems": 2, "maxItems": 1}'))
    expect(p.output).toContain('maxItems >= minItems')
    expect(p.read('types/a.d.ts')).toContain('number')
  })

  test('sees a file that an editor replaces, and not the copies that it makes', async () => {
    const p = project({'schemas/a.json': schema('string')})
    await p.start('-i', 'schemas/a.json', '-o', 'a.d.ts')
    for (const type of ['number', 'boolean']) {
      p.write('schemas/a.json~', 'a backup')
      p.write('schemas/.a.json.swp', 'a lock')
      p.write('schemas/new', schema(type))
      renameSync(p.path('schemas/new'), p.path('schemas/a.json'))
      await p.types('a.d.ts', type)
    }
    expect(p.output).not.toContain('error')

    const names = ['a.json~', '#a.json#', '.#a.json', '.a.json.swp', '4913', 'a.json.tmp', 'a.json.tmp.12']
    expect([...names, 'a.json___jb_tmp___'].filter(_ => !isEditorFile(`x/${_}`))).toEqual([])
    expect(['a.json', '.a.json', 'tmp.json', 'a.yaml', 'a.tmp.json'].filter(isEditorFile)).toEqual([])
  })

  test('can write next to the schemas, with any banner, and then rests', async () => {
    const p = project({'schemas/a.json': schema('string')})
    await p.start('-i', 'schemas', '-o', 'schemas', '--bannerComment', '/* mine */')
    await p.prints('Updated schemas/a.d.ts', () => p.write('schemas/a.json', schema('number')))
    p.write('schemas/a.json', schema('boolean'))
    await p.types('schemas/a.d.ts', 'boolean')
    await Bun.sleep(300)
    expect(p.output.trim().split('\n')).toHaveLength(3)
  })

  test('takes a glob, and follows folders that are new', async () => {
    const p = project({'packages/a/schemas/a.json': schema('string'), 'packages/a/other/x.json': 'not a schema'})
    await p.start('-i', 'packages/*/schemas/*.json', '-o', 'types')
    expect(p.output).toContain('Compiled 1 schema (')
    p.write('packages/b/schemas/b.json', schema('number'))
    await p.types('types/b/schemas/b.d.ts', 'number')
    p.write('packages/b/schemas/b.json', schema('boolean'))
    await p.types('types/b/schemas/b.d.ts', 'boolean')
  })

  test('works with --imports', async () => {
    const p = project({
      'schemas/a.json': '{"title": "A", "type": "object", "properties": {"b": {"$ref": "b.json"}}}',
      'schemas/b.json': '{"title": "B", "type": "object"}',
    })
    await p.start('-i', 'schemas', '-o', 'types', '--imports')
    await p.prints('Updated 2 files', () => p.write('schemas/b.json', '{"title": "Other", "type": "object"}'))
    expect(p.read('types/a.d.ts')).toContain('import type {Other} from "./b.js"')
    await p.prints('because of the error above', () => p.write('schemas/b.json', '{'))
    expect(p.read('types/a.d.ts')).toContain('import type {Other} from "./b.js"')
    p.write('schemas/b.json', '{"title": "Third", "type": "object"}')
    await p.types('types/a.d.ts', 'Third')
  })

  test('survives the whole folder being replaced', async () => {
    const p = project({'schemas/a.json': schema('string')})
    await p.start('-i', 'schemas', '-o', 'types')
    await p.prints('error', () => renameSync(p.path('schemas'), p.path('old')))
    p.write('schemas/a.json', schema('number'))
    await p.types('types/a.d.ts', 'number')
    p.write('schemas/a.json', schema('boolean'))
    await p.types('types/a.d.ts', 'boolean')
  })

  test.skipIf(process.platform === 'win32')('follows links to files and folders', async () => {
    const p = project({'real/a.json': schema('string'), 'far/b.json': schema('string'), 'schemas/c.json': 'true'})
    symlinkSync(p.path('real/a.json'), p.path('schemas/a.json'))
    symlinkSync(p.path('far'), p.path('schemas/linked'))
    await p.start('-i', 'schemas', '-o', 'types')
    p.write('real/a.json', schema('number'))
    await p.types('types/a.d.ts', 'number')
    p.write('far/b.json', schema('number'))
    await p.types('types/linked/b.d.ts', 'number')
  })

  test('says what it needs', () => {
    const p = project({'a.json': schema('string')})
    const fail = (...args: string[]) => {
      const {status, stderr} = spawnSync('node', [CLI, ...args, '--watch'], {
        cwd: p.top,
        encoding: 'utf-8',
        input: 'true',
      })
      expect(status).toBe(1)
      return stderr
    }
    expect(fail()).toContain('--watch needs a file, a directory or a quoted glob')
    expect(fail('-i', 'a.json')).toContain('--watch needs an output path')
    expect(fail('-i', 'none', '-o', 'types')).toContain('There is no "none" to watch')
    expect(fail('-i', 'none/*.json', '-o', 'types')).toContain('There is no "none" to watch')
    expect(fail('-i', 'a.json', '-o', 'a.json')).toContain('is a schema, and would be replaced')
  })
})
