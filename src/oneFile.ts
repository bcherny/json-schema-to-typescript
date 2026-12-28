import {Declarations, findDeclarations, forgetGeneratedTypes, generateDeclarations, generateType} from './generator'
import {toFile} from './layout'
import {declarationFinder, Declared, Module} from './modules'
import {groupBy, rootNameFromFile, typeName} from './names'
import {path} from './node'
import {AST, ASTWithStandaloneName, hasStandaloneName, membersOf, omitStandaloneName} from './types/AST'
import {stripExtension} from './utils'

/**
 * Generates one output for all of `modules`. Each was compiled as if it were alone, with names of its own, so what is
 * left is to put them together:
 *
 *  1. What one module refers to and another one declares is declared there alone, as with `generateModules`.
 *  2. Types with the same name that are the same become one, such as a definition that several files have a copy of.
 *  3. Different types with the same name are named after their files: `PersonKind` for the `Kind` in `person.json`.
 *     If just one of them is the type of a whole file, that one keeps the name.
 *
 * @param withUnused whether to declare the definitions that nothing refers to as well
 */
export function generateOneFile(modules: Module[], withUnused: boolean): string {
  const {declarations, all, links, provided} = collect(modules, withUnused)
  const {bannerComment, style} = modules[0].options

  forgetGeneratedTypes()
  const kept = mergeSame(all, links, modules[0])
  const names = nameAll([...new Set(kept.values())], provided, modules)
  for (const [ast, first] of kept) {
    ast.standaloneName = names.get(first)!
  }
  for (const [ast, target] of links) {
    ast.standaloneName = target.standaloneName
  }
  forgetGeneratedTypes() // (they have the names from before)

  const isKept = (ast: AST) => kept.get(ast as ASTWithStandaloneName)?.ast === ast
  const {enums, interfaces, types} = declarations
  const text = generateDeclarations(
    {
      enums: enums.map(_ => _.filter(isKept)).filter(_ => _.length),
      interfaces: interfaces.filter(isKept),
      types: types.filter(isKept),
    },
    modules[0].options,
  )
  return toFile([bannerComment, ...text], style)
}

interface Declaration extends Declared {
  /** Whether it is the type of the whole file */
  isRoot: boolean
}

interface Collected {
  declarations: Declarations
  all: Declaration[]
  /** What stands for a type in one module, and its declaration in another one */
  links: Map<AST, ASTWithStandaloneName>
  /** The names of types that the user provides (`declareExternallyReferenced: false`) */
  provided: Set<string>
}

/** Finds what to declare: the types of all files, and those that they lead to, each in the module that has it */
function collect(modules: Module[], withUnused: boolean): Collected {
  const findOwner = declarationFinder(modules)
  modules.forEach(_ => prepare(_, findOwner, withUnused))
  const links: Collected['links'] = new Map()
  const aliases = new Set<AST>()
  const roots = new Map(modules.map(_ => [_, new Set(withUnused ? _.unreachableDefinitions : [])]))
  for (const module of modules) {
    const {ast} = module
    const owner = findOwner(ast, module)
    if (!owner) {
      roots.set(module, new Set([ast, ...roots.get(module)!]))
      continue
    }
    // A file that is only a `$ref` to a type in another one. (A title is the name of both)
    roots.get(owner.module)!.add(owner.ast)
    if (ast.standaloneName !== owner.ast.standaloneName) {
      const alias: AST = {type: 'UNION', params: [owner.ast], standaloneName: ast.standaloneName}
      aliases.add(alias)
      roots.get(module)!.add(alias)
    }
  }

  const found = new Map<Module, Declarations>()
  const linkedFrom = new Map(modules.map(_ => [_, new Set<AST>()]))
  let changed = new Set(modules)
  while (changed.size) {
    const next = new Set<Module>()
    for (const module of changed) {
      const [first, ...others] = roots.get(module)!
      if (!first) {
        continue
      }
      const linker = {
        imports(ast: ASTWithStandaloneName) {
          const owner = findOwner(ast, module)
          if (owner) {
            links.set(ast, owner.ast)
            const known = roots.get(owner.module)!
            if (!known.has(owner.ast) && !linkedFrom.get(owner.module)!.has(owner.ast)) {
              linkedFrom.get(owner.module)!.add(owner.ast)
              known.add(owner.ast)
              next.add(owner.module)
            }
          }
          return owner !== undefined
        },
      }
      found.set(module, findDeclarations(first, others, linker))
    }
    changed = next
  }

  const declarations: Declarations = {enums: [], interfaces: [], types: []}
  const all: Declaration[] = []
  const provided = new Set<string>()
  for (const module of modules) {
    const {enums, interfaces, types} = found.get(module) ?? {enums: [], interfaces: [], types: []}
    declarations.enums.push(...enums)
    declarations.interfaces.push(...interfaces)
    declarations.types.push(...types)
    const own = [...types, ...interfaces, ...enums.flat()]
    own.forEach(ast => all.push({ast, module, isRoot: ast === module.ast || aliases.has(ast)}))
  }
  const declared = new Set<AST>(all.map(_ => _.ast))
  for (const {ast} of all) {
    namedMembersOf(ast)
      .filter(_ => !declared.has(_) && !links.has(_))
      .forEach(_ => provided.add(_.standaloneName))
  }
  return {declarations, all, links, provided}
}

