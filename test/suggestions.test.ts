import {describe, expect, test} from 'bun:test'
import ts from 'typescript'
import {compile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'
import {input} from './e2e/openEnum'

const suite = hasOnly() ? describe.skip : describe

function serviceFor(files: Record<string, string>): ts.LanguageService {
  return ts.createLanguageService({
    fileExists: _ => _ in files || ts.sys.fileExists(_),
    getCompilationSettings: () => ({strict: true, module: ts.ModuleKind.CommonJS}),
    getCurrentDirectory: () => '',
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getScriptFileNames: () => Object.keys(files),
    getScriptSnapshot(name) {
      const text = files[name] ?? ts.sys.readFile(name)
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
    },
    getScriptVersion: () => '1',
    readFile: _ => files[_] ?? ts.sys.readFile(_),
  })
}

function typeErrors(types: string): string[] {
  const errors = serviceFor({'types.ts': types}).getSemanticDiagnostics('types.ts')
  return errors.map(_ => ts.flattenDiagnosticMessageText(_.messageText, ' '))
}

/** What an editor suggests between the quotes of `const value: Root = {…""…}` */
async function suggestions(schema: JSONSchema, value: string): Promise<string[]> {
  const types = await compile(schema, 'Root', {bannerComment: ''})
  const files: Record<string, string> = {
    'types.ts': types,
    'file.ts': `import {Root} from './types'\nconst value: Root = ${value}`,
  }
  const service = serviceFor(files)
  const position = files['file.ts'].lastIndexOf('""') + 1
  return service.getCompletionsAtPosition('file.ts', position, {})?.entries.map(_ => _.name) ?? []
}

suite('suggestions', () => {
  for (const [value, expected] of Object.entries({
    '{inline: ""}': ['bash', 'pwsh'],
    '{withPattern: ""}': ['bash', 'pwsh'],
    '{nullable: ""}': ['bash', 'pwsh'],
    '{besideType: ""}': ['bash', 'pwsh'],
    '{nullableBesideType: ""}': ['bash', 'pwsh'],
    '{list: [""]}': ['bash', 'pwsh'],
    '{map: {a: ""}}': ['bash', 'pwsh'],
    '{namedList: ""}': ['bash', 'pwsh'],
    '{namedString: ""}': ['bash', 'pwsh'],
    '{bothNamed: ""}': ['bash', 'pwsh'],
    '{namedUnion: ""}': ['bash', 'pwsh'],
    '{namedUnionBesideType: ""}': ['bash', 'pwsh'],
    '{onlyListed: ""}': ['bash', 'pwsh', 'zsh'],
    '{labels: {a: ""}}': [],
  })) {
    test(`for ${value}`, async () => {
      expect((await suggestions(input as JSONSchema, value)).sort()).toEqual(expected)
    })
  }
})

suite('a type that extends two others with a list of suggestions', () => {
  const shell = {anyOf: [{enum: ['bash', 'pwsh']}, {type: 'string'}]}
  const compileWith = (a: object, b: object) => {
    const base = (tags: object) => ({type: 'object', properties: {tags}})
    const Tag = {type: 'object', properties: {shell}}
    const schema: object = {
      type: 'object',
      properties: {z: {type: 'string'}},
      extends: ['A', 'B'].map(_ => ({$ref: `#/definitions/${_}`})),
      definitions: {A: base(a), B: base(b), Tag},
    }
    return compile(schema as JSONSchema, 'Root', {bannerComment: ''})
  }
  const [list, nullable] = [(_: object) => ({type: 'array', items: _}), (_: object) => ({anyOf: [_, {type: 'null'}]})]
  const tag = {$ref: '#/definitions/Tag'}
  const both = [tag, shell, list(tag), list(shell), nullable(list(tag))]

  test('is an interface if both have the same type', async () => {
    for (const one of both) {
      const types = await compileWith(one, structuredClone(one))
      expect(types).toContain('export interface Root extends A, B {')
      expect(typeErrors(types)).toEqual([])
    }
  })

  test('is an intersection if they only accept the same', async () => {
    for (const [a, b] of [
      [shell, {type: 'string'}],
      [list(shell), list({type: 'string'})],
      [nullable(shell), nullable({type: 'string'})],
    ]) {
      const types = await compileWith(a, b)
      expect(types).toContain('export type Root = A &')
      expect(typeErrors(types)).toEqual([])
    }
  })
})
