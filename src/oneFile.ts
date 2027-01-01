import {SameTypes} from './defaults'
import {Declarations, findDeclarations, forgetGeneratedTypes, generateDeclarations, generateType} from './generator'
import {declareRepeatedItems, namesIn} from './items'
import {declarationFinder, Declared, Module, SchemaOfType, toModule} from './modules'
import {groupBy, rootNameFor, typeName} from './names'
import {Options} from './index'
import {print, Style} from './layout'
import {isDeepEqual} from './objects'
import {enumAlias} from './syntax'
import {AST, ASTWithStandaloneName, hasStandaloneName, membersOf, omitStandaloneName, TCustomType} from './types/AST'
import {UserError} from './utils'
import {leftOutIn, usedBy} from './unused'
import {Entry, isSameSchema, NoSchema, printEntries, schemaFor} from './validatorFile'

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
  const {declarations, all, links, mentions, fileAliases, sameName, provided} = collect(modules, withUnused)
  const {options} = modules[0]
  const {bannerComment, style} = options

  forgetGeneratedTypes()
  // (before the types get other names, and before their code is made, which changes the schemas)
  const written = options.validators
    ? new Map([...all, ...sameName].map(_ => [_, schemaOf(_, fileAliases)]))
    : undefined
  const kept = mergeSame(all, links, mentions, written, modules[0])
  // The files that have the type of another one under the same name, which may be about to change
  const others: Declaration[] = [...sameName, ...all.filter(_ => _.isRoot && kept.get(_.ast) !== _).map(_ => ({..._}))]
  // (the schema of another file had its name before unused definitions got types)
  const constants = new Set(options.exportSchema ? modules.map(_ => `${_.ast.standaloneName}Schema`) : [])
  // (the same type may be used in one file, and unused in the one that it is kept from)
  const used = new Set([...usedBy([...modules.map(_ => _.ast), ...links.values()])].map(_ => kept.get(_ as never)))
  const reservedFor = (declaration: Declaration) =>
    leftOutIn(declaration.module.options) && !used.has(declaration) ? constants : new Set<string>()
  const names = nameAll([...new Set(kept.values())], others, kept, provided, modules, reservedFor)
  for (const [ast, first] of kept) {
    ast.standaloneName = names.get(first)!
  }
  for (const [ast, target] of links) {
    ast.standaloneName = target.standaloneName
  }
  for (const [ast, {types}] of mentions) {
    ast.params = replaceNames(ast.params, name => types.get(name)?.standaloneName ?? name)
  }
  const renamed = others.filter(_ => names.has(_))
  const aliases = renamed.filter(_ => _.ast.type !== 'ENUM').map(_ => aliasOf(_.ast, names.get(_)!))

  const isEnumAlias = (ast: AST) => fileAliases.get(ast)?.type === 'ENUM'
  const isKept = (ast: AST) => kept.get(ast as ASTWithStandaloneName)?.ast === ast
  const {enums, interfaces, types} = declarations
  forgetGeneratedTypes() // (they have the names from before)
  const unique = declareRepeatedItems(
    {
      enums: enums.map(_ => _.filter(isKept)).filter(_ => _.length),
      interfaces: interfaces.filter(isKept),
      types: [...types.filter(_ => isKept(_) && !isEnumAlias(_)), ...aliases],
    },
    [
      ...provided,
      ...modules.flatMap(_ => _.reservedNames),
      ...names.values(),
      ...[...fileAliases.keys()].map(_ => _.standaloneName!),
      ...namesIn(bannerComment || ''),
    ],
    modules[0].options,
  )
  forgetGeneratedTypes() // (they lack the new names)
  const text = generateDeclarations(unique, modules[0].options)
  // (last, as those are values: an `enum` has to be there first)
  const enumAliases = [
    ...declarations.types.filter(_ => isKept(_) && isEnumAlias(_)).map(_ => [_, fileAliases.get(_)!] as const),
    ...renamed.filter(_ => _.ast.type === 'ENUM').map(_ => [{standaloneName: names.get(_)!}, _.ast] as const),
  ].map(([alias, of]) => print(enumAlias(alias.standaloneName, of.standaloneName, style as Style), style as Style))
  const typeNameOf = (module: Module) => {
    const other = renamed.find(_ => _.module === module)
    if (other) {
      return names.get(other)!
    }
    const root = [...all, ...sameName].find(_ => _.isRoot && _.module === module)!
    return root.ast.standaloneName
  }
  const schemas = options.exportSchema ? schemasOf(modules, typeNameOf) : []
  const printed = [...text, ...(enumAliases.length ? [enumAliases.join('\n')] : [])]
  const printValidators = (constants: string[]) => {
    const exported = new Map<string, Entry['exported']>()
    schemas.forEach(({typeName, schema}, i) => {
      if (!exported.has(typeName)) {
        exported.set(typeName, {name: constants[i], schema})
      }
    })
    const same = groupBy([...all, ...sameName], _ => kept.get(_.ast)!)
    const entries = [...names].map(([declaration, name]) => {
      const {isRoot, module} = declaration
      const group = same.get(declaration) ?? [declaration] // (or it is another name for one)
      return {
        name,
        schema: schemaOfAll(
          group.map(_ => (written!.has(_) ? written!.get(_) : schemaOf(_, fileAliases))),
          module,
        ),
        root: module.written!.root,
        exported: isRoot ? exported.get(name) : undefined,
        file: module.name,
        isRoot,
      }
    })
    const sorted = [...entries.filter(_ => _.isRoot), ...entries.filter(_ => !_.isRoot)]
    const {linked} = modules[0].written!
    return {
      code: printEntries(sorted, linked, options, [bannerComment, ...printed, ...constants].join('\n'), [
        ...names.values(),
      ]),
    }
  }
  return toModule(printed, [], schemas, options, options.validators ? printValidators : undefined)
}