/**
 * Leaves out the definitions that interfaces list only to have them declared, unless they are to be. And gives what
 * is written in place of a definition in another file (`common.json#/definitions/Id`) that definition's name.
 */
function prepare(module: Module, findOwner: ReturnType<typeof declarationFinder>, withUnused: boolean): void {
  const seen = new Set<AST>()
  const stack = [module.ast, ...module.unreachableDefinitions]
  while (stack.length) {
    const ast = stack.pop()!
    if (seen.has(ast)) {
      continue
    }
    seen.add(ast)
    if (ast.type === 'INTERFACE' && !withUnused) {
      stack.push(...ast.params.filter(_ => _.isUnreachableDefinition).map(_ => _.ast))
      ast.params = ast.params.filter(_ => !_.isUnreachableDefinition)
    }
    stack.push(...membersOf(ast))
    if (!hasStandaloneName(ast)) {
      const owner = findOwner(ast, module)?.ast
      if (owner && generateType(ast, module.options) === generateType(omitStandaloneName(owner), module.options)) {
        ast.standaloneName = owner.standaloneName
      }
    }
  }
}

/** The types with a name that the declaration of `ast` mentions */
function namedMembersOf(ast: AST): ASTWithStandaloneName[] {
  const found = new Set<ASTWithStandaloneName>()
  const seen = new Set<AST>()
  const stack = [...membersOf(ast)].reverse()
  while (stack.length) {
    const member = stack.pop()!
    if (hasStandaloneName(member)) {
      found.add(member)
    } else if (!seen.has(member)) {
      seen.add(member)
      stack.push(...[...membersOf(member)].reverse())
    }
  }
  return [...found]
}

/** For each declaration, the one that stands for all that are the same: in name, text, and what they refer to */
function mergeSame(
  all: Declaration[],
  links: Collected['links'],
  {options}: Module,
): Map<ASTWithStandaloneName, Declaration> {
  const numberOf = new Map<AST, number>(all.map(({ast}, i) => [ast, i]))
  const members = all.map(({ast}) => namedMembersOf(ast).map(_ => numberOf.get(links.get(_) ?? _) ?? -1))
  const textOf = (ast: ASTWithStandaloneName) => {
    const only = {enums: [], interfaces: [], types: []}
    const declaration: Declarations =
      ast.type === 'ENUM'
        ? {...only, enums: [[ast]]}
        : ast.type === 'INTERFACE'
          ? {...only, interfaces: [ast]}
          : {...only, types: [ast]}
    return generateDeclarations(declaration, options).join('\n')
  }
  // Those with the same text are taken for the same, until they turn out to refer to different types
  let {classes, count} = classify(all.map(_ => textOf(_.ast)))
  for (let before = 0; count > before;) {
    before = count
    const known = classes
    ;({classes, count} = classify(members.map((_, i) => [i, ..._].map(_ => (_ < 0 ? '' : known[_])).join())))
  }
  const first = new Map<number, Declaration>()
  all.forEach((declaration, i) => {
    const other = first.get(classes[i])
    // (the file with the first name, so that the order of the files doesn't matter)
    const isBetter = other?.isRoot === declaration.isRoot && declaration.module.file < other.module.file
    if (!other || isBetter || (declaration.isRoot && !other.isRoot)) {
      first.set(classes[i], declaration)
    }
  })
  return new Map(all.map(({ast}, i) => [ast, first.get(classes[i])!]))
}

