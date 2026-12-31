import {describe, expect, test} from 'bun:test'
import {readdirSync} from 'fs'
import {resolve} from 'path'
import ts from 'typescript'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

// What a project that doesn't set `skipLibCheck` sees when it imports the package
suite('published types', () => {
  const {ModuleKind, ModuleResolutionKind} = ts
  test.each([
    ['node16', ModuleKind.Node16, ModuleResolutionKind.Node16, ['node']],
    ['nodenext', ModuleKind.NodeNext, ModuleResolutionKind.NodeNext, ['node']],
    ['bundler', ModuleKind.ESNext, ModuleResolutionKind.Bundler, ['node']],
    ['bundler, in a project without the types of Node', ModuleKind.ESNext, ModuleResolutionKind.Bundler, []],
  ])('dist/src/index.d.ts has no errors under moduleResolution: %s', (_, module, moduleResolution, types) => {
    const entry = resolve('dist/src/index.d.ts')
    const program = ts.createProgram([entry], {module, moduleResolution, noEmit: true, strict: true, types})
    const errors = [
      ...program.getOptionsDiagnostics(),
      ...program.getSyntacticDiagnostics(program.getSourceFile(entry)),
      ...program.getSemanticDiagnostics(program.getSourceFile(entry)),
    ]
    expect(errors.map(_ => ts.flattenDiagnosticMessageText(_.messageText, '\n'))).toEqual([])
  })
  describe('compile() takes', () => {
    const files = readdirSync('test/corpus/schemas', {recursive: true, encoding: 'utf8'})
    const json = files
      .filter(_ => _.endsWith('.json'))
      .map(_ => JSON.stringify(`./test/corpus/schemas/${_.replace(/\\/g, '/')}`))
    const accepted = {
      'a schema in a variable (#162)':
        "const schema = {type: 'object', properties: {a: {type: ['string', 'null']}}, required: ['a']}; compile(schema, 'A')",
      'one with `as const`':
        "const schema = {type: 'object', required: ['a'], enum: [{}]} as const; compile(schema, 'A')",
      'imported .json files (#253)': json.map((_, i) => `import json${i} from ${_}; compile(json${i}, 'A')`).join('\n'),
      'the type of another library': "interface Schema {type?: string; items?: Schema}; compile({} as Schema, 'A')",
      'an object with any keys': "compile({} as Record<string, unknown>, 'A')",
      'a boolean': "compile(true, 'A')",
      'the option format, from older versions': "compile({}, 'A', {format: false})",
      'its own type': "import type {JSONSchema} from './dist/src/index.js'; compile({} as JSONSchema, 'A')",
    }
    const rejected = {
      'a string as a property': "const schema = {type: 'object', properties: {a: 'string'}}; compile(schema, 'A')",
      'a string as items': "compile({type: 'array', items: 'string'}, 'A')",
      'a string as required': "compile({anyOf: [{required: 'a'}]}, 'A')",
      'a string as additionalItems': "compile({type: 'array', items: [], additionalItems: 'string'}, 'A')",
      'a string as minItems': "compile({type: 'array', minItems: '2'}, 'A')",
      'a string as a dependency': "compile({dependencies: {a: 'b'}}, 'A')",
      'a number as a title': "compile({title: 5}, 'A')",
      'a number as a type': "compile({type: 5}, 'A')",
      'a schema as text': "compile('{}', 'A')",
    }
    const sources = new Map(
      [...Object.values(accepted), ...Object.values(rejected)].map((code, i) => [
        resolve(`call${i}.ts`),
        `import {compile} from './dist/src/index.js'\n${code}`,
      ]),
    )
    const options: ts.CompilerOptions = {
      // (stricter about what may be `undefined`)
      exactOptionalPropertyTypes: true,
      module: ModuleKind.ESNext,
      moduleResolution: ModuleResolutionKind.Bundler,
      noEmit: true,
      resolveJsonModule: true,
      strict: true,
      types: [],
    }
    const host = ts.createCompilerHost(options)
    const {fileExists, readFile} = host
    host.fileExists = _ => sources.has(resolve(_)) || fileExists(_)
    host.readFile = _ => sources.get(resolve(_)) ?? readFile(_)
    const program = ts.createProgram([...sources.keys()], options, host)
    const errorsIn = (code: string) => {
      const [file] = [...sources].find(([, source]) => source.endsWith(`\n${code}`))!
      const errors = ts.getPreEmitDiagnostics(program, program.getSourceFile(file))
      return errors.map(_ => ts.flattenDiagnosticMessageText(_.messageText, '\n'))
    }

    test.each(Object.entries(accepted))('%s', (_, code) => expect(errorsIn(code)).toEqual([]))
    test.each(Object.entries(rejected))('not %s', (_, code) => {
      expect(errorsIn(code)).toEqual([expect.stringContaining('is not assignable to')])
    })
  })
})