/** The schema that a declaration is for, or why there is none */
function schemaOf({ast, module, isRoot}: Declaration, fileAliases: Collected['fileAliases']): unknown {
  const {written} = module
  const type = isRoot ? (fileAliases.get(ast) ?? ast) : ast
  return schemaFor(type as ASTWithStandaloneName, written!, isRoot)
}

/** The one schema that declarations with one type are for, if they allow the same values */
function schemaOfAll(all: unknown[], {written}: Module): unknown {
  const [schema, ...others] = all.filter(_ => !(_ instanceof Error))
  const {linked} = written!
  return schema === undefined
    ? all[0]
    : others.every(_ => isSameSchema(_, schema, linked))
      ? schema
      : NoSchema.ofSeveral
}

/**
 * What to export for the files. Different schemas can have one type, as that doesn't have all of their rules. They are
 * then named after their files, as types are: with a number, an import could mean another one once a file is added
 */
function schemasOf(modules: Module[], typeNameOf: (module: Module) => string): SchemaOfType[] {
  const labels = labelFiles(modules)
  const all = modules.map((module, i) => ({schema: module.exportedSchema, typeName: typeNameOf(module), module, i}))
  return [...groupBy(all, _ => _.typeName)].flatMap(([type, group]) => {
    const different = group.filter((_, i) => group.findIndex(other => isDeepEqual(other.schema, _.schema)) === i)
    return different.map(({schema, module, i}) => ({
      schema,
      typeName: type,
      name: different.length > 1 ? nameInFile(type, module, labels[i]) : undefined,
    }))
  })
}

/** @param label what `labelFiles` calls the file */
function nameInFile(name: string, {place}: Module, label: string): string {
  return name === rootNameFor(place[place.length - 1]) ? label : typeName(`${label} ${name}`)
}

interface Declaration extends Declared {
  /** Whether it is the type of the whole file */
  isRoot: boolean
}

/** `export type A = B` */
function aliasOf(ast: ASTWithStandaloneName, standaloneName: string): ASTWithStandaloneName {
  return {type: 'UNION', params: [ast], standaloneName}
}

/** For each `tsType`, the types of its module that it mentions, by the names that they have there */
type Mentions = Map<TCustomType, {module: Module; types: Map<string, ASTWithStandaloneName>}>

interface Collected {
  declarations: Declarations
  all: Declaration[]
  /** What stands for a type in one module, and its declaration in another one */
  links: Map<AST, ASTWithStandaloneName>
  mentions: Mentions
  /** What is declared for a file that is only a `$ref` to a type with another name, and that type */
  fileAliases: Map<AST, ASTWithStandaloneName>
  /** The files that are only a `$ref` to a type with the same name, and that type */
  sameName: Declaration[]
  /** The names of types that the user provides (`declareExternallyReferenced: false`) */
  provided: Set<string>
}

