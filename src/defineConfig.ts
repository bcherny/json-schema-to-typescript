import type {JSONSchema4, JSONSchema6, JSONSchema7} from 'json-schema'
import type {Options} from './index'
import type {InferredSchema} from './types/JSONSchema'

/** @internal */
export const CONFIG_NAMES = ['ts', 'mts', 'js', 'mjs'].map(_ => `json2ts.config.${_}`)

/** What a config file for `json2ts` compiles: one input and its output, with any of the options */
export type Config = FileConfig | FunctionConfig | SchemasConfig

export interface FileConfig extends Partial<Options> {
  /**
   * A schema, a directory of them, or a glob. Relative to the working directory, like `output`. Or the URL of a schema,
   * which can be on your own machine.
   */
  input: string
  /**
   * Where the types go. For several schemas: a directory, or a `.ts` file for all of them.
   */
  output: string
  /**
   * Import types that live in another of the compiled files from there, instead of declaring a copy in each?
   */
  imports?: boolean
  name?: undefined
  schemas?: undefined
}

export interface FunctionConfig extends Partial<Options> {
  /**
   * Returns a schema, or a promise of one.
   */
  input: () => ConfigSchema | Promise<ConfigSchema>
  /**
   * The file that the types go to.
   */
  output: string
  /**
   * Names the type if the schema has no `title`. By default, it is named after `output`.
   */
  name?: string
  imports?: undefined
  schemas?: undefined
}

export interface SchemasConfig extends Partial<Options> {
  /**
   * Several schemas for one output, by the names for their types, as for `compileAll`. Or a function that returns them,
   * or a promise of them.
   */
  schemas: Record<string, ConfigSchema> | (() => Record<string, ConfigSchema> | Promise<Record<string, ConfigSchema>>)
  /**
   * The file that the types go to.
   */
  output: string
  input?: undefined
  imports?: undefined
  name?: undefined
}

type ConfigSchema = JSONSchema4 | JSONSchema6 | JSONSchema7 | InferredSchema | boolean

/** For the default export of a `json2ts.config.ts`, so that editors check and complete it. Returns what it is given */
export function defineConfig(config: Config | Config[]): Config | Config[] {
  return config
}
