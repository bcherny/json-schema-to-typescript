import {describe, expect, test} from 'bun:test'
import {resolve} from 'path'
import ts from 'typescript'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

// What a project that doesn't set `skipLibCheck` sees when it imports the package
suite('published types', () => {
  const {ModuleKind, ModuleResolutionKind} = ts
  test.each([
    ['node16', ModuleKind.Node16, ModuleResolutionKind.Node16],
    ['nodenext', ModuleKind.NodeNext, ModuleResolutionKind.NodeNext],
    ['bundler', ModuleKind.ESNext, ModuleResolutionKind.Bundler],
  ])('dist/src/index.d.ts has no errors under moduleResolution: %s', (_, module, moduleResolution) => {
    const entry = resolve('dist/src/index.d.ts')
    const program = ts.createProgram([entry], {module, moduleResolution, noEmit: true, strict: true, types: ['node']})
    const errors = [
      ...program.getOptionsDiagnostics(),
      ...program.getSyntacticDiagnostics(program.getSourceFile(entry)),
      ...program.getSemanticDiagnostics(program.getSourceFile(entry)),
    ]
    expect(errors.map(_ => ts.flattenDiagnosticMessageText(_.messageText, '\n'))).toEqual([])
  })
})
