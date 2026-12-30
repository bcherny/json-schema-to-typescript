import {afterEach, describe, expect, test} from 'bun:test'
import {spawn} from 'child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join, resolve} from 'path'
import type {Plugin} from 'vite'
import {vitePlugin} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

const SCHEMA = '{"title": "Name", "type": "string"}'
const CONFIG = "export default {input: 'schemas', output: 'types'}"

// Vite takes it, though it doesn't import Vite's types
vitePlugin() satisfies Plugin

suite('the Vite plugin', () => {
  let top = ''
  afterEach(() => rmSync(top, {recursive: true, force: true, maxRetries: 5}))

  function project(files: Record<string, string>): void {
    top = mkdtempSync(join(tmpdir(), 'json2ts-vite-'))
    for (const directory of ['schemas', 'src', 'node_modules']) {
      mkdirSync(join(top, directory))
    }
    symlinkSync(resolve('.'), join(top, 'node_modules/json-schema-to-typescript'), 'junction')
    symlinkSync(resolve('node_modules/vite'), join(top, 'node_modules/vite'), 'junction')
    const all = {
      'package.json': '{"type": "module"}',
      'json2ts.config.ts': CONFIG,
      'index.html': '<script type="module" src="/main.ts"></script>',
      'main.ts': 'console.log(1)',
      'vite.config.ts': `import {defineConfig} from 'vite'
        import {vitePlugin as json2ts} from 'json-schema-to-typescript'
        export default defineConfig({plugins: [json2ts()]})`,
      'schemas/name.json': SCHEMA,
      ...files,
    }
    Object.entries(all).forEach(([path, text]) => writeFileSync(join(top, path), text))
  }
  const read = (path: string) => (existsSync(join(top, path)) ? readFileSync(join(top, path), 'utf-8') : '')

  async function run(...args: string[]): Promise<{code: number | null; output: string}> {
    const child = spawn('node', args, {cwd: top})
    let output = ''
    child.stdout.on('data', data => (output += data))
    child.stderr.on('data', data => (output += data))
    const code = await new Promise<number | null>(_ => child.once('close', _))
    return {code, output}
  }
  const VITE = 'node_modules/vite/bin/vite.js'

  test('generates the types before a build, and fails it for a mistake', async () => {
    project({})
    const {code, output} = await run(VITE, 'build')
    expect({code, output}).toEqual({code: 0, output: expect.stringContaining('Updated types/name.d.ts')})
    expect(read('types/name.d.ts')).toContain('Name = string')

    writeFileSync(join(top, 'schemas/name.json'), SCHEMA.replace('string', 'strng'))
    const failed = await run(VITE, 'build')
    expect(failed.code).toBe(1)
    expect(failed.output.replace(/\\/g, '/')).toContain('schemas/name.json:1:27')
    expect(failed.output).not.toContain('vite.js:')
  }, 60_000)

  test('keeps types in the directory that Vite empties, and makes them again for each build', async () => {
    project({
      'json2ts.config.ts': "export default {input: 'schemas', output: 'dist/types'}",
      'build.js': `
        import {existsSync, readFileSync, writeFileSync} from 'node:fs'
        import {build} from 'vite'
        import {vitePlugin} from 'json-schema-to-typescript'
        const plugins = [vitePlugin()]
        const run = async type => {
          writeFileSync('schemas/name.json', JSON.stringify({title: 'Name', type}))
          await build({configFile: false, plugins}).catch(_ => console.log('Failed'))
          console.log(existsSync('dist/types/name.d.ts') && readFileSync('dist/types/name.d.ts', 'utf-8').trim().split('\\n').at(-1))
        }
        await run('string')
        await run('strng')
        await run('number')`,
    })
    const {code, output} = await run('build.js')
    expect(code).toBe(0)
    expect(output.match(/^(export type.*|Failed)$/gm)).toEqual([
      'export type Name = string;',
      'Failed',
      'export type Name = string;',
      'export type Name = number;',
    ])
  }, 60_000)

  test('finds the config beside the root, and says so if there is none', async () => {
    project({'src/index.html': ''})
    expect((await run(VITE, 'build', 'src', '--config', 'vite.config.ts')).code).toBe(0)
    expect(read('types/name.d.ts')).toContain('Name = string')
    rmSync(join(top, 'json2ts.config.ts'))
    const {code, output} = await run(VITE, 'build')
    expect({code, output}).toEqual({code: 1, output: expect.stringContaining('There is no json2ts.config.ts in')})
  }, 60_000)

  test('keeps the types up to date in development, with mistakes on the page', async () => {
    project({
      'json2ts.config.ts': 'export default {', // broken from the start
      'dev.js': `
        import {readFileSync, writeFileSync} from 'node:fs'
        import {vitePlugin} from 'json-schema-to-typescript'
        import {createServer} from 'vite'
        const until = async isDone => {
          for (const start = Date.now(); !isDone(); await new Promise(_ => setTimeout(_, 5))) {
            if (Date.now() - start > 15_000) throw new Error("It didn't happen: " + isDone)
          }
        }
        const types = () => { try { return readFileSync('types/name.d.ts', 'utf-8') } catch { return '' } }
        // (the plugin object stays the same in a restart)
        const server = await createServer({configFile: false, plugins: [vitePlugin()], server: {port: 0}})
        await server.listen()
        await server.restart()
        const {port} = server.httpServer.address()
        const page = new WebSocket('ws://localhost:' + port + '/?token=' + server.config.webSocketToken, 'vite-hmr')
        const messages = []
        page.onmessage = ({data}) => messages.push(JSON.parse(data))
        const last = () => messages.at(-1) ?? {}

        await until(() => last().err?.message.includes('json2ts.config.ts:1'))
        await new Promise(_ => setTimeout(_, 500)) // (on macOS, json2ts looks again)
        if (last().type !== 'error') throw new Error('The first one went away')
        writeFileSync('json2ts.config.ts', ${JSON.stringify(CONFIG)})
        await until(() => types().includes('Name = string') && last().type === 'update')
        writeFileSync('schemas/name.json', '{"type": "strng"}')
        await until(() => last().err?.message.startsWith('"strng" is not a type'))
        writeFileSync('schemas/name.json', '{"title": "Name", "type": "number"}')
        await until(() => types().includes('Name = number') && last().type === 'update')

        // One of two mistakes is fixed
        writeFileSync('schemas/a.json', '{"type": "strng"}')
        writeFileSync('schemas/b.json', '{"type": "nmber"}')
        await until(() => last().err?.message.includes('strng') && last().err.message.includes('nmber'))
        writeFileSync('schemas/a.json', '{"type": "string"}')
        await until(() => last().err?.message.startsWith('"nmber"'))
        writeFileSync('schemas/name.json', '{"title": "Name", "type": "boolean"}')
        await until(() => types().includes('Name = boolean'))
        await new Promise(_ => setTimeout(_, 200))
        if (last().type !== 'error') throw new Error('It went away')

        writeFileSync('schemas/b.json', '{"type": "number"}')
        await until(() => last().type === 'update')
        page.close()
        await server.close()
        console.log('All of it happened')`, // (and nothing keeps the process alive)
    })
    const {code, output} = await run('dev.js')
    expect({code, output}).toEqual({code: 0, output: expect.stringContaining('All of it happened')})
  }, 60_000)

  test('ends with Vite, however that ends', async () => {
    project({
      // (what it prints doesn't count as done)
      'json2ts.config.ts': `console.log('Hello'); await new Promise(_ => setTimeout(_, 200)); ${CONFIG}`,
      'dev.js': `
        import {createServer} from 'vite'
        await createServer()
        process.kill(process.pid, 'SIGKILL')`,
    })
    // The other process has the same output, so this waits for it too
    const child = spawn('node', ['dev.js'], {cwd: top})
    await new Promise(_ => child.once('close', _))
    writeFileSync(join(top, 'schemas/other.json'), SCHEMA)
    await Bun.sleep(300)
    expect(read('types/name.d.ts')).toContain('Name = string')
    expect(read('types/other.d.ts')).toBe('')

    // Also when it is in the middle of a build
    writeFileSync(
      join(top, 'json2ts.config.ts'),
      "export default {input: () => new Promise(_ => setTimeout(_, 1000, {type: 'string'})), output: 'late.d.ts'}",
    )
    const build = spawn('node', [VITE, 'build'], {cwd: top})
    await Bun.sleep(700)
    build.kill('SIGKILL')
    await Bun.sleep(1200)
    expect(read('late.d.ts')).toBe('')
  }, 60_000)
})
