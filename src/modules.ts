import type * as nodePath from 'path'
import {SameTypes} from './defaults'
import {findDeclarations, generate, ModuleLinker} from './generator'
import type {Options} from './index'
import {path} from './node'
import {print, Style, toFile} from './layout'
import {DereferencedDocuments, keyOfPath} from './resolver'
import {isPlainObject} from './objects'
import {namesIn} from './items'
import {AST, ASTWithStandaloneName} from './types/AST'
import {importNames, schemaConstant} from './syntax'
import {canImportTypeScript} from './tsconfig'
import type {SchemaSource} from './types/JSONSchema'
import {
  entriesOf,
  Entry,
  Importer,
  nameForImport,
  NoSchema,
  printEntries,
  printValidators as printAlone,
} from './validatorFile'
import {CHECK, findMistakes, findShareable} from './validators'

/** The type by which Ajv knows what a schema checks for: https://ajv.js.org/guide/typescript.html */
const AJV_TYPE = 'JSONSchemaType'

/** One schema file of a set compiled together (`compileFiles`), after every phase up to the generator */
export interface Module {
  /** The file as the user gave it */
  name: string
  /** Absolute path of the schema file */
  file: string
  /** Absolute path the module will be written to; used only to compute import specifiers */
  outputPath: string
  /** Whether it imports `./person.ts` and not `./person.js` */
  importsTypeScript?: boolean
  ast: AST
  unreachableDefinitions: AST[]
  /** Only with the `exportSchema` option */
  exportedSchema?: unknown
  options: Options
  /** The names of all definitions, used or not */
  reservedNames: string[]
  /** Only with the `validators` option. An OpenAPI document `isAlone`: its documents are none of the other modules' */
  written?: DereferencedDocuments & {isAlone: boolean}
}

/** A schema to export, and the name that its type has in the output */
export interface SchemaOfType {
  schema: unknown
  typeName: string
  /** What to call it, without `Schema`, if not like the type */
  name?: string
}

/**
 * The finished output: types and what they import and, with `exportSchema`, the schemas
 *
 * @param types what `generate` returns
 * @param printValidators gets the names of the constants for `schemas` and the import for Ajv, and returns the validators, and the imports if
 * those need others
 */
export function toModule(
  types: string[],
  imports: string[],
  schemas: SchemaOfType[],
  options: Options,
  printValidators: (names: string[], ajvImport: string[]) => {code: string[]; imports?: string[]} = () => ({code: []}),
): string {
  const {bannerComment, exportSchema} = options
  const style = options.style as Style
  const constants: string[] = []
  const ajvImport: string[] = []
  let constantNames: string[] = []
  if (exportSchema) {
    const taken = new Set([...namesIn([bannerComment, ...imports].join('\n')), ...types.flatMap(namesDeclaredIn)])
    const nameLike = (wanted: string) => {
      let name = wanted
      for (let i = 1; taken.has(name); i++) {
        name = `${wanted}${i}`
      }
      taken.add(name)
      return name
    }
    const ajvType = exportSchema === 'ajv' ? nameLike(AJV_TYPE) : undefined
    if (ajvType) {
      const name = ajvType === AJV_TYPE ? ajvType : `${AJV_TYPE} as ${ajvType}`
      ajvImport.push(print(importNames([name], 'ajv', style), style))
    }
    // (first those that are called like their types, which don't depend on what other files there are)
    const names = new Map<SchemaOfType, string>()
    const byType = schemas.filter(_ => _.name === undefined)
    for (const _ of [...byType, ...schemas.filter(_ => _.name !== undefined)]) {
      names.set(_, nameLike(`${_.name ?? _.typeName}Schema`))
    }
    constantNames = schemas.map(_ => names.get(_)!)
    for (const _ of schemas) {
      const {schema, typeName} = _
      const type = ajvType && `${ajvType}<${typeName}>`
      constants.push(print(schemaConstant(names.get(_)!, schema, type, style), style))
    }
  }
  const validators = printValidators(constantNames, ajvImport)
  const header = [bannerComment, ...ajvImport, ...(validators.imports ?? imports)].filter(Boolean).join('\n')
  return toFile([header, ...types, ...validators.code, ...constants], style)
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
  const {entries, shareable} = findValidators(modules, findOwner)
  // (types alone run in Node with either extension, as it leaves out their imports)
  const directories = new Map<string, boolean>()
  for (const module of modules.filter(_ => _.options.validators)) {
    const directory = path.dirname(module.outputPath)
    if (!directories.has(directory)) {
      directories.set(directory, canImportTypeScript(directory))
    }
    module.importsTypeScript = directories.get(directory)
  }
  return modules.map(module => {
    const imports: Imports = new Map()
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
    const text = [module.options.bannerComment, ...renderImports(module, imports), ...body].join('\n')
    return toModule(
      body,
      renderImports(module, imports),
      [{schema: module.exportedSchema, typeName: module.ast.standaloneName!}],
      module.options,
      ([constant], ajvImport) =>
        printValidators(
          module,
          findOwner,
          imports,
          entries.get(module),
          shareable,
          [text, ...ajvImport].join('\n'),
          constant,
        ),
    )
  })
}

