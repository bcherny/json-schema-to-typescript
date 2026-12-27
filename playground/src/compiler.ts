import type {Options} from './options'
import type {Request, Response} from './protocol'

declare const COMMIT: string

/** When there is something newer to compile, how long the previous schema may still take */
const PATIENCE_IF_OUTDATED = 1000
const PATIENCE = 20_000

/**
 * Compiles in a worker, one schema at a time. Of those that come in meanwhile only the last counts. A worker can't be
 * interrupted, so one that takes too long is replaced.
 */
export function createCompiler(onResponse: (response: Response) => void) {
  let worker = start()
  let running: {id: number; since: number} | undefined
  let next: Request | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let id = 0

  function start(): Worker {
    const worker = new Worker(new URL(`worker.js?v=${COMMIT}`, import.meta.url), {type: 'module'})
    worker.onmessage = ({data}: MessageEvent<Response>) => {
      finish()
      if (data.id === id) {
        onResponse(data)
      }
    }
    worker.onerror = () =>
      onResponse({id, problem: {message: 'The compiler couldn’t be loaded. Try to reload the page.'}})
    return worker
  }

  function finish() {
    clearTimeout(timer)
    running = undefined
    if (next) {
      const request = next
      next = undefined
      run(request)
    }
  }

  function run(request: Request) {
    running = {id: request.id, since: performance.now()}
    worker.postMessage(request)
    limit(PATIENCE)
  }

  function limit(patience: number) {
    clearTimeout(timer)
    timer = setTimeout(
      () => {
        worker.terminate()
        worker = start()
        if (running?.id === id) {
          onResponse({id, problem: {message: `Stopped, because it took longer than ${PATIENCE / 1000} seconds.`}})
        }
        finish()
      },
      running!.since + patience - performance.now(),
    )
  }

  return (text: string, options: Options, hosts: string[]) => {
    const request = {id: ++id, text, options, hosts}
    if (running) {
      next = request
      limit(PATIENCE_IF_OUTDATED)
    } else {
      run(request)
    }
  }
}
