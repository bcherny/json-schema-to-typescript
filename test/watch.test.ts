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

/** Whether Windows refused something because another process has the file open, or is removing it */
const isWindowsBusy = (error: unknown) =>
  process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM'
const isGone = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT' || isWindowsBusy(error)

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
    try {
      return readFileSync(this.path(path), 'utf-8')
    } catch (error) {
      // (`--watch` may be removing it at this moment, also right after a look at whether it exists)
      if (isGone(error)) {
        return ''
      }
      throw error
    }
  }
  /** Windows refuses this for as long as `--watch` reads one of the files, so try again for a while, as editors do */
  rename(from: string, to: string): void {
    for (const start = Date.now(); ; Bun.sleepSync(5)) {
      try {
        return renameSync(this.path(from), this.path(to))
      } catch (error) {
        if (!isWindowsBusy(error) || Date.now() - start > 2_000) {
          throw error
        }
      }
    }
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
    p.rename('schemas/v1', 'schemas/v2')
    await p.types('types/v2/deep/c.d.ts', 'number')
    await p.until(() => !existsSync(p.path('types/v1/deep/c.d.ts')))
    p.write('schemas/v2/deep/c.json', schema('boolean'))
    await p.types('types/v2/deep/c.d.ts', 'boolean')

    // Types that somebody has changed since aren't deleted
    p.write('types/b.d.ts', 'mine')
    await p.prints('No types changed', () => rmSync(p.path('schemas/b.json')))
    expect(p.read('types/b.d.ts')).toBe('mine')

    // The last one is no exception
    rmSync(p.path('schemas/v2'), {recursive: true})
    rmSync(p.path('schemas/a.json'))
    await p.until(() => !existsSync(p.path('types/a.d.ts')) && !existsSync(p.path('types/v2/deep/c.d.ts')))
    expect(p.output).not.toContain('error')
    p.write('schemas/new.json', schema('string'))
    await p.types('types/new.d.ts', 'string')
  })

  test('leaves types that somebody formats alone, until a schema changes', async () => {
    const p = project({'schemas/a.json': schema('string'), 'schemas/b.json': schema('string')})
    await p.start('-i', 'schemas', '-o', 'types')
    p.write('types/a.d.ts', 'formatted')
    await Bun.sleep(400)
    expect(p.read('types/a.d.ts')).toBe('formatted')
    // (as macOS can tell about a change twice, or late)
    p.write('schemas/a.json', schema('string'))
    await Bun.sleep(400)
    expect(p.read('types/a.d.ts')).toBe('formatted')
    // They may also be older types, so they don't stay for good
    p.write('schemas/b.json', schema('number'))
    await p.types('types/a.d.ts', 'string')
    // ... nor if a schema is added, or a run fails halfway
    p.write('types/a.d.ts', 'formatted')
    p.write('schemas/c.json', schema('number'))
    await p.types('types/a.d.ts', 'string')
    p.write('types/a.d.ts', 'formatted')
    mkdirSync(p.path('types/d.d.ts'))
    await p.prints('error', () => p.write('schemas/d.json', schema('number')))
    expect(p.read('types/a.d.ts')).toBe('formatted')
    rmSync(p.path('types/d.d.ts'), {recursive: true})
    p.write('schemas/a.json', schema('string'))
    await p.types('types/a.d.ts', 'string')
    p.write('types/a.d.ts', 'formatted')
    p.write('schemas/a.json', schema('number'))
    await p.types('types/a.d.ts', 'number')
  })

  test('brings types up to date after a change to a schema that has the same error as before', async () => {
    const broken = (title: string) => JSON.stringify({title, properties: {x: {$ref: 'http://localhost:1/x.json'}}})
    const p = project({'schemas/a.json': broken('A'), 'schemas/b.json': schema('string')})
    await p.start('-i', 'schemas', '-o', 'types')
    await Bun.sleep(400)
    p.write('types/b.d.ts', 'older types')
    p.write('schemas/a.json', broken('B'))
    await p.types('types/b.d.ts', 'string')
  })

  test('brings types up to date once a URL in a $ref works again', async () => {
    const serve = (port = 0) =>
      Bun.serve({port, hostname: '127.0.0.1', fetch: () => new Response(schema('string', 'X'))})
    let server = serve()
    const {port} = server
    try {
      const a = JSON.stringify({title: 'A', properties: {x: {$ref: `http://127.0.0.1:${port}/x.json`}}})
      const p = project({'schemas/a.json': a})
      await p.start('-i', 'schemas', '-o', 'types', '--$refOptions.resolve.http.safeUrlResolver=false')
      expect(p.read('types/a.d.ts')).toContain('string')
      await server.stop(true)
      await p.prints('errors in schemas/a.json', () => p.write('schemas/a.json', a + ' '))
      p.write('types/a.d.ts', 'older types')
      server = serve(port)
      p.write('schemas/a.json', a + ' ')
      await p.types('types/a.d.ts', 'string')
    } finally {
      await server.stop(true)
    }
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
    expect(p.output).toContain('maxItems must not be less than minItems')
    expect(p.read('types/a.d.ts')).toContain('number')
  })

  test('shows the place of each mistake, also behind a $ref', async () => {
    const p = project({
      'schemas/a.json': '{"$ref": "b.json#/definitions/Bee"}',
      'schemas/b.json': '{"definitions": {"Bee": {}}}',
    })
    await p.start('-i', 'schemas', '-o', 'types')
    await p.prints('Did you mean "Been"?', () => p.write('schemas/b.json', '{"definitions": {"Been": {}}}'))
    expect(p.output).toContain('schemas/a.json:1:10\n')
    await p.prints('b.json:1:34\n', () => p.write('schemas/b.json', '{"definitions": {"Bee": {"type": "strng"}}}'))
    await p.prints('Updated', () =>
      p.write('schemas/b.json', schema('number').replace('{', '{"definitions": {"Bee": {}}, ')),
    )
  })

  test('keeps one output for all schemas up to date', async () => {
    const p = project({'schemas/a.json': schema('string'), 'schemas/b.json': '{"title": "B", "$ref": "a.json"}'})
    await p.start('-i', 'schemas', '-o', 'types.d.ts')
    expect(p.output).toContain('Compiled 2 schemas (')
    p.write('schemas/a.json', schema('number'))
    await p.types('types.d.ts', 'number')
    p.write('schemas/c.json', '{"title": "Sea", "type": "boolean"}')
    await p.types('types.d.ts', 'type Sea = boolean')
    await p.prints('c.json:1:26\n', () => p.write('schemas/c.json', '{"title": "Sea", "type": "bolean"}'))
    expect(p.read('types.d.ts')).toContain('type Sea = boolean')
    await p.prints('Updated types.d.ts', () => rmSync(p.path('schemas/c.json')))
    expect(p.read('types.d.ts')).not.toContain('Sea')
    // One schema left, and then none
    rmSync(p.path('schemas/b.json'))
    p.write('schemas/a.json', schema('boolean'))
    await p.types('types.d.ts', 'boolean')
    rmSync(p.path('schemas/a.json'))
    await p.until(() => !existsSync(p.path('types.d.ts')))
  })

  test('sees a file that an editor replaces, and not the copies that it makes', async () => {
    const p = project({'schemas/a.json': schema('string')})
    await p.start('-i', 'schemas/a.json', '-o', 'a.d.ts')
    for (const type of ['number', 'boolean']) {
      p.write('schemas/a.json~', 'a backup')
      p.write('schemas/.a.json.swp', 'a lock')
      p.write('schemas/new', schema(type))
      p.rename('schemas/new', 'schemas/a.json')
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
    const lines = p.output.trim().split('\n')
    expect(lines.map(_ => _.replace(/^\S+ | \(.*/g, ''))).toEqual([
      'Compiled 1 schema',
      'Updated schemas/a.d.ts',
      'Updated schemas/a.d.ts',
    ])

    // The types move with their schemas, and are still ours
    p.write('schemas/v1/b.json', schema('string'))
    await p.types('schemas/v1/b.d.ts', 'string')
    p.rename('schemas/v1', 'schemas/v2')
    p.write('schemas/a.json', schema('number'))
    await p.types('schemas/a.d.ts', 'number')
    p.write('schemas/v2/b.json', schema('number'))
    await p.types('schemas/v2/b.d.ts', 'number')
    expect(p.output).not.toContain('error')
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

  test('takes a glob with slashes in its choices', async () => {
    const p = project({'p/a/a.json': schema('string'), 'p/.b/x/b.json': schema('string')})
    mkdirSync(p.path('p/c'))
    await p.start('-i', 'p/{a,{.b,c}/x}/*.json', '-o', 'types')
    p.write('p/.b/x/new.json', schema('number'))
    await p.types('types/.b/x/new.d.ts', 'number')
    p.write('p/c/x/new.json', schema('number'))
    await p.types('types/c/x/new.d.ts', 'number')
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
    await p.prints('error', () => p.rename('schemas', 'old'))
    p.write('schemas/a.json', schema('number'))
    await p.types('types/a.d.ts', 'number')
    p.write('schemas/a.json', schema('boolean'))
    await p.types('types/a.d.ts', 'boolean')
  })

  test('follows a $ref through folders that are replaced', async () => {
    const p = project({
      'schemas/a.json': '{"title": "A", "properties": {"b": {"$ref": "../shared/more/b.json"}}}',
      'shared/more/b.json': '{"enum": [1]}',
      'next/more/b.json': '{"enum": [2]}',
    })
    await p.start('-i', 'schemas', '-o', 'types')
    // (Windows doesn't let anyone move a folder with a file below it that is watched)
    if (process.platform === 'win32') {
      rmSync(p.path('shared'), {recursive: true})
    } else {
      p.rename('shared', 'old')
    }
    p.rename('next', 'shared')
    await p.types('types/a.d.ts', 'b?: 2')
    p.write('shared/more/b.json', '{"enum": [3]}')
    await p.types('types/a.d.ts', 'b?: 3')
  })

  // (making links takes a permission on Windows)
  describe.skipIf(process.platform === 'win32')('with links', () => {
    test('follows those to files and folders', async () => {
      const p = project({'real/a.json': schema('string'), 'far/b.json': schema('string'), 'schemas/c.json': 'true'})
      symlinkSync('../real/a.json', p.path('schemas/a.json'))
      symlinkSync('../far', p.path('schemas/linked'))
      await p.start('-i', 'schemas', '-o', 'types')
      p.write('real/a.json', schema('number'))
      await p.types('types/a.d.ts', 'number')
      p.write('far/b.json', schema('number'))
      await p.types('types/linked/b.d.ts', 'number')

      // What it leads to can be gone for a while, and the others go on
      await p.prints('errors in schemas/a.json', () => rmSync(p.path('real/a.json')))
      await p.prints('Updated types/c.d.ts', () => p.write('schemas/c.json', schema('number')))
      await Bun.sleep(100)
      p.write('real/a.json', schema('boolean'))
      await p.types('types/a.d.ts', 'boolean')
    })

    test('sees where a link on the way to a $ref leads now', async () => {
      const p = project({
        'schemas/a.json': '{"title": "A", "properties": {"b": {"$ref": "../current/b.json"}}}',
        'v1/b.json': '{"enum": [1]}',
        'v2/b.json': '{"enum": [2]}',
      })
      symlinkSync('v1', p.path('current'))
      await p.start('-i', 'schemas', '-o', 'types')
      symlinkSync('v2', p.path('new'))
      p.rename('new', 'current')
      await p.types('types/a.d.ts', 'b?: 2')
      p.write('v2/b.json', '{"enum": [3]}')
      await p.types('types/a.d.ts', 'b?: 3')
    })

    test('misses nothing that is saved while it starts or stops watching folders', async () => {
      const p = project({
        'schemas/a.json': '{"title": "A", "properties": {"b": {"$ref": "../current/b.json"}}}',
        'schemas/c.json': schema('string'),
        'v0/b.json': '{"enum": [0]}',
        'v1/b.json': '{"enum": [1]}',
      })
      symlinkSync('v0', p.path('current'))
      await p.start('-i', 'schemas', '-o', 'types')
      // (macOS lost some of those, depending on how many milliseconds were in between)
      for (let i = 1; i <= 24; i++) {
        symlinkSync(`v${i % 2}`, p.path('new'))
        p.rename('new', 'current')
        await Bun.sleep(i * 2)
        p.write('schemas/c.json', `{"title": "C", "enum": [${i}]}`)
        await p.types('types/c.d.ts', `C = ${i};`)
        p.write(`v${i % 2}/b.json`, `{"enum": [${i}]}`)
        await p.types('types/a.d.ts', `b?: ${i};`)
      }
      expect(p.output).not.toContain('error')
    })

    test('finds new files in linked folders with a glob', async () => {
      const p = project({
        'far/b.json': schema('string'),
        'schemas/sub/a.json': schema('string'),
        'list.json': '["a list"]',
      })
      symlinkSync('../far', p.path('schemas/linked'))
      symlinkSync('loop', p.path('schemas/loop'))
      symlinkSync('../list.json', p.path('schemas/list.json'))
      await p.start('-i', 'schemas/**', '-o', 'types')
      p.write('far/n.json', schema('number'))
      await p.types('types/linked/n.d.ts', 'number')
      p.write('schemas/sub/n.json', schema('number'))
      await p.types('types/sub/n.d.ts', 'number')
      p.write('list.json', schema('number'))
      await p.types('types/list.d.ts', 'number')
    })
  })

  test('goes on after a $ref that no file can have', async () => {
    const p = project({'schemas/a.json': schema('string')})
    await p.start('-i', 'schemas', '-o', 'types')
    for (const $ref of [`${'a'.repeat(300)}/x.json`, 'x%00y/x.json']) {
      await p.prints('errors in schemas/a.json', () => p.write('schemas/a.json', JSON.stringify({$ref})))
    }
    p.write('schemas/a.json', schema('number'))
    await p.types('types/a.d.ts', 'number')
  })

  test('tells about an error even if something never stops writing', async () => {
    const p = project({'schemas/a.json': schema('string')})
    await p.start('-i', 'schemas', '-o', 'types')
    const writer = setInterval(() => p.write('schemas/log.json', schema('string', `T${Date.now()}`)), 10)
    try {
      await p.prints('errors in schemas/a.json', () => p.write('schemas/a.json', '{'))
    } finally {
      clearInterval(writer)
    }
  })

  test('tries a URL again when the schema is saved', async () => {
    let isUp = false
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => (isUp ? new Response(schema('string', 'Far')) : new Response('', {status: 500})),
    })
    try {
      const a = JSON.stringify({title: 'A', properties: {b: {$ref: `http://127.0.0.1:${server.port}/b.json`}}})
      const p = project({'schemas/a.json': a})
      await p.start('-i', 'schemas', '-o', 'types', '--$refOptions.resolve.http.safeUrlResolver=false')
      expect(p.output).toContain('errors in schemas/a.json')
      isUp = true
      p.write('schemas/a.json', a)
      await p.types('types/a.d.ts', 'b?: Far')
    } finally {
      server.stop(true)
    }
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
    expect(fail()).toContain('--watch needs a file, a directory, a quoted glob or a URL')
    expect(fail('-i', 'a.json')).toContain('--watch needs an output path')
    expect(fail('-i', 'none', '-o', 'types')).toContain('There is no "none" to watch')
    expect(fail('-i', 'none/*.json', '-o', 'types')).toContain('There is no "none" to watch')
    expect(fail('-i', 'a.json', '-o', 'a.json')).toContain('is a schema, and would be replaced')
  })
})