/** What a module imports: for each other one, our names for its types, and what it calls those */
type Imports = Map<Module, Map<string, string>>

/** The validators that a module can use from others: for each schema, the one that has it, and its name there */
type Shareable = Map<unknown, {module: Module; name: string}>

function declaredIn(module: Module, findOwner: ReturnType<typeof declarationFinder>): ASTWithStandaloneName[] {
  const imports = (ast: AST) => findOwner(ast, module) !== undefined
  const {enums, interfaces, types} = findDeclarations(module.ast, module.unreachableDefinitions, {imports})
  return [...types, ...interfaces, ...enums.flat()]
}

/**
 * What each module needs a validator for, and which of those it shares: those for the schemas in its own file. All at
 * once, since generating code changes the schemas
 */
function findValidators(
  modules: Module[],
  findOwner: ReturnType<typeof declarationFinder>,
): {entries: ReadonlyMap<Module, Entry[]>; shareable: Shareable} {
  const entries = new Map<Module, Entry[]>()
  let own = modules.flatMap(module => {
    const {ast, name: file, written} = module
    if (!written || written.isAlone) {
      return []
    }
    const all = entriesOf(declaredIn(module, findOwner), written, ast).map((_): Entry => ({..._, file}))
    entries.set(module, all)
    return all
      .filter(({schema}) => isPlainObject(schema) && !(schema instanceof Error))
      .map(entry => ({...entry, module, isRoot: entry.schema === written.root}))
  })
  const linked = own[0]?.module.written!.linked
  const shareable: Shareable = new Map()
  let schemas: ReadonlySet<unknown> = new Set()
  try {
    schemas = linked ? findShareable(own, linked) : schemas
  } catch {
    // A file's main type has to have a validator, and with it all that it uses. Of the others, those with a mistake have none
    const mistakes = findMistakes(own, linked)
    own.forEach(entry => {
      if (mistakes.has(entry) && entry.isRoot) {
        throw mistakes.get(entry)
      }
    })
    for (const {module, name} of own.filter(_ => mistakes.has(_))) {
      entries.get(module)!.find(_ => _.name === name)!.schema = NoSchema.ofUnused
    }
    own = own.filter(_ => !mistakes.has(_))
    schemas = findShareable(own, linked)
  }
  for (const {schema, root, name, module} of own) {
    if (schemas.has(schema) && !shareable.has(schema) && linked.resourceOf(schema)?.document.root === root) {
      shareable.set(schema, {module, name})
    }
  }
  return {entries, shareable}
}

/**
 * The validators of a module. They run those that other modules have. That works for files that import each other in a
 * circle, since nothing is used before a value is checked
 */
