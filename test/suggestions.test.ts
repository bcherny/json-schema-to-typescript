import {describe, expect, test} from 'bun:test'
import ts from 'typescript'
import {compile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'
import {input} from './e2e/openEnum'

const suite = hasOnly() ? describe.skip : describe

/** What an editor suggests between the quotes of `const value: Root = {…""…}` */
async function suggestions(schema: JSONSchema, value: string): Promise<string[]> {
  const types = await compile(schema, 'Root', {bannerComment: ''})
  const files: Record<string, string> = {
    'types.ts': types,
    'file.ts': `import {Root} from './types'\nconst value: Root = ${value}`,
  }
  const service = ts.createLanguageService({
    fileExists: _ => _ in files || ts.sys.fileExists(_),
    getCompilationSettings: () => ({strict: true, module: ts.ModuleKind.CommonJS}),
    getCurrentDirectory: () => '',
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getScriptFileNames: () => ['file.ts'],
    getScriptSnapshot(name) {
      const text = files[name] ?? ts.sys.readFile(name)
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
    },
    getScriptVersion: () => '1',
    readFile: _ => files[_] ?? ts.sys.readFile(_),
  })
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
    '{both: ""}': ['bash', 'pwsh', 'zsh'],
    '{bothWithName: ""}': ['bash', 'pwsh', 'zsh'],
    '{onlyListed: ""}': ['bash', 'pwsh', 'zsh'],
    '{labels: {a: ""}}': [],
  })) {
    test(`for ${value}`, async () => {
      expect((await suggestions(input as JSONSchema, value)).sort()).toEqual(expected)
    })
  }
})
