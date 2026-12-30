import type {ExampleRequest, FromWorker, Request, Response, SchemaRequest, ToWorker} from './protocol'

declare const COMMIT: string

/** In milliseconds: for one schema, and to show a sign of life once there is something newer to compile */
const PATIENCE = 20_000
const PATIENCE_IF_OUTDATED = 1000

/**
 * Compiles in a worker, one schema at a time. Of those that come in meanwhile only the last counts. A worker can't be
 * interrupted, so one that takes too long is replaced.
 */
export function createCompiler(onResponse: (response: Response) => void) {
  let running: Request | undefined
  let next: Request | undefined
  let id = 0
  let isReady = false
  /** How often in a row the worker couldn't be loaded. After the third time, only an edit tries again */
  let failures = 0
  let tooLong: ReturnType<typeof setTimeout> | undefined
  let noSign: ReturnType<typeof setTimeout> | undefined
  let worker = start()

  function start(): Worker {
    isReady = false
    const worker = new Worker(new URL(`worker.js?v=${COMMIT}`, import.meta.url), {type: 'module'})
    worker.onmessage = ({data}: MessageEvent<FromWorker>) => {
      clearTimeout(noSign)
      if (data === 'ready') {
        isReady = true
        failures = 0
        startClock() // (a slow connection is no reason to give up)
      } else if (data !== 'alive') {
        finish(data)
      }
    }
    worker.onerror = () => {
      if (++failures < 3) {
        replace()
      } else {
        finish({id, problem: {message: 'The compiler didn’t load. Try to reload the page.'}})
      }
    }
    return worker
  }

  /** Starts over, with what the old worker didn't finish */
  function replace() {
    clearTimeout(tooLong)
    clearTimeout(noSign)
    worker.terminate()
    worker = start()
    if (running) {
      send(running)
    }
  }

  function send(message: ToWorker) {
    worker.postMessage(message)
  }

  function startClock() {
    clearTimeout(tooLong)
    if (running && isReady) {
      tooLong = setTimeout(() => {
        const {id} = running!
        running = undefined
        replace()
        finish({
          id,
          problem: {message: `This took longer than ${PATIENCE / 1000} seconds, so the playground stopped it.`},
        })
      }, PATIENCE)
    }
  }

  function finish(response: Response) {
    clearTimeout(tooLong)
    clearTimeout(noSign)
    running = undefined
    if (response.id === id) {
      onResponse(response)
    }
    if (next) {
      run(next)
    }
  }

  function run(request: Request) {
    next = undefined
    running = request
    if (failures) {
      replace() // (which sends it)
    } else {
      send(request)
    }
    startClock()
  }

  return (what: SchemaRequest | ExampleRequest) => {
    const request: Request = {id: ++id, ...what}
    if (!running) {
      run(request)
      return
    }
    if (!next && isReady) {
      // It answers at once if it only waits for a download, and not while it compiles
      send('are you alive?')
      noSign = setTimeout(() => {
        running = undefined
        replace()
        run(next!)
      }, PATIENCE_IF_OUTDATED)
    }
    next = request
  }
}