/** Finds what to declare: the types of all files, and those that they lead to, each in the module that has it */
function collect(modules: Module[], withUnused: boolean): Collected {
  const {options} = modules[0]
  const findNext = declarationFinder(modules)
  /** (a file that others refer to may itself be a `$ref` to another one) */
  const findOwner: ReturnType<typeof declarationFinder> = (ast, module) => {
    let owner = findNext(ast, module)
    const seen = new Set<AST>()
    while (owner && !seen.has(owner.ast)) {
      seen.add(owner.ast)
      owner = findNext(owner.ast, owner.module) ?? owner
    }
    return owner
  }
  const mentions: Mentions = new Map(modules.flatMap(_ => [...prepare(_, findOwner, withUnused)]))
  const links: Collected['links'] = new Map()
  const fileAliases: Collected['fileAliases'] = new Map()
  const sameName: Declaration[] = []
  const roots = new Map(modules.map(_ => [_, new Set(withUnused ? _.unreachableDefinitions : [])]))
  for (const module of modules) {
    const {ast} = module
    const owner = findOwner(ast, module)
    if (!owner) {
      roots.set(module, new Set([ast, ...roots.get(module)!]))
      continue
    }
    if (withUnused && ast.type === 'INTERFACE') {
      ast.params.filter(_ => _.isUnreachableDefinition).forEach(_ => roots.get(module)!.add(_.ast))
    }
    // A file that is only a `$ref` to a type in another one. (A title is the name of both)
    roots.get(owner.module)!.add(owner.ast)
    if (ast.standaloneName === owner.ast.standaloneName && !(options.validators && isNarrower(module, owner))) {
      sameName.push({ast: owner.ast, module, isRoot: true})
    } else {
      const alias = aliasOf(owner.ast, ast.standaloneName!)
      fileAliases.set(alias, owner.ast)
      roots.get(module)!.add(alias)
    }
  }

  const withMentions = new Set([...mentions.values()].map(_ => _.module))
  const found = new Map<Module, Declarations>()
  const linkedFrom = new Map(modules.map(_ => [_, new Set<AST>()]))
  let changed = new Set(modules)
  while (changed.size) {
    const next = new Set<Module>()
    for (const module of changed) {
      // (the first one counts as the type of the file, which is declared in any case)
      const others = [...roots.get(module)!].filter(_ => _ !== module.ast)
      const first: AST = roots.get(module)!.has(module.ast) ? module.ast : {type: 'UNION', params: []}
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
      const {enums, interfaces, types} = findDeclarations(first, others, linker)
      found.set(module, {enums, interfaces, types})
      if (!withMentions.has(module)) {
        continue
      }
      // What a `tsType` mentions may be of use to a type in another file alone
      const mentioned = [...types, ...interfaces].flatMap(_ =>
        [_, ...membersWithin(_).unnamed].flatMap(_ => [...(mentions.get(_ as TCustomType)?.types.values() ?? [])]),
      )
      for (const ast of mentioned) {
        const owner = findOwner(ast, module)
        if (owner) {
          links.set(ast, owner.ast)
        }
        const target = owner ?? {ast, module}
        if (!roots.get(target.module)!.has(target.ast)) {
          roots.get(target.module)!.add(target.ast)
          next.add(target.module)
        }
      }
    }
    changed = next
  }

  const declarations: Declarations = {enums: [], interfaces: [], types: []}
  const all: Declaration[] = []
  const provided = new Set<string>()
  for (const module of modules) {
    const {enums, interfaces, types} = found.get(module) ?? {enums: [], interfaces: [], types: []}
    enums.forEach(_ => declarations.enums.push(_))
    interfaces.forEach(_ => declarations.interfaces.push(_))
    types.forEach(_ => declarations.types.push(_))
    const own = [...types, ...interfaces, ...enums.flat()]
    own.forEach(ast => all.push({ast, module, isRoot: ast === module.ast || fileAliases.has(ast)}))
  }
  const declared = new Set<AST>(all.map(_ => _.ast))
  // What an interface inherits is printed in it, if it has to widen its index signature
  for (const {ast} of all) {
    for (const type of [ast, ...membersWithin(ast).unnamed]) {
      if (type.type === 'INTERFACE') {
        type.superTypes.forEach(_ => links.has(_) && linkCopy(_, links.get(_)!, links, declared))
      }
    }
  }
  const providedTypes = new Map<string, ASTWithStandaloneName>()
  for (const {ast} of all) {
    for (const member of membersWithin(ast).named) {
      const name = member.standaloneName
      if (declared.has(member) || links.has(member)) {
        continue
      }
      provided.add(name)
      const other = providedTypes.get(name) ?? member
      providedTypes.set(name, other)
      if (textOf(other, options) !== textOf(member, options)) {
        const files = [other, member].map(_ => JSON.stringify(_.externalOrigin?.file)).join(' and ')
        throw new UserError(
          `${files} have different types with the name "${name}", and in one output there can only be one. Compile to a directory, or without declareExternallyReferenced: false.`,
        )
      }
    }
  }
  // A `tsType` or `formatTypes` that means the built-in type, whose file has no type of that name
  for (const {ast} of all) {
    for (const type of [ast, ...membersWithin(ast).unnamed]) {
      if (type.type === 'CUSTOM_TYPE') {
        const own = mentions.get(type)?.types
        replaceNames(type.params, name => {
          if (BUILT_IN_TYPES.has(name) && !own?.has(name)) {
            provided.add(name)
          }
          return name
        })
      }
    }
  }
  return {declarations, all, links, mentions, fileAliases, sameName, provided}
}

