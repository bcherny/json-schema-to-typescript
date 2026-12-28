import type * as nodePath from 'path'
import {findDeclarations, generate, ModuleLinker} from './generator'
import type {Options} from './index'
import {path} from './node'
import {print, Style, toFile} from './layout'
import {fileKey} from './resolver'
import {AST, ASTWithStandaloneName} from './types/AST'
import {importTypes} from './syntax'
import type {SchemaSource} from './types/JSONSchema'

/** One schema file of a set compiled together (`compileFiles`), after every phase up to the generator */
export interface Module {
  /** Absolute path of the schema file */
  file: string
  /** Absolute path the module will be written to; used only to compute import specifiers */
  outputPath: string
  ast: AST
  unreachableDefinitions: AST[]
  options: Options
}

/**
 * Generates every module of the set: a named type that lives in another module of
 * the set is imported from it (`import type`) instead of being declared again. Each module keeps
 * its own naming pass; a name that differs from the owner's is reconciled at the import
 * (`import type {Theirs as Ours}`). Types from files outside the set are declared as `compile`
 * would.
 *
 * @returns the TypeScript for each module, in order
 */
export function generateModules(modules: Module[]): string[] {
  // `Source.file`, as stamped by the resolver, for each module
  const keys = new Map(modules.map(_ => [_, fileKey(_.file)]))
  const byKey = new Map(modules.map(_ => [keys.get(_)!, _]))
  /** The other module of the set that `ast`'s schema was read from, if that is where it is from */
  function ownerOf(ast: AST, module: Module): Module | undefined {
    const owner = ast.source && byKey.get(ast.source.file)
    return owner === module ? undefined : owner
  }

  // Pass 1: which of its own schemas does each module declare, and under what names? (By
  // `exportKey`, and by pointer; null where one schema node yields two named types: import neither.)
  const exports = new Map<Module, Map<string, string | null>>()
  for (const module of modules) {
    const own = new Map<string, string | null>()
    exports.set(module, own)
    findDeclarations(module.ast, module.unreachableDefinitions, {
      imports: ast => ownerOf(ast, module) !== undefined,
      declared(ast) {
        for (const source of ast.mergedSources ?? (ast.source ? [ast.source] : [])) {
          if (source.file === keys.get(module)) {
            for (const key of [exportKey(source, ast), source.pointer]) {
              own.set(key, own.has(key) ? null : ast.standaloneName)
            }
          }
        }
      },
    })
  }

  // Pass 2: generate each module, importing what the owning module declares under the name
  // this module's own naming pass gave it
  return modules.map(module => {
    const imports = new Map<Module, Map<string, string>>() // owner -> (our name -> its name)
    const linker: ModuleLinker = {
      imports(ast) {
        const owner = ownerOf(ast, module)
        const own = owner && exports.get(owner)!
        const only = own?.get(ast.source!.pointer)
        // (the only type of a schema can be of another kind there: what an `if` gives depends on where it is used)
        const theirs = own?.get(exportKey(ast.source!, ast)) ?? (only === ast.standaloneName ? only : undefined)
        if (!owner || !theirs) {
          return false // eg. an inline schema that only this module names: declare our copy
        }
        if (!imports.has(owner)) {
          imports.set(owner, new Map())
        }
        imports.get(owner)!.set(ast.standaloneName, theirs)
        return true
      },
    }
    const body = generate(module.ast, module.options, module.unreachableDefinitions, linker)
    const header = [module.options.bannerComment, renderImports(module, imports)].filter(Boolean).join('\n')
    return toFile([header, ...body], module.options.style)
  })
}

/** Just what `moduleSpecifier` uses of `path`, so a test can pass `path.win32` */
type PathModule = Pick<typeof nodePath, 'relative' | 'dirname' | 'sep'>

function exportKey(source: SchemaSource, ast: ASTWithStandaloneName): string {
  return `${source.pointer}|${ast.type}`
}

function renderImports(module: Module, imports: Map<Module, Map<string, string>>): string {
  const style = module.options.style as Style
  return [...imports]
    .map(([owner, names]) => [moduleSpecifier(module.outputPath, owner.outputPath), names] as const)
    .sort(byKey)
    .map(([specifier, names]) => {
      const sorted = [...names]
        .map(([ours, theirs]) => [theirs, ours] as const)
        .sort((a, b) => byKey(a, b) || (a[1] < b[1] ? -1 : 1))
        .map(([theirs, ours]) => (theirs === ours ? ours : `${theirs} as ${ours}`))
      return print(importTypes(sorted, specifier, style), style)
    })
    .join('\n')
}

function byKey([a]: readonly [string, unknown], [b]: readonly [string, unknown]): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** A TypeScript file extension, `.d` prefix and all; group 1 is the `m`/`c` of `.mts`/`.cts` */
const TS_EXTENSION = /(?:\.d)?\.([cm]?)tsx?$/

/**
 * `./b.js`, `../common/defs.js`: relative, forward slashes on every platform, and with the
 * extension Node would load (`.js` for a `.d.ts`/`.ts`, `.mjs` for a `.d.mts`/`.mts`, `.cjs`
 * for a `.d.cts`/`.cts`; `.js` appended to anything else), which TypeScript resolves to the
 * declaration file under every `moduleResolution` setting.
 */
export function moduleSpecifier(from: string, to: string, {relative, dirname, sep}: PathModule = path): string {
  const relativePath = relative(dirname(from), to).split(sep).join('/')
  const specifier = TS_EXTENSION.test(relativePath) ? relativePath.replace(TS_EXTENSION, '.$1js') : `${relativePath}.js`
  return specifier.startsWith('../') ? specifier : `./${specifier}`
}
