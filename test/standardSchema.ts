/** The interface that a library wants of a schema that it uses for a tool: https://standardschema.dev/json-schema */
export const STANDARD = `
interface Standard<Input, Output> {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown, options?: {readonly libraryOptions?: Record<string, unknown>}) => Result<Output> | Promise<Result<Output>>
    readonly types?: {readonly input: Input; readonly output: Output} | undefined
    readonly jsonSchema: {readonly input: Convert; readonly output: Convert}
  }
}
type Result<T> = {readonly value: T; readonly issues?: undefined} | {readonly issues: readonly {readonly message: string; readonly path?: readonly (PropertyKey | {readonly key: PropertyKey})[] | undefined}[]}
type Convert = (options: {readonly target: 'draft-2020-12' | 'draft-07' | 'openapi-3.0' | ({} & string); readonly libraryOptions?: Record<string, unknown>}) => Record<string, unknown>
`
