import type {Options} from '.'
import {eachEdge} from './names'
import {originsOf} from './externalTypes'
import {namesIn} from './items'
import {BUILT_IN_TYPES, replaceNames} from './oneFile'
import {LeftOut} from './optionValidator'
import {AST, hasStandaloneName} from './types/AST'

/*
 * Definitions that nothing refers to get types too. They may have mistakes that nobody knew of, or clash with what the
 * rest needs. So without the option `unreachableDefinitions`, those are left out. (Somebody who sets it wants them all)
 */

/** What is left out of a file */
export interface LeftOutDefinitions {
  file: string
  /** The definitions that can't be parsed, by their schemas */
  definitions: Map<unknown, {name: string; error: unknown}>
  /** Every schema that can't be parsed, be it a definition or a part of one, and why */
  broken: Map<unknown, unknown>
  /** The names of types that would break the output */
  invalid: string[]
}

export function newLeftOut(file: string): LeftOutDefinitions {
  return {file, definitions: new Map(), broken: new Map(), invalid: []}
}

/** There is none if the caller set the option */
export function leftOutIn(options: Options & {[LeftOut]?: LeftOutDefinitions}): LeftOutDefinitions | undefined {
  return options[LeftOut]
}

/** Who wants to know of definitions that were left out, such as the command line */
export const reports: {listener?: (file: string, names: string[], why: string) => void} = {}

export function report({file, definitions, invalid}: LeftOutDefinitions): void {
  const failed = [...definitions.values()]
  const mistakes = new Set(failed.map(({error}) => (error instanceof Error ? error.message : String(error))))
  if (failed.length) {
    reports.listener?.(
      file,
      failed.map(_ => _.name),
      `a mistake in the schema: ${[...mistakes].join('; ')}`,
    )
  }
  if (invalid.length) {
    const why =
      'their types, or types that they use, have a name that the output needs for something else, or refer to themselves without an end'
    reports.listener?.(file, [...new Set(invalid)], why)
  }
}

/**
 * Leaves out the definitions whose types have their names already, but would break the output: TypeScript refuses them,
 * or they take a name that means something else there. `definitions` are those that no interface lists.
 *
 * @param file the key of the file, if it is compiled for another that refers to it
 * @returns those of `definitions` that stay
 */
export function leaveOutInvalid(
  root: AST,
  definitions: AST[],
  options: Options,
  leftOut: LeftOutDefinitions,
  file?: string,
): AST[] {
  const used = usedBy([root])
  const unused = [...reach([...used, ...definitions], eachEdge)].filter(_ => !used.has(_))
  if (!unused.length) {
    return definitions
  }
  const taken = takenNames(root, used, unused, options)
  const imported = namesImported(options.bannerComment)
  const named = unused.filter(hasStandaloneName)
  const invalid = [...named.filter(_ => taken.has(_.standaloneName)), ...endless(unused)]
  // What has to be imported by hand, or is already: whoever does that knows, so there is nothing to report
  const isExternal = (ast: AST) =>
    !options.declareExternallyReferenced && originsOf(ast).every(_ => _ !== undefined && _.file !== file)
  const bad = new Set<AST>([...invalid, ...named.filter(_ => imported.has(_.standaloneName) || isExternal(_))])
  const referrers = new Map<AST, AST[]>()
  for (const ast of unused) {
    eachUse(ast, _ => addTo(referrers, _, ast))
  }
  const addReferrers = (types: Set<AST>) => types.forEach(ast => referrers.get(ast)?.forEach(_ => types.add(_)))
  addReferrers(bad)
  const isImported = (ast: AST) => hasStandaloneName(ast) && imported.has(ast.standaloneName)
  const reported = new Set<AST>([...invalid, ...named.filter(isImported)])
  addReferrers(reported)
  leftOut.invalid.push(
    ...[...reported]
      .filter(_ => !isImported(_))
      .filter(hasStandaloneName)
      .map(_ => _.standaloneName),
  )
  if (!bad.size) {
    return definitions
  }
  for (const ast of [...used, ...unused]) {
    if (ast.type === 'INTERFACE') {
      ast.params = ast.params.filter(_ => !_.isUnreachableDefinition || !bad.has(_.ast))
    }
  }
  return definitions.filter(_ => !bad.has(_))
}

