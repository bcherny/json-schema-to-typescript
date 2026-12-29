import type {ChildProcess} from 'child_process'
import type {Message} from './cli'
import {CONFIG_NAMES} from './defineConfig'
import {builtin} from './node'
import {UserError} from './utils'

/*
 * The Vite plugin. It runs the command line in another process, so that neither gets in the way of the other: the
 * config is loaded with hooks of its own, and a large schema doesn't keep the dev server waiting.
 *
 * Browsers load this file with the rest of the library, so it imports nothing of Node's. What it uses of Vite is
 * declared here, so that the published types don't need Vite either.
 */

interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

interface ResolvedConfig {
  build: {watch?: object | null}
  command: 'build' | 'serve'
  logger: Logger
  root: string
}

interface DevServer {
  config: {logger: Logger; root: string; server: {watch?: object | null}}
  watcher: {close(): Promise<void>}
  ws: {
    clients: {size: number}
    on(event: 'connection', listener: () => void): void
    send(payload: {type: 'error'; err: {message: string; stack: string}} | {type: 'update'; updates: never[]}): void
  }
}

export interface VitePlugin {
  name: string
  configResolved(config: ResolvedConfig): void
  configureServer(server: DevServer): Promise<void>
  buildStart(): Promise<void>
  writeBundle(): Promise<void>
  closeWatcher(): void
}

const NAME = 'json-schema-to-typescript'

/** For the `plugins` of a Vite config: generates what `json2ts.config.ts` lists before a build, and as you develop */
export function vitePlugin(): VitePlugin {
  // Of a build. (A dev server has its own, as Vite starts a new one before it closes the old one)
  let config: ResolvedConfig
  let build: Json2ts | undefined
  /** (Vite calls the hooks for each environment, such as the client and the server) */
  let started: Promise<void> | undefined

  const start = () => {
    build?.stop()
    build = new Json2ts(config)
    const current = config.build.watch ? build.watch() : build.generate()
    current.catch(() => (started = started === current ? undefined : started)) // (the next one tries again)
    return (started = current)
  }

  return {
    name: NAME,
    configResolved(resolved) {
      config = resolved
      started = undefined
    },
    async configureServer(server) {
      const json2ts = new Json2ts(server.config)
      // (`vitest run` watches nothing)
      if (server.config.server.watch === null) {
        return json2ts.generate()
      }
      // (no hook of Vite says which server is closed)
      const {watcher} = server
      const close = watcher.close
      watcher.close = function () {
        json2ts.stop()
        return close.call(this)
      }
      let mistakes = ''
      const show = () => {
        if (mistakes) {
          server.ws.send({type: 'error', err: {message: mistakes, stack: ''}})
        }
      }
      // (Vite would keep one for the first page to open, even if it is fixed by then)
      server.ws.on('connection', show)
      await json2ts.watch(now => {
        const before = mistakes
        mistakes = now.join('\n\n')
        if (!server.ws.clients.size || mistakes === before) {
          return
        }
        if (mistakes) {
          show()
        } else {
          server.ws.send({type: 'update', updates: []}) // (takes the message off the page)
        }
      })
    },
    async buildStart() {
      if (config.command === 'build') {
        await (started ?? start())
      }
    },
    // Vite empties the directory of the build late, and the types can be in there
    async writeBundle() {
      await started
      if (build?.isAnyMissing()) {
        await start()
      }
    },
    closeWatcher() {
      build?.stop()
      started = undefined
    },
  }
}

/** The command line in another process, for one build or dev server */
class Json2ts {
  private child: ChildProcess | undefined
  /** The absolute paths of the types that it made */
  private outputs: string[] = []

  constructor(private readonly config: {logger: Logger; root: string}) {}

  stop(): void {
    this.child?.kill()
    this.child = undefined
  }

  isAnyMissing(): boolean {
    const {existsSync} = builtin!('fs')
    return this.outputs.some(_ => !existsSync(_))
  }

  /** Goes on until `stop`. Resolves once the types are there. `onRun` gets all mistakes after each change */
  async watch(onRun: (mistakes: string[]) => void = () => undefined): Promise<void> {
    const {logger} = this.config
    const child = this.run('--watch')
    child.stdout!.on('data', data => {
      logger.info(
        `[${NAME}] ${String(data)
          .trim()
          .replace(/^\d\d:\d\d:\d\d /gm, '')}`,
      ) // (Vite adds the time)
    })
    child.stderr!.on('data', data => {
      const text = String(data).trim()
      logger[text.startsWith('warning:') ? 'warn' : 'error'](`[${NAME}] ${text}`)
    })
    await new Promise<void>((done, fail) => {
      child.on('message', ({json2ts}: {json2ts?: Message}) => {
        if (json2ts && 'mistakes' in json2ts && this.child === child) {
          onRun(json2ts.mistakes)
          done()
        }
      })
      child.once('error', fail)
      child.once('close', (_, signal) => {
        // (Ctrl+C goes to both processes)
        if (this.child === child && signal !== 'SIGINT' && signal !== 'SIGTERM') {
          logger.error(`[${NAME}] json2ts ended. The types are no longer kept up to date.`)
        }
        done()
      })
    })
  }

  async generate(): Promise<void> {
    const {logger} = this.config
    const child = this.run()
    let output = ''
    let errors = ''
    child.stdout!.on('data', data => (output += String(data)))
    child.stderr!.on('data', data => (errors += String(data)))
    const [code] = await Promise.all([
      new Promise<number | null>((done, fail) => child.once('error', fail).once('close', done)),
      new Promise(_ => child.once('disconnect', _)), // (all messages are there)
    ])
    if (code !== 0) {
      const error = new UserError(errors.trim().replace(/^error: /gm, '') || 'json2ts failed.')
      error.stack = error.message // (where in here it was thrown says nothing)
      throw error
    }
    if (errors) {
      logger.warn(`[${NAME}] ${errors.trim()}`)
    }
    logger.info(`[${NAME}] ${output.trim()}`)
  }

  private run(...args: string[]): ChildProcess {
    const {existsSync} = builtin!('fs')
    const {join} = builtin!('path')
    const {root} = this.config
    // (the root can be a directory such as `src`, in the project)
    const cwd = [root, process.cwd()].find(directory => CONFIG_NAMES.some(_ => existsSync(join(directory, _))))
    if (cwd === undefined) {
      throw new UserError(`There is no ${CONFIG_NAMES[0]} in "${root}". To write one, run npx json2ts init`)
    }
    // The channel closes when this process ends, however that happens. Then so does the other
    const child = builtin!('child_process').spawn(process.execPath, [join(__dirname, 'cli.js'), ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    child.on('message', ({json2ts}: {json2ts?: Message}) => {
      if (json2ts && 'outputs' in json2ts) {
        this.outputs = json2ts.outputs
      }
    })
    return (this.child = child)
  }
}
