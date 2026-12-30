import type {Options} from './options'

/** One schema, as in the playground */
export interface SchemaRequest {
  text: string
  options: Options
  /** The sites that the person lets `$ref`s download from */
  hosts: string[]
}

/** Files, as in the examples of the docs */
export interface ExampleRequest {
  files: Record<string, string>
  /** The paths to write to: one for each file, or one for all if `mode` is `one` */
  outputs: string[]
  /** What the command line does without a flag, with `--imports`, or with a file as the output */
  mode: 'each' | 'imports' | 'one'
  /** As the library takes them */
  options: Record<string, unknown>
  /** JSON to check with the validators of the first file */
  data?: string
}

export type Request = {id: number} & (SchemaRequest | ExampleRequest)

export type Response = {id: number} & (
  | {typescript: string; ms: number; isOpenAPI: boolean}
  | {outputs: Record<string, string>; check?: Check}
  | {problem: Problem}
)

/** What `parse` of the validator called `type` says: nothing, if the data is valid */
export interface Check {
  type: string
  error?: string
}

export interface Problem {
  message: string
  /** Where it is, as far as that is known */
  offset?: number
  /** How long it is, if that isn't a character */
  length?: number
  key?: string
  $ref?: string
  /** A site that a `$ref` leads to, which the person hasn't allowed */
  host?: string
  /** In an example with files: the one that `offset` is in */
  file?: string
}

export type ToWorker = Request | 'are you alive?'

export type FromWorker = Response | 'ready' | 'alive'