/** The types that `roots` refer to, without the definitions that they only list */
export function usedBy(roots: AST[]): Set<AST> {
  return reach(roots, eachUse)
}

/** The types that `ast` refers to, without the definitions that it only lists */
function eachUse(ast: AST, visit: (to: AST) => void): void {
  eachEdge(ast, (to, _, param) => param?.isUnreachableDefinition || visit(to))
}

/** All types that `starts` lead to, and `starts` */
function reach(starts: AST[], each: (ast: AST, visit: (to: AST) => void) => void): Set<AST> {
  const found = new Set(starts)
  for (const ast of found) {
    each(ast, _ => found.add(_))
  }
  return found
}

function addTo<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key)
  if (list) {
    list.push(value)
  } else {
    lists.set(key, [value])
  }
}

/**
 * The types that lead to themselves without an object in between, such as `type A = string | A`, or that extend
 * themselves: TypeScript refuses them
 */
function endless(types: AST[]): AST[] {
  const counts = new Map<AST, number>()
  const holders = new Map<AST, AST[]>()
  const isIn = new Set(types)
  for (const ast of types) {
    const needed = neededFirst(ast).filter(_ => isIn.has(_))
    counts.set(ast, needed.length)
    needed.forEach(_ => addTo(holders, _, ast))
  }
  const settled = types.filter(_ => !counts.get(_))
  for (const ast of settled) {
    for (const holder of holders.get(ast) ?? []) {
      counts.set(holder, counts.get(holder)! - 1)
      if (!counts.get(holder)) {
        settled.push(holder)
      }
    }
  }
  return types.filter(_ => counts.get(_)! > 0)
}

/** What TypeScript has to know to know what `ast` is */
function neededFirst(ast: AST): AST[] {
  switch (ast.type) {
    case 'INTERFACE':
      return ast.superTypes
    case 'INTERSECTION':
    case 'UNION':
      return ast.params
    case 'TUPLE': {
      // (`[A, ...A[]]` is fine in an `A`, but `[...A[][]]` isn't)
      const rest = ast.spreadParam && !hasStandaloneName(ast.spreadParam) ? ast.spreadParam : undefined
      return rest?.type === 'ARRAY' ? [rest.params] : rest?.type === 'TUPLE' ? rest.params : []
    }
    default:
      return []
  }
}

/** The names that the output has for something else than one of its types */
function takenNames(root: AST, used: Iterable<AST>, unused: AST[], options: Options): Set<string> {
  const taken = new Set<string>()
  const addNamesIn = (types: Iterable<AST>) => {
    for (const ast of types) {
      if (ast.type === 'CUSTOM_TYPE') {
        replaceNames(ast.params, name => {
          if (BUILT_IN_TYPES.has(name)) {
            taken.add(name)
          }
          return name
        })
      }
    }
  }
  // (any other name in a `tsType` may well be that of the definition)
  addNamesIn([...used, ...unused])
  if (options.exportSchema && hasStandaloneName(root)) {
    taken.add(`${root.standaloneName}Schema`)
  }
  return taken
}

/** The names in the code of a banner, such as `Foo` and `Bar` for `import {Foo, Baz as Bar} from './baz'` */
function namesImported(bannerComment: string): Set<string> {
  const code = (bannerComment || '')
    .replace(/\/\*[^]*?\*\/|\/\/.*/g, '')
    .replace(/'[^'\n]*'|"[^"\n]*"/g, '')
    .replace(/[^\s,{]+\s+as\s/g, '')
  return new Set(namesIn(code))
}