function printValidators(
  module: Module,
  findOwner: ReturnType<typeof declarationFinder>,
  types: Imports,
  /** None for an OpenAPI document */
  entries: Entry[] | undefined,
  shareable: Shareable,
  text: string,
  constant: string | undefined,
): {code: string[]; imports?: string[]} {
  const {ast, exportedSchema, options, written} = module
  if (!written) {
    return {code: []}
  }
  const declared = declaredIn(module, findOwner)
  const exported = constant === undefined ? undefined : {name: constant, schema: exportedSchema}
  const typeNames = [...types.values()].flatMap(_ => [..._.keys()])
  if (!entries) {
    return {code: printAlone(declared, written, ast, options, text, exported, typeNames)}
  }
  const own = new Set(entries.map(_ => _.schema))
  const ownNames = declared.map(_ => _.standaloneName)
  const taken = new Set([...ownNames, ...ownNames.map(_ => `check${_}`), ...namesIn(text), ...module.reservedNames])
  if (constant !== undefined) {
    taken.add(constant)
  }
  const names = new Map<unknown, string>()
  const importer: Importer = {
    names: typeNames,
    nameOf(schema) {
      const other = shareable.get(schema)
      if (!other || other.module === module || own.has(schema)) {
        return undefined
      }
      const known = names.get(schema)
      if (known !== undefined) {
        return known
      }
      const isIt = ([, theirs]: [string, string]) => theirs === other.name
      let name = [...(types.get(other.module) ?? [])].find(isIt)?.[0]
      if (name === undefined) {
        name = nameForImport(other.name, taken)
        taken.add(name)
      }
      names.set(schema, name)
      return name
    },
  }
  const code = printEntries(
    entries.map(_ => (_.schema === written.root && _.name === ast.standaloneName ? {..._, exported} : _)),
    written.linked,
    options,
    text,
    declared.map(_ => _.standaloneName),
    undefined,
    importer,
  )
  const used = namesUsed(code.join('\n'))
  const values: Imports = new Map()
  for (const [schema, name] of names) {
    const {module: owner, name: theirs} = shareable.get(schema)!
    if (used.has(name)) {
      values.set(owner, (values.get(owner) ?? new Map<string, string>()).set(name, theirs))
    }
  }
  return {code, imports: renderImports(module, types, values)}
}

/** The names before each call of a validator in another file. (In a string from a schema, the quotes are escaped) */
function namesUsed(code: string): Set<string> {
  // (no regular expression for the whole: that takes long for the long words in some schemas, such as an image)
  const names = new Set<string>()
  for (let end = code.indexOf(CHECK); end >= 0; end = code.indexOf(CHECK, end + 1)) {
    let start = end
    while (/[\p{ID_Continue}$\p{Cs}]/u.test(code[start - 1] ?? '')) {
      start--
    }
    names.add(code.slice(start, end))
  }
  return names
}

/** The names of the types in what `generate` returns */
function namesDeclaredIn(types: string): string[] {
  const declarations = types.matchAll(/^export (?:import|interface|type|(?:const )?enum) ([\p{ID_Continue}$]+)/gmu)
  return [...declarations].map(([, name]) => name)
}

/** A type, and the module that declares it */
export interface Declared {
  ast: ASTWithStandaloneName
  module: Module
}

/** Finds the declaration of a type that `module` refers to, if that is in another module of the set */
export function declarationFinder(modules: Module[]): (ast: AST, module: Module) => Declared | undefined {
  // `Source.file`, as stamped by the resolver, for each module
  const keys = new Map(modules.map(_ => [_, keyOfPath(_.file)]))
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

/** @param values what is also used as a value, or only as one */
function renderImports(module: Module, types: Imports, values: Imports = new Map()): string[] {
  const style = module.options.style as Style
  const {outputPath, importsTypeScript} = module
  const render = (imports: Imports, areTypes: boolean) =>
    [...imports].map(([owner, names]) => {
      const specifier = moduleSpecifier(outputPath, owner.outputPath, path, importsTypeScript)
      return [specifier, names, areTypes] as const
    })
  const onlyTypes: Imports = new Map(
    [...types].map(([owner, names]) => [owner, new Map([...names].filter(([_]) => !values.get(owner)?.has(_)))]),
  )
  return [...render(values, false), ...render(onlyTypes, true)]
    .filter(([, names]) => names.size)
    .sort(([a], [b]) => byKey([a, 0], [b, 0]))
    .map(([specifier, names, areTypes]) => {
      const sorted = [...names]
        .map(([ours, theirs]) => [theirs, ours] as const)
        .sort((a, b) => byKey(a, b) || (a[1] < b[1] ? -1 : 1))
        .map(([theirs, ours]) => (theirs === ours ? ours : `${theirs} as ${ours}`))
      return print(importNames(sorted, specifier, style, areTypes), style)
    })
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
 *
 * @param isTypeScript whether to import `./b.ts` as that, for Node to run it without compiling it
 */
export function moduleSpecifier(
  from: string,
  to: string,
  {relative, dirname, sep}: PathModule = path,
  isTypeScript = false,
): string {
  const relativePath = relative(dirname(from), to).split(sep).join('/')
  const specifier =
    isTypeScript && /(?<!\.d)\.[cm]?ts$/.test(relativePath)
      ? relativePath
      : TS_EXTENSION.test(relativePath)
        ? relativePath.replace(TS_EXTENSION, '.$1js')
        : `${relativePath}.js`
  return specifier.startsWith('../') ? specifier : `./${specifier}`
}