/** Whether a file that is only a `$ref` for its type says more than that for a validator, such as a `maxLength` */
function isNarrower({written}: Module, owner: Declared): boolean {
  const schema = schemaFor(owner.ast, owner.module.written!, owner.ast === owner.module.ast)
  return !(schema instanceof Error) && !isSameSchema(written!.root, schema, written!.linked)
}

/** Types of TypeScript's own that a `tsType` may well be made of */
export const BUILT_IN_TYPES = new Set(
  (
    'AbortSignal Array ArrayBuffer AsyncIterable Awaited BigInt Blob Boolean Buffer Capitalize DataView Date Error ' +
    'Exclude Extract File FormData Function Headers Iterable Iterator Lowercase Map NonNullable Number Object Omit ' +
    'Partial Pick Promise ReadableStream Readonly ReadonlyArray ReadonlyMap ReadonlySet Record RegExp Request Required ' +
    'Response Set String Symbol URL URLSearchParams Uint8Array Uncapitalize Uppercase'
  ).split(' '),
)

/** Links the types within `copy`, which is the same as `original` in another module, to those within that */
function linkCopy(
  copy: AST,
  original: AST,
  links: Collected['links'],
  declared: ReadonlySet<AST>,
  seen = new Set<AST>(),
): void {
  if (seen.has(copy)) {
    return
  }
  seen.add(copy)
  const originals = membersOf(original)
  membersOf(copy).forEach((member, i) => {
    const target = originals[i]
    // (one that is declared here as well has a name of its own, if it isn't merged with the other)
    if (target?.type !== member.type || declared.has(member)) {
      return
    }
    if (hasStandaloneName(member) && hasStandaloneName(target) && !links.has(member)) {
      links.set(member, links.get(target) ?? target)
    }
    linkCopy(member, target, links, declared, seen)
  })
}

/**
 * Leaves out the definitions that interfaces list only to have them declared, unless they are to be. And gives what
 * is written in place of a definition in another file (`common.json#/definitions/Id`) that definition's name.
 *
 * @returns what the `tsType`s mention
 */
