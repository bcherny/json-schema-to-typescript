import type * as nodePath from 'path'
import {SameTypes} from './defaults'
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
  /** The names of all definitions, used or not */
  reservedNames: string[]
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
  const findOwner = declarationFinder(modules)
  const links = new Map<AST, AST>()
  for (const module of modules) {
    findDeclarations(module.ast, module.unreachableDefinitions, {
      imports(ast) {
        const owner = findOwner(ast, module)
        if (owner) {
          links.set(ast, owner.ast)
        }
        return owner !== undefined
      },
    })
  }
  const sameTypes = new SameTypes(links)
  links.forEach((owner, ast) => sameTypes.add(ast, owner))
  sameTypes.leaveOutOthers()
  return modules.map(module => {
    const imports = new Map<Module, Map<string, string>>() // owner -> (our name -> its name)
    const linker: ModuleLinker = {
      // Imports what the owning module declares, under the name this module's own naming pass gave it
      imports(ast) {
        const owner = findOwner(ast, module)
        if (!owner) {
          return false
        }
        if (!imports.has(owner.module)) {
          imports.set(owner.module, new Map())
        }
        imports.get(owner.module)!.set(ast.standaloneName, owner.ast.standaloneName)
        return true
      },
    }
    const body = generate(module.ast, module.options, module.unreachableDefinitions, linker, module.reservedNames)
    const header = [module.options.bannerComment, renderImports(module, imports)].filter(Boolean).join('\n')
    return toFile([header, ...body], module.options.style)
  })
}

/** A type, and the module that declares it */
export interface Declared {
  ast: ASTWithStandaloneName
  module: Module
}

/** Finds the declaration of a type that `module` refers to, if that is in another module of the set */
export function declarationFinder(modules: Module[]): (ast: AST, module: Module) => Declared | undefined {
  // `Source.file`, as stamped by the resolver, for each module
  const keys = new Map(modules.map(_ => [_, fileKey(_.file)]))
  const byKey = new Map(modules.map(_ => [keys.get(_)!, _]))
  /** The other module of the set that `ast`'s schema was read from, if that is where it is from */
  function ownerOf(ast: AST, module: Module): Module | undefined {
    const owner = ast.source && byKey.get(ast.source.file)
    return owner === module ? undefined : owner
  }

  // Which of its own schemas does each module declare? (By `exportKey`; null where one schema node
  // yields two named types: import neither.)
  const exports = new Map<Module, Map<string, ASTWithStandaloneName | null>>()
  for (const module of modules) {
    const own = new Map<string, ASTWithStandaloneName | null>()
    exports.set(module, own)
    findDeclarations(module.ast, module.unreachableDefinitions, {
      imports: ast => ownerOf(ast, module) !== undefined,
      declared(ast) {
        for (const source of ast.mergedSources ?? (ast.source ? [ast.source] : [])) {
          if (source.file === keys.get(module)) {
            const key = exportKey(source, ast)
            own.set(key, own.has(key) ? null : ast)
          }
        }
      },
    })
  }

  return (ast, module) => {
    const owner = ownerOf(ast, module)
    const theirs = owner && exports.get(owner)!.get(exportKey(ast.source!, ast))
    // (none for eg. an inline schema that only this module names: it declares its copy)
    return owner && theirs ? {ast: theirs, module: owner} : undefined
  }
}

/** Just what `moduleSpecifier` uses of `path`, so a test can pass `path.win32` */
type PathModule = Pick<typeof nodePath, 'relative' | 'dirname' | 'sep'>

/**
 * An interface that is closed may be open where another one extends it, so what other keys may be is part of this.
 */
function exportKey(source: SchemaSource, ast: AST): string {
  const others = ast.type === 'INTERFACE' ? ast.params.find(_ => _.isIndexSignature)?.ast.type : ''
  return `${source.pointer}|${ast.type}|${others}`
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
