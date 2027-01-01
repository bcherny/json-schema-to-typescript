import type {Options} from '.'
import {eachEdge} from './names'
import {originsOf} from './externalTypes'
import {BUILT_IN_TYPES, replaceNames} from './oneFile'
import {isPlainObject} from './objects'
import {AST, hasStandaloneName} from './types/AST'

/*
 * Definitions that nothing refers to get types too. They may have mistakes that nobody knew of, or clash with what the
 * rest needs. So without the option `unreachableDefinitions`, those are left out. (Somebody who sets it wants them all)
 */

/** The unused definitions to leave out, by their schemas. Those with an `error` can't be parsed, and the others lead to one */
export type LeftOutDefinitions = Map<unknown, {key: string; error?: unknown}>

/** Who wants to know of definitions that were left out because of a mistake, such as the command line */
export const reports: {listener?: (file: string, keys: string[], mistakes: string[]) => void} = {}

export function report(file: string, leftOut: LeftOutDefinitions): void {
  const all = [...leftOut.values()]
  const mistakes = all.flatMap(({error}) => (error instanceof Error ? error.message : []))
  if (all.length) {
    reports.listener?.(file, [...new Set(all.map(_ => _.key))], [...new Set(mistakes)])
  }
}

/**
 * Adds the definitions that lead to one in `leftOut`. Those can look fine: what they refer to was half parsed by then.
 * (Finding them one by one takes a pass over the whole schema for each)
 */
export function leaveOutReferrers(root: unknown, leftOut: LeftOutDefinitions): void {
  const definitions = new Map<object, string>()
  const referrers = new Map<object, object[]>()
  const seen = new Set<unknown>([root])
  for (const holder of seen as Set<object>) {
    for (const [key, held] of Object.entries(holder)) {
      if (typeof held !== 'object' || held === null) {
        continue
      }
      seen.add(held)
      if (key === '$defs') {
        Object.entries(held).forEach(([name, _]) => isPlainObject(_) && definitions.set(_ as object, name))
      } else {
        addTo(referrers, held, holder)
      }
    }
  }
  // (a map of definitions holds them, and doesn't refer to them)
  const maps = new Set([...seen].map(_ => (_ as {$defs?: unknown}).$defs))
  const found = new Set(leftOut.keys()) as Set<object>
  for (const one of found) {
    referrers.get(one)?.forEach(_ => maps.has(_) || found.add(_))
  }
  for (const one of found) {
    const key = definitions.get(one)
    if (key !== undefined && !leftOut.has(one)) {
      leftOut.set(one, {key})
    }
  }
}

/**
 * Leaves out the definitions whose types have their names already, but would break the output: TypeScript refuses them,
 * or they take a name that means something else there. `definitions` are those that no interface lists.
 *
 * @param file the key of the file, if it is compiled for another that refers to it
 * @returns those of `definitions` that stay
 */
export function leaveOutInvalid(root: AST, definitions: AST[], options: Options, file?: string): AST[] {
  const used = reach([root], eachUse)
  const unused = [...reach([...used, ...definitions], eachEdge)].filter(_ => !used.has(_))
  if (!unused.length) {
    return definitions
  }
  const isTaken = takenNames(root, [...used, ...unused], options)
  const isBad = (ast: AST) =>
    hasStandaloneName(ast) &&
    (isTaken(ast.standaloneName) ||
      // (it would be imported, but the file did without that)
      (!options.declareExternallyReferenced && originsOf(ast).every(_ => _ !== undefined && _.file !== file)))
  const bad = new Set([...unused.filter(isBad), ...endless(unused)])
  const referrers = new Map<AST, AST[]>()
  for (const ast of unused) {
    eachUse(ast, _ => addTo(referrers, _, ast))
  }
  for (const ast of bad) {
    referrers.get(ast)?.forEach(_ => bad.add(_))
  }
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
      const rest = ast.spreadParam
      return rest?.type === 'ARRAY' ? [rest.params] : rest?.type === 'TUPLE' ? rest.params : []
    }
    default:
      return []
  }
}

/** Which names a definition can't have, as the output has them for something else */
function takenNames(root: AST, types: AST[], options: Options): (name: string) => boolean {
  const taken = new Set<string>()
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
  const code = options.bannerComment.replace(/\/\*[^]*?\*\/|\/\/.*/g, '')
  // (not what is in quotes, such as the path of an import)
  code
    .replace(/'[^'\n]*'|"[^"\n]*"/g, '')
    .match(/[\p{ID_Continue}$]+/gu)
    ?.forEach(_ => taken.add(_))
  if (options.exportSchema && hasStandaloneName(root)) {
    taken.add(`${root.standaloneName}Schema`)
  }
  return name => taken.has(name)
}