function prepare(module: Module, findOwner: ReturnType<typeof declarationFinder>, withUnused: boolean): Mentions {
  const byName = new Map<string, ASTWithStandaloneName>()
  const unusedByName = new Map<string, ASTWithStandaloneName>()
  const custom: {ast: TCustomType; isUsed: boolean}[] = []
  const seen = new Set<AST>()
  const stack: AST[] = [module.ast]
  const unused = [...module.unreachableDefinitions]
  while (stack.length || unused.length) {
    // (last, so that it is known by then what is used)
    const isUsed = stack.length > 0
    const ast = isUsed ? stack.pop()! : unused.pop()!
    if (seen.has(ast)) {
      continue
    }
    seen.add(ast)
    if (ast.type === 'INTERFACE' && !withUnused) {
      ast.params.forEach(_ => _.isUnreachableDefinition && unused.push(_.ast))
      ast.params = ast.params.filter(_ => !_.isUnreachableDefinition)
    }
    membersOf(ast).forEach(_ => (isUsed ? stack : unused).push(_))
    if (!hasStandaloneName(ast)) {
      const owner = findOwner(ast, module)?.ast
      if (owner && generateType(ast, module.options) === generateType(omitStandaloneName(owner), module.options)) {
        ast.standaloneName = owner.standaloneName
      }
    } else {
      const known = isUsed || withUnused ? byName : unusedByName
      if (!known.has(ast.standaloneName)) {
        known.set(ast.standaloneName, ast)
      }
    }
    if (ast.type === 'CUSTOM_TYPE') {
      custom.push({ast, isUsed})
    }
  }
  const mentions: Mentions = new Map()
  for (const {ast, isUsed} of custom) {
    const types: [string, ASTWithStandaloneName][] = []
    replaceNames(ast.params, name => {
      // (the text of an unused definition matters if another file refers to that)
      const type = byName.get(name) ?? (isUsed ? undefined : unusedByName.get(name))
      if (type) {
        types.push([name, type])
      }
      return name
    })
    if (types.length) {
      mentions.set(ast, {module, types: new Map(types)})
    }
  }
  return mentions
}

/** (made when it is needed, as browsers that lack a part of this syntax can use the rest of the library) */
function namesInTypeScript(): RegExp {
  const name = String.raw`[\p{L}\p{N}_$]+`
  // (in `A extends B ? C : D`, `C` is no key)
  const beforeKey = String.raw`(?<=[{;,(]\s*|\.\.\.|\b(?:readonly|get|set)\s+|(?:[^\s?|&:=<>]|(?<!=)>)[^\S\n]*\n\s*)`
  return new RegExp(
    [
      String.raw`"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'`,
      '`((?:\\\\[^]|[^`\\\\])*)`',
      String.raw`${beforeKey}${name}(?=\??\s*:)`,
      String.raw`${name}(?=\??\s*(?:<[^()]*>\s*)?\()`, // (a method)
      String.raw`(?<!\.)\.\s*${name}`, // (the `Name` of `module.Name`)
      `(${name})`,
    ].join('|'),
    'gu',
  )
}

/** Puts what `replaced` gives in place of each name of a type in a piece of TypeScript */
export function replaceNames(text: string, replaced: (name: string) => string): string {
  return text.replace(namesInTypeScript(), (all: string, template: string | undefined, name: string | undefined) => {
    if (template !== undefined) {
      return all.replace(/\$\{([^}]*)\}/g, (_, type: string) => `\${${replaceNames(type, replaced)}}`)
    }
    return name === undefined ? all : replaced(name)
  })
}

/** The types without a name that are written in the declaration of `ast`, and those with one that it mentions */
function membersWithin(ast: AST, mentions?: Mentions): {named: ASTWithStandaloneName[]; unnamed: AST[]} {
  const named = new Set<ASTWithStandaloneName>()
  const unnamed = new Set<AST>()
  const addMentions = (_: AST) => mentions?.get(_ as TCustomType)?.types.forEach(_ => named.add(_))
  const stack: AST[] = []
  const addMembers = (_: AST) => {
    addMentions(_)
    const members = membersOf(_)
    for (let i = members.length - 1; i >= 0; i--) {
      stack.push(members[i])
    }
  }
  addMembers(ast)
  while (stack.length) {
    const member = stack.pop()!
    if (hasStandaloneName(member)) {
      named.add(member)
    } else if (!unnamed.has(member)) {
      unnamed.add(member)
      addMembers(member)
    }
  }
  return {named: [...named], unnamed: [...unnamed]}
}

/** The declaration of `ast`, by which types are compared (their defaults don't count) */
function textOf(ast: ASTWithStandaloneName, options: Options): string {
  const type = ast.ownComment ? {...ast, comment: ast.ownComment.comment} : ast
  const only = {enums: [], interfaces: [], types: []}
  const declaration: Declarations =
    type.type === 'ENUM'
      ? {...only, enums: [[type]]}
      : type.type === 'INTERFACE'
        ? {...only, interfaces: [type]}
        : {...only, types: [type]}
  return generateDeclarations(declaration, options, false).join('\n')
}

