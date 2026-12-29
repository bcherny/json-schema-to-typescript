import type {ChildProcess} from 'child_process'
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
  config: {logger: Logger; server: {watch?: object | null}}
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
  buildEnd(): void
  closeWatcher(): void
}

const NAME = 'json-schema-to-typescript'

/** For the `plugins` of a Vite config: generates what `json2ts.config.ts` lists before a build, and as you develop */
export function vitePlugin(): VitePlugin {
  let config: ResolvedConfig
  let child: ChildProcess | undefined
  /** (Vite calls `buildStart` for each environment, such as the client and the server) */
  let started: Promise<void> | undefined

  const stop = () => {
    child?.kill()
    child = undefined
    started = undefined
  }

  /** Until the types are there. Tells `onRun` the mistakes, if any, after each time that it generates them */
  const watch = (onRun: (mistakes: string | undefined) => void = () => undefined) =>
    new Promise<void>(done => {
      const {logger} = config
      const watcher = run(config.root, ['--watch'])
      child = watcher
      let errors = ''
      onLines(watcher.stderr!, text => {
        errors += `${text}\n`
      })
      // After each run it prints one line that says how it went, and before that any mistakes
      onLines(watcher.stdout!, text => {
        const messages = errors.trim()
        const isError = /^error:/m.test(messages)
        errors = ''
        if (messages) {
          logger[isError ? 'error' : 'warn'](`[${NAME}] ${messages}`)
        }
        onRun(isError ? messages.replace(/^error: /gm, '') : undefined)
        logger.info(`[${NAME}] ${text.replace(/^[\d:]+ /, '')}`)
        done()
      })
      watcher.once('error', error => (errors += error.message))
      watcher.once('close', (_, signal) => {
        const isExpected = child !== watcher || signal === 'SIGINT' || signal === 'SIGTERM' // (such as Ctrl+C)
        child = child === watcher ? undefined : child
        if (!isExpected) {
          logger.error(`[${NAME}] ${errors.trim() || 'json2ts ended.'} The types are no longer kept up to date.`)
        }
        done()
      })
    })

  const generate = () =>
    new Promise<void>((done, fail) => {
      const {logger} = config
      const once = run(config.root, [])
      let output = ''
      let errors = ''
      once.stdout!.on('data', data => (output += String(data)))
      once.stderr!.on('data', data => (errors += String(data)))
      once.once('error', fail)
      once.once('close', code => {
        if (code !== 0) {
          const error = new UserError(errors.trim().replace(/^error: /gm, '') || 'json2ts failed.')
          error.stack = error.message // (where in here it was thrown says nothing)
          return fail(error)
        }
        if (errors) {
          logger.warn(`[${NAME}] ${errors.trim()}`)
        }
        logger.info(`[${NAME}] ${output.trim()}`)
        done()
      })
    })

  return {
    name: NAME,
    configResolved(resolved) {
      config = resolved
    },
    async configureServer(server) {
      // (`vitest run` watches nothing)
      if (server.config.server.watch === null) {
        return generate()
      }
      let mistakes: string | undefined
      const show = () => {
        if (mistakes !== undefined) {
          server.ws.send({type: 'error', err: {message: mistakes, stack: ''}})
        }
      }
      // (Vite would keep one for the first page to open, even if it is fixed by then)
      server.ws.on('connection', show)
      await watch(message => {
        const hadMistakes = mistakes !== undefined
        mistakes = message
        if (!server.ws.clients.size) {
          return
        }
        if (message !== undefined) {
          show()
        } else if (hadMistakes) {
          server.ws.send({type: 'update', updates: []}) // (takes the message off the page)
        }
      })
    },
    async buildStart() {
      if (config.command === 'build') {
        await (started ??= config.build.watch ? watch() : generate())
      }
    },
    buildEnd() {
      if (config.command === 'serve') {
        stop()
      }
    },
    closeWatcher: stop,
  }
}

function run(root: string, args: string[]): ChildProcess {
  const {existsSync} = builtin!('fs')
  const {join} = builtin!('path')
  // (the root can be a directory such as `src`, in the project)
  const cwd = [root, process.cwd()].find(directory => CONFIG_NAMES.some(_ => existsSync(join(directory, _))))
  if (cwd === undefined) {
    throw new UserError(`There is no ${CONFIG_NAMES[0]} in "${root}". To write one, run npx json2ts init`)
  }
  // The channel closes when this process ends, however that happens. Then so does the other
  return builtin!('child_process').spawn(process.execPath, [join(__dirname, 'cli.js'), ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
}

function onLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let rest = ''
  stream.on('data', data => {
    const lines = (rest + String(data)).split('\n')
    rest = lines.pop()!
    lines.forEach(onLine)
  })
}