/** Gives texts numbers, equal ones the same */
function classify(texts: string[]): {classes: number[]; count: number} {
  const numbers = new Map<string, number>()
  const classes = texts.map(text => {
    const number = numbers.get(text) ?? numbers.size
    numbers.set(text, number)
    return number
  })
  return {classes, count: numbers.size}
}

function nameAll(all: Declaration[], provided: Set<string>, modules: Module[]): Map<Declaration, string> {
  const byName = groupBy(all, _ => _.ast.standaloneName)
  const names = new Map<Declaration, string>()
  const rivals: Declaration[] = []
  for (const [name, group] of byName) {
    const roots = group.filter(_ => _.isRoot)
    const winner = provided.has(name)
      ? undefined
      : group.length === 1
        ? group[0]
        : roots.length === 1
          ? roots[0]
          : undefined
    group.forEach(_ => (_ === winner ? names.set(_, name) : rivals.push(_)))
  }
  const taken = new Set([...names.values(), ...provided])
  const labels = rivals.length ? labelFiles(modules.map(_ => _.file)) : []
  const labelOf = new Map(modules.map((_, i) => [_, labels[i]]))
  const compareFiles = (a: Declared, b: Declared) =>
    a.module.file < b.module.file ? -1 : a.module.file > b.module.file ? 1 : 0
  for (const rival of rivals.sort(compareFiles)) {
    const {ast, module, isRoot} = rival
    const label = labelOf.get(module)!
    const isFileName = isRoot && ast.standaloneName === rootNameFromFile(stripExtension(module.file))
    const wanted = isFileName ? label : typeName(`${label} ${ast.standaloneName}`)
    let name = wanted
    for (let i = 1; taken.has(name); i++) {
      name = `${wanted}${i}`
    }
    taken.add(name)
    names.set(rival, name)
  }
  return names
}

/**
 * What to call the types of each file if others have the same name: the file's name, and as many of its folders as it
 * takes to tell apart the files that are called the same, so that a file elsewhere makes no difference. Never a folder
 * that all are in: where a project is should not matter.
 */
function labelFiles(files: string[]): string[] {
  const parts = files.map(_ => stripExtension(_).split(path.sep))
  const common = parts[0].findIndex((folder, i) => parts.some(_ => i >= _.length - 1 || _[i] !== folder))
  const inside = parts.map(_ => _.slice(common))
  const labels: string[] = []
  for (const group of groupBy([...files.keys()], _ => nameOfPath(inside[_][inside[_].length - 1])).values()) {
    const last = (count: number) => group.map(_ => nameOfPath(inside[_].slice(-count).join('/')))
    const countOf = (names: string[]) => new Set(names).size
    const paths = last(Infinity)
    let count = 1
    while (countOf(last(count)) < countOf(paths)) {
      count++
    }
    const names = last(count)
    const byPath = groupBy([...group.keys()], _ => paths[_])
    for (const same of byPath.values()) {
      // (`a.json` and `a.yaml`)
      same.forEach(
        _ => (labels[group[_]] = same.length > 1 ? typeName(`${names[_]}${path.extname(files[group[_]])}`) : names[_]),
      )
    }
  }
  return labels
}

/** (`404` can't be the start of a name) */
function nameOfPath(path: string): string {
  return typeName(path) || typeName(`_${path}`)
}