/** For each declaration, the one that stands for all that are the same: in name, text, and what they refer to */
function mergeSame(
  all: Declaration[],
  links: Collected['links'],
  mentions: Mentions,
  /** Only with validators */
  written: ReadonlyMap<Declaration, unknown> | undefined,
  {options}: Module,
): Map<ASTWithStandaloneName, Declaration> {
  const numberOf = new Map<AST, number>(all.map(({ast}, i) => [ast, i]))
  const members = all.map(({ast}) => membersWithin(ast, mentions).named.map(_ => numberOf.get(links.get(_) ?? _) ?? -1))
  // Those with the same text are taken for the same, until they turn out to refer to different types
  const texts = all.map(_ => textOf(_.ast, options))
  let {classes, count} = classify(written ? withSchemas(texts, all, written) : texts)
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
  const sameTypes = new SameTypes(links)
  links.forEach((target, copy) => sameTypes.add(copy, target))
  all.forEach(({ast}, i) => sameTypes.add(first.get(classes[i])!.ast, ast))
  sameTypes.leaveOutOthers()
  return new Map(all.map(({ast}, i) => [ast, first.get(classes[i])!]))
}

/**
 * With validators, a type stands for a schema too, so those that allow different values are different: a string with a
 * `pattern`, and one without. A type that has no validator anyway is like the first of those with its text
 */
function withSchemas(texts: string[], all: Declaration[], written: ReadonlyMap<Declaration, unknown>): string[] {
  const known = new Map<string, unknown[]>()
  return texts.map((text, i) => {
    const schema = written.get(all[i])
    const schemas = known.get(text) ?? []
    known.set(text, schemas)
    const {linked} = all[i].module.written!
    if (schema === NoSchema.ofSeveral) {
      return `several ${text}`
    }
    const same = schema instanceof Error ? 0 : schemas.findIndex(_ => isSameSchema(_, schema, linked))
    return `${same < 0 ? schemas.push(schema) - 1 : same} ${text}`
  })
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

/** @param others files whose type is one of `all`: they get a name if that one doesn't keep the name they share */
function nameAll(
  all: Declaration[],
  others: Declaration[],
  kept: ReadonlyMap<ASTWithStandaloneName, Declaration>,
  provided: Set<string>,
  modules: Module[],
  reservedFor: (declaration: Declaration) => Set<string>,
): Map<Declaration, string> {
  const byName = groupBy(all, _ => _.ast.standaloneName)
  const names = new Map<Declaration, string>()
  const rivals: Declaration[] = []
  for (const [name, all] of byName) {
    const group = all.filter(_ => !reservedFor(_).has(name))
    rivals.push(...all.filter(_ => !group.includes(_)))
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
  const renamed = new Set(rivals)
  rivals.push(...others.filter(_ => renamed.has(kept.get(_.ast)!)))
  const taken = new Set([...names.values(), ...provided])
  const labels = rivals.length ? labelFiles(modules) : []
  const labelOf = new Map(modules.map((_, i) => [_, labels[i]]))
  const compareFiles = (a: Declared, b: Declared) =>
    a.module.file < b.module.file ? -1 : a.module.file > b.module.file ? 1 : 0
  for (const rival of rivals.sort(compareFiles)) {
    const {ast, module, isRoot} = rival
    const label = labelOf.get(module)!
    const wanted = isRoot ? nameInFile(ast.standaloneName, module, label) : typeName(`${label} ${ast.standaloneName}`)
    let name = wanted
    for (let i = 1; taken.has(name) || reservedFor(rival).has(name); i++) {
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
function labelFiles(files: Pick<Module, 'extension' | 'place'>[]): string[] {
  const parts = files.map(_ => _.place)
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
        _ => (labels[group[_]] = same.length > 1 ? typeName(`${names[_]}${files[group[_]].extension}`) : names[_]),
      )
    }
  }
  return labels
}

/** (`404` can't be the start of a name, which would be left without it) */
function nameOfPath(path: string): string {
  return typeName(/^[^\p{L}]*\p{N}/u.test(path) ? `_${path}` : path) || typeName(`_${path}`)
}
