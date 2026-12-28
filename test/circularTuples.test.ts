import {expect, test} from 'bun:test'
import ts from 'typescript'
import {compile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'

const ROOT = {$ref: '#'}
const STRING: JSONSchema = {type: 'string'}
const tuple = (items: JSONSchema[], additionalItems: JSONSchema | false, minItems = 1): JSONSchema => ({
  type: 'array',
  items,
  additionalItems,
  minItems,
})

/** The errors that TypeScript has for some code */
function errorsIn(code: string): string[] {
  const options: ts.CompilerOptions = {strict: true, noEmit: true, types: []}
  const host = ts.createCompilerHost(options)
  const {getSourceFile} = host
  host.getSourceFile = (name, ...rest) =>
    name === 'out.ts'
      ? ts.createSourceFile(name, code, ts.ScriptTarget.Latest)
      : getSourceFile.call(host, name, ...rest)
  const program = ts.createProgram(['out.ts'], options, host)
  return program
    .getSemanticDiagnostics(program.getSourceFile('out.ts'))
    .map(_ => ts.flattenDiagnosticMessageText(_.messageText, '\n'))
}

const cases: [name: string, schema: JSONSchema, output: string][] = [
  [
    'a list of at least two tuples loses only its length',
    {anyOf: [STRING, {type: 'array', minItems: 2, items: tuple([ROOT], false)}]},
    'export type Main = string | [Main][];',
  ],
  [
    'a tuple whose other items are tuples keeps its first items',
    {anyOf: [STRING, tuple([{const: 'all'}], tuple([ROOT], false))]},
    'export type Main = string | ["all", ...unknown[]];',
  ],
  [
    'a list in a list',
    {anyOf: [STRING, tuple([STRING], {type: 'array', items: ROOT})]},
    'export type Main = string | [string, ...unknown[]];',
  ],
  // TypeScript understands these
  [
    'other items that are the type itself',
    {anyOf: [STRING, tuple([STRING], ROOT)]},
    'export type Main = string | [string, ...Main[]];',
  ],
  [
    'a first item that is the type itself',
    {anyOf: [STRING, tuple([ROOT], tuple([ROOT], false))]},
    'export type Main = string | [Main, ...[Main][]];',
  ],
  [
    'other items that are objects',
    {
      anyOf: [
        STRING,
        tuple([STRING], {type: 'object', properties: {a: tuple([ROOT], false)}, additionalProperties: false}),
      ],
    },
    'export type Main =\n  | string\n  | [\n      string,\n      ...{\n        a?: [Main];\n      }[]\n    ];',
  ],
]

for (const [name, schema, output] of cases) {
  test.skipIf(hasOnly())(`a type that refers back to itself: ${name}`, async () => {
    const code = await compile(schema, 'Main', {bannerComment: ''})
    expect(code.trim()).toBe(output)
    expect(errorsIn(code)).toEqual([])
  })
}
