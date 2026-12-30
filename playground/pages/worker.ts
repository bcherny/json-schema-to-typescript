import {join} from 'node:path'
import type {ExampleRequest, FromWorker, Response} from '../src/protocol'

type Result = Extract<Response, {outputs: unknown}>

/** Runs examples in the worker that the page has, so that a page shows the same before and after its scripts are there */
export async function startWorker() {
  const {outputs} = await Bun.build({entrypoints: [join(import.meta.dir, '../src/worker.ts')], target: 'browser'})
  // (browsers have no `process`)
  const script = `globalThis.process = undefined\n${await outputs[0]!.text()}`
  const worker = new Worker(URL.createObjectURL(new Blob([script], {type: 'text/javascript'})))
  const waiting = new Map<number, (response: Response) => void>()
  let id = 0
  worker.onmessage = ({data}: MessageEvent<FromWorker>) => {
    if (typeof data === 'object') {
      waiting.get(data.id)!(data)
      waiting.delete(data.id)
    }
  }
  let last: Promise<unknown> = Promise.resolve()
  return {
    /** One at a time, since the worker has the files of one example */
    run(request: ExampleRequest): Promise<Result> {
      const result = last.then(async () => {
        const response = await new Promise<Response>(resolve => {
          waiting.set(++id, resolve)
          worker.postMessage({id, ...request})
        })
        if (!('outputs' in response)) {
          throw new Error(`An example in the docs fails: ${JSON.stringify({response, request}, null, 2)}`)
        }
        return response
      })
      last = result.catch(() => {})
      return result
    },
    stop: () => worker.terminate(),
  }
}

export type Run = Awaited<ReturnType<typeof startWorker>>['run']
