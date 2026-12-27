import {expect, test} from 'bun:test'
import ts from 'typescript'
import {stripExtension} from '../src/utils'
import {compileTestCase} from './compilePool'
import {getTestCases} from './e2eCases'

/**
 * The e2e suite only snapshots compile()'s output string. This suite additionally
 * runs the TypeScript compiler over that output, so that generated code is
 * guaranteed to actually typecheck (e.g. no TS2411 from index signatures that
 * named properties aren't assignable to — see issue #671).
 */

// Test cases whose output intentionally doesn't compile standalone: their schemas
// use `tsType` to reference types that are declared externally, or set
// `declareExternallyReferenced: false` and refer to types from other files.
// Don't add generator bugs to this list — fix the generator instead.
const REFERENCES_EXTERNAL_TYPES = new Set<string>([
  'extends.1b.ts',
  'extends.2b.ts',
  'optimize.ts',
  'options.declarationStyle.declareExternallyReferenced.ts',
  'ref.1b.ts',
  'ref.6b.ts',
  'ref.8b.ts',
])

const COMPILER_OPTIONS: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  skipLibCheck: true,
}

const cases = getTestCases().filter(([name, testCase]) => !testCase.error && !REFERENCES_EXTERNAL_TYPES.has(name))

function fileName(name: string): string {
  return `${stripExtension(name)}.generated.ts`
}

// Compile every fixture up front and typecheck them all in a single program:
// per-program setup would otherwise dominate (~90ms × 100+ cases). Each generated
// file contains exports, so it's a module and can't collide with the others.
const setup = (async () => {
  const sources = new Map<string, string>()
  const compileErrors = new Map<string, unknown>()
  for (const [name] of cases) {
    try {
      sources.set(fileName(name), await compileTestCase(name))
    } catch (e) {
      compileErrors.set(fileName(name), e)
    }
  }

  const host = ts.createCompilerHost(COMPILER_OPTIONS)
  const readFile = host.readFile.bind(host)
  const fileExists = host.fileExists.bind(host)
  host.readFile = f => sources.get(f) ?? readFile(f)
  host.fileExists = f => sources.has(f) || fileExists(f)
  const program = ts.createProgram([...sources.keys()], COMPILER_OPTIONS, host)
  return {program, compileErrors}
})()

for (const [name] of cases) {
  test(`typecheck ${name}`, async () => {
    const {program, compileErrors} = await setup
    const file = fileName(name)
    if (compileErrors.has(file)) {
      throw compileErrors.get(file)
    }
    const sourceFile = program.getSourceFile(file)
    expect(sourceFile).toBeDefined()
    const diagnostics = ts.getPreEmitDiagnostics(program, sourceFile).map(d => {
      const message = ts.flattenDiagnosticMessageText(d.messageText, '\n')
      const location =
        d.file && d.start !== undefined ? `:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}` : ''
      return `TS${d.code}${location}: ${message}`
    })
    expect(diagnostics).toEqual([])
  })
}
