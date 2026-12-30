import type {Options} from './options'

export interface Request {
  id: number
  text: string
  options: Options
  /** The sites that the person lets `$ref`s download from */
  hosts: string[]
}

export type Response = {id: number} & ({typescript: string; ms: number; isOpenAPI: boolean} | {problem: Problem})

export interface Problem {
  message: string
  /** Where it is, as far as that is known */
  offset?: number
  key?: string
  $ref?: string
  /** A site that a `$ref` leads to, which the person hasn't allowed */
  host?: string
}

export type ToWorker = Request | 'are you alive?'

export type FromWorker = Response | 'ready' | 'alive'
