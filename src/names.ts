import {Options} from '.'
import {AST, ASTWithStandaloneName, hasStandaloneName, membersOf, TEnum, TInterface, TInterfaceParam} from './types/AST'
import {LinkedJSONSchema, NamedByKey, Referenced, SchemaOrigin} from './types/JSONSchema'
import {hasTag, justName, toSafeString} from './utils'
import {basename} from 'path'

/*
 * Which name each exported type gets.
 *
 * The parser notes the name that each schema asks for: what `customName` returns, else its `title`, its
 * `$id`, or its key in `definitions`. `assignNames` then settles all of them at once, knowing every type
 * there is, so that no name depends on the order types are found in, and an edit to a schema doesn't
 * rename the types it has nothing to do with:
 *
 *  1. Types that ask for the same name and are the same become one type.
 *  2. Different types that ask for the same name: the root type has the first claim, then the
 *     definition with that key, then a definition with that title. Every other one is named after the place
 *     it is in: `ServerAddress` for the `Address` of the property `server`, `ConfigServerAddress` if that
 *     isn't enough. If none has a better claim than the rest, none of them gets the plain name: code that
 *     imports it had better stop compiling than find another type there. Definitions that nothing refers to
 *     come last, so that declaring them (`unreachableDefinitions`) changes no other name.
 *     A title is meant as a name, so it comes before the key of a property, which only an `enum` is named after.
 *  3. A number is for types that no name of a place tells apart, such as two members of one `anyOf`.
 *
 * The `title` of a type that is written in a word or two (`string`, `string | null`, `number[]`) is a label
 * rather than a name, and goes in the comment. In `definitions`, such a type is one to share, and has a name.
 */

/** What a name was made from */
export type NameSource = 'customName' | 'title' | '$id' | 'definition' | '$ref' | 'key'

/** What the parser notes on a type for `assignNames` */
export interface Naming {
  source?: NameSource
  title?: string
  /** The key of the schema in `definitions` or `$defs` */
  definitionKey?: string
  /** Where it is, if it is for others to refer to in another file */
  origin?: SchemaOrigin
  /** Whether it is a definition, or that with something beside the `$ref` to it */
  isDefinitionCopy?: boolean
  /** Whether it is written as a property, whatever else refers to it */
  isProperty?: boolean
}

const NO_NAME = 'NoName'

/** The names that definitions ask for, each with the `enum`s among them: see `describeEnum` */
type ReservedNames = ReadonlyMap<string, ReadonlySet<string | undefined>>

/**
 * Built-in type names a generated type must not take, or it shadows the global for the whole
 * file (`export type Symbol = string` -- #386). Such a name gets a number (`Symbol1`). Deliberately
 * short: the built-ins from lib.es5 / lib.es2015 that read as TypeScript's own types in an
 * annotation, minus the ones real-world schemas use as type names on purpose (`Date`, `Error`,
 * `Function`, `String`, `Number`, `Boolean`), which are left as the schema author wrote them.
 */
const RESERVED_TYPE_NAMES = new Set(['Array', 'Map', 'Object', 'Promise', 'RegExp', 'Set', 'Symbol'])

/** `text` as the name of a type; empty if nothing in it can be in one */
export function typeName(text: unknown): string {
  return typeof text === 'string' ? toSafeString(text) : ''
}

/**
 * The name for a root schema that carries none of its own: the file's name (without extension) as an identifier,
 * or a placeholder when nothing of it can be one (stdin, a file called `2024.json`).
 */
export function rootNameFromFile(fileName: string): string {
  return typeName(basename(fileName)) || NO_NAME
}

/** The name that a schema asks for, if any, and where it is from */
export function nameOf(
  schema: LinkedJSONSchema,
  definitionKey: string | undefined,
  options: Options,
): {name: string; source: NameSource} | undefined {
  const defaults: [NameSource, unknown][] = [
    ['title', schema.title],
    // (the normalizer gives the target of a `$ref` an `$id` after it, and some an `$id` after their key)
    [schema[Referenced]?.isId ? '$ref' : schema[NamedByKey] ? 'key' : '$id', schema.$id],
    ['definition', definitionKey],
  ]
  const custom = options.customName?.(schema, definitionKey)
  // It may well return one of the others, which then is no more than that
  // (but a title that it returns is to be a name, also for a `string`)
  const source = defaults.find(([from, wish]) => wish === custom && from !== 'title')?.[0] ?? 'customName'
  for (const [from, wish] of [[source, custom] as const, ...defaults]) {
    const name = typeName(wish)
    if (name) {
      return {name, source: from}
    }
  }
  return undefined
}

/** A place that refers to a type */
interface Edge {
  to: AST
  redirect(to: AST): void
  /** The property that it is in, if any */
  key?: string
  /** Its position among the ones of the same type */
  index: number
  param?: TInterfaceParam
  /** Whether it is one of the `patternProperties`, which `params` has too */
  isPattern?: boolean
}

function edgesOf(ast: AST): Edge[] {
  switch (ast.type) {
    case 'ARRAY':
      return [{to: ast.params, redirect: to => (ast.params = to), index: 0}]
    case 'INTERFACE':
      return [
        ...ast.params.map((param, index): Edge => ({
          to: param.ast,
          redirect: to => (param.ast = to),
          key: param.isIndexSignature || param.isPatternProperty ? undefined : param.keyName,
          index,
          param,
        })),
        ...listEdges(ast.superTypes as AST[]),
        ...(ast.patternProperties ?? []).map((pattern, index): Edge => ({
          to: pattern.ast,
          redirect: to => (pattern.ast = to),
          index,
          isPattern: true,
        })),
      ]
    case 'INTERSECTION':
    case 'UNION':
      return listEdges(ast.params)
    case 'TUPLE':
      return [
        ...listEdges(ast.params),
        ...(ast.spreadParam
          ? [{to: ast.spreadParam, redirect: (to: AST) => (ast.spreadParam = to), index: ast.params.length}]
          : []),
      ]
    default:
      return []
  }
}

function listEdges(list: AST[]): Edge[] {
  return list.map((to, index) => ({to, redirect: _ => (list[index] = _), index}))
}

/** Whether it refers to the type, rather than lists a definition to be declared */
function isUse(edge: Edge): boolean {
  return !edge.param?.isUnreachableDefinition
}

/** Every type that `roots` lead to, themselves included, each once */
function reachableFrom(roots: AST[], next = membersOf): AST[] {
  const found = new Set<AST>()
  const stack = [...roots]
  while (stack.length) {
    const ast = stack.pop()!
    if (!found.has(ast)) {
      found.add(ast)
      for (const member of next(ast)) {
        if (!found.has(member)) {
          stack.push(member)
        }
      }
    }
  }
  return [...found]
}

/**
 * Gives every type that `root` and `definitions` lead to its final name, in place.
 *
 * @param reserved the names of all definitions of the document, used or not: no type is named after its place, or
 * after the key of a property, by one. (Except an `enum` that is the same as the definition: see `definitionNames`)
 * @param isSet whether several files are compiled together, so that each has an `enum` of its own for others to import
 * @returns `definitions`, those that turned out to be the same type as another replaced by it
 */
export function assignNames(root: AST, definitions: AST[], reserved: ReservedNames, isSet: boolean): AST[] {
  const roots = [root, ...definitions]
  const found = reachableFrom(roots)
  nameDefinitions(found)
  labelPlainTypes(root, found)
  const merged = mergeSameTypes(root, roots, found, isSet)
  const types = reachableFrom(merged)
  const used = findUsed(root)
  const places = findPlaces(root, types, used)
  const [first, last] = [true, false].map(_ => types.filter(hasStandaloneName).filter(ast => used.has(ast) === _))
  const taken = new Set<string>()
  settleClaims(root, first, places, taken, reserved)
  settleClaims(root, last, places, taken, reserved)
  for (const type of types) {
    if (type.type === 'INTERFACE') {
      mentionPatterns(type, places)
    }
  }
  return merged.slice(1)
}

/** The types that `root` refers to */
function findUsed(root: AST): Set<AST> {
  return new Set(reachableFrom([root], usedBy))
}

/** The types that `ast` refers to, without definitions that it just lists */
function usedBy(ast: AST): AST[] {
  return ast.type === 'INTERFACE' && ast.params.some(_ => _.isUnreachableDefinition)
    ? edgesOf(ast)
        .filter(_ => isUse(_) && !_.isPattern)
        .map(_ => _.to)
    : membersOf(ast)
}

/** A definition is there to be declared, even if its key can't be a name (`404`) */
function nameDefinitions(types: AST[]): void {
  for (const ast of types) {
    const {definitionKey} = ast.naming ?? {}
    if (definitionKey !== undefined && !hasStandaloneName(ast)) {
      ast.standaloneName = typeName(`_${definitionKey}`) || NO_NAME
    }
  }
}

////////////////////////////////////////////     titles that are labels

function labelPlainTypes(root: AST, types: AST[]): void {
  // (whether a type is used by definitions that nothing refers to makes no difference to its name)
  const used = findUsed(root)
  const labelable = new Set([...findLabelable(types)].filter(_ => !used.has(_)))
  findLabelable([...used]).forEach(_ => labelable.add(_))
  // (whether an array is plain turns on whether its items have a name, so that is settled for all of them first)
  const labels = types.filter(ast => {
    const {source, title} = ast.naming ?? {}
    return (
      ast !== root &&
      title !== undefined &&
      (ast.standaloneName === undefined ||
        (source === 'title' &&
          !isDefinition(ast) &&
          !ast.naming!.isDefinitionCopy &&
          labelable.has(ast) &&
          isPlain(ast, labelable)))
    )
  })
  for (const ast of labels) {
    delete ast.standaloneName
    const title = ast.naming!.title!.trim()
    const comment: unknown = ast.comment
    // `First Name` says nothing that the property `firstName` doesn't
    if (!title || lettersOf(title) === lettersOf(ast.keyName ?? '') || comment === title) {
      continue
    }
    if (comment === undefined || typeof comment === 'string') {
      ast.comment = comment ? `${title}\n\n${comment}` : title
    }
  }
}

/**
 * The types whose comment is printed wherever they are: that of a property goes above it, and that of an array's
 * items above the property that has the array. There is no such place in a union, say.
 */
function findLabelable(types: AST[]): Set<AST> {
  const elsewhere = new Set<AST>()
  const inProperties = new Set<AST>()
  const lists: AST[] = []
  for (const type of types) {
    if (type.type === 'ARRAY' || (type.type === 'TUPLE' && new Set(membersOf(type)).size === 1)) {
      lists.push(type)
    } else {
      for (const edge of edgesOf(type)) {
        if (isPrinted(edge)) {
          inProperties.add(edge.to)
        } else if (!edge.param && !edge.isPattern) {
          elsewhere.add(edge.to)
        }
      }
    }
  }
  const isInProperties = (ast: AST) => inProperties.has(ast) && !elsewhere.has(ast)
  // (the items of an array of arrays have no such place either)
  lists.forEach(
    list => list !== membersOf(list)[0] && lists.includes(membersOf(list)[0]) && elsewhere.add(membersOf(list)[0]),
  )
  const inLists = groupBy(lists, _ => membersOf(_)[0])
  return new Set(
    types.filter(
      ast =>
        !elsewhere.has(ast) &&
        (!inLists.has(ast) || isItemsComment(ast)) &&
        (inProperties.has(ast) || inLists.has(ast)) &&
        (inLists.get(ast) ?? []).every(list => isDefinition(list) || isInProperties(list)),
    ),
  )
}

/** Whether the title and comment of an array's items can be told in the comment of the array: see `getItemsComment` */
function isItemsComment({comment, deprecated, naming}: AST): boolean {
  return !deprecated && ![naming?.title, comment].some(_ => typeof _ === 'string' && hasTag(_))
}

/** Whether it is a property (or index signature) that is printed, with the comment of its type */
function isPrinted({param}: Edge): boolean {
  return param !== undefined && !param.isPatternProperty && !param.isUnreachableDefinition
}

/** Whether it is a definition, of this file or another: written to be referred to, by a name */
function isDefinition(ast: AST): boolean {
  return ast.naming?.definitionKey !== undefined || ast.naming?.origin !== undefined
}

function groupBy<T, K>(items: T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) {
      group.push(item)
    } else {
      groups.set(key, [item])
    }
  }
  return groups
}

function lettersOf(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

/** Whether a type is a keyword (or a constant), or an array or union of nothing but those: what is written out as easily as a name for it */
function isPlain(ast: AST, labelable: Set<AST>, isMember = false, seen = new Set<AST>()): boolean {
  if (seen.has(ast)) {
    return false
  }
  // the title of a member may be a label too; any other name stays
  if (
    isMember &&
    hasStandaloneName(ast) &&
    (ast.naming?.source !== 'title' || isDefinition(ast) || !labelable.has(ast))
  ) {
    return false
  }
  const within = new Set(seen).add(ast)
  const isPlainMember = (_: AST) => !isConstant(_) && isPlain(_, labelable, true, within)
  switch (ast.type) {
    case 'ENUM':
    case 'INTERFACE':
    case 'INTERSECTION':
      return false
    case 'ARRAY':
      return isPlainMember(ast.params)
    case 'TUPLE': {
      // (written out, `maxItems: 3` is a union of four)
      if (ast.maxItems !== undefined || ast.params.length > 2) {
        return false
      }
      // a list with a least or greatest length, rather than one with a type for each position
      const items = new Set(ast.spreadParam ? [...ast.params, ast.spreadParam] : ast.params)
      return items.size === 1 && isPlainMember([...items][0])
    }
    case 'UNION':
      return isConstant(ast) || ast.params.every(isPlainMember)
    case 'CUSTOM_TYPE':
      return /^[\w$.]+(\[\])*$/.test(ast.params)
    default:
      return true
  }
}

/** A `const`, which is an `enum` of one by now */
function isConstant(ast: AST): boolean {
  return ast.type === 'LITERAL' || (ast.type === 'UNION' && ast.params.length === 1 && ast.params[0].type === 'LITERAL')
}

////////////////////////////////////////////     types that are the same

/** Replaces types that ask for the same name and are the same by one of them. Returns what `roots` became. */
function mergeSameTypes(root: AST, roots: AST[], types: AST[], isSet: boolean): AST[] {
  const namesakes = groupBy(types.filter(hasStandaloneName), _ => _.standaloneName)
  if ([...namesakes.values()].every(_ => _.length === 1)) {
    return roots
  }

  const compared = compareTypes(types, isSet)
  /**
   * Types that are the same, but won't get the name they ask for: each is named after its place, so there is one for
   * each place, or a new one would take the others' name. (What just has a `$ref` to one is no place of its own.)
   */
  const byPlace = (all: ASTWithStandaloneName[]): ASTWithStandaloneName[][] => {
    if (all.some(_ => _ === root || isDefinition(_))) {
      return [all]
    }
    const written = [
      ...groupBy(
        all.filter(_ => !places.get(_)!.isByReference),
        _ => pathOf(places.get(_)!),
      ).values(),
    ]
    const others = all.filter(_ => places.get(_)!.isByReference)
    if (!written.length) {
      return [others]
    }
    written.sort((a, b) => comparePlaces(places.get(a[0])!, places.get(b[0])!))
    return [[...written[0], ...others], ...written.slice(1)]
  }
  // (what is deprecated where no comment can say so has a declaration for that)
  const sameAs = (ast: AST) => `${ast.deprecated && uncommentable.has(ast) ? ast.deprecated : ''}${compared(ast)}`
  const used = findUsed(root)
  const places = findPlaces(root, types, used)
  const edges = types.flatMap(edgesOf)
  const uncommentable = findUncommentable(edges)
  roots.filter(_ => _.comment !== undefined).forEach(_ => uncommentable.add(_))
  const replacements = new Map<AST, AST>()
  const comments = new Map<AST, Pick<AST, 'comment' | 'deprecated'>>()
  for (const group of namesakes.values()) {
    // A definition that nothing refers to stays one of its own if the same type in use won't get the name
    const best = Math.min(...group.filter(_ => used.has(_)).map(_ => rankOf(_, root)))
    const winners = group.filter(_ => used.has(_) && rankOf(_, root) === best)
    const sets = [...groupBy(group, sameAs).values()].flatMap(all =>
      winners.every(_ => all.includes(_))
        ? [all]
        : [...byPlace(all.filter(_ => used.has(_))), all.filter(_ => !used.has(_))],
    )
    for (const all of sets) {
      if (all.length < 2) {
        continue
      }
      const areUsed = all.some(_ => used.has(_))
      const same = all.filter(_ => used.has(_) === areUsed)
      same.sort((a, b) => comparePlaces(places.get(a)!, places.get(b)!))
      const [kept] = same
      const sources = all.flatMap(_ => _.source ?? [])
      // What this file defines is declared here, even if it only uses the same type of another file
      const own = all.find(_ => _ !== kept && isOwnDefinition(_.naming ?? {}))
      if (own && !isOwnDefinition(kept.naming ?? {})) {
        kept.source = own.source
      }
      keepDefinitions(kept, all)
      kept.mergedSources = sources
      kept.mergedOrigins = [...new Set(all.map(_ => _.externalOrigin))]
      all.filter(_ => _ !== kept).forEach(_ => replacements.set(_, kept))
      // Each may describe the property it is in, rather than the type
      if (all.some(_ => _.comment !== kept.comment || _.deprecated !== kept.deprecated)) {
        const isDefined = kept === root || isDefinition(kept)
        const shared = isDefined ? kept.comment : undefined
        const [first, ...others] = new Set(all.map(_ => _.deprecated))
        const areDeprecated = all.every(_ => _.deprecated) && (others.length ? true : first)
        for (const {comment, deprecated, ast} of all.map(ast => ({...ast, ast}))) {
          comments.set(ast, {
            comment: comment === shared ? undefined : comment,
            deprecated: deprecated && deprecated !== areDeprecated ? deprecated : undefined,
          })
        }
        kept.comment = joinComments([
          shared,
          ...[...same, ...all.filter(_ => !same.includes(_))].filter(_ => uncommentable.has(_)).map(_ => _.comment),
        ])
        kept.deprecated = areDeprecated || undefined
      }
    }
  }
  if (!replacements.size) {
    return roots
  }
  const replaced = (ast: AST) => replacements.get(ast) ?? ast
  for (const edge of edges) {
    const comment = comments.get(edge.to)
    if (comment && edge.param) {
      Object.assign(edge.param, comment)
    }
    if (replacements.has(edge.to)) {
      edge.redirect(replaced(edge.to))
    }
  }
  return [...new Set(roots.map(replaced))]
}

/** Lists the definitions in `types`, which are the same type otherwise, in `kept`, to be declared */
function keepDefinitions(kept: AST, types: AST[]): void {
  const interfacesIn = (type: AST) =>
    // (another type with a name keeps its own)
    reachableFrom([type], _ => usedBy(_).filter(member => !hasStandaloneName(member))).filter(
      (_): _ is TInterface => _.type === 'INTERFACE',
    )
  const listed = types
    .filter(_ => _ !== kept)
    .flatMap(interfacesIn)
    .flatMap(_ => _.params.filter(param => param.isUnreachableDefinition))
  if (listed.length) {
    const [holder] = interfacesIn(kept)
    holder.params.push(...new Set(listed.filter(_ => !holder.params.includes(_))))
  }
}

/** The types with a comment that not every place they are in has room for, as a property does: items of an array, members of a union */
function findUncommentable(edges: Edge[]): Set<AST> {
  const shown = new Set(edges.filter(isPrinted).map(_ => _.to))
  return new Set(
    edges
      .filter(_ => (_.isPattern || _.param ? !shown.has(_.to) : true))
      .map(_ => _.to)
      .filter(_ => _.comment !== undefined || _.deprecated),
  )
}

function joinComments(all: unknown[]): string | undefined {
  const comments = all.filter(_ => _ !== undefined)
  // (one that isn't a string is an error, once it is printed)
  const invalid = comments.find(_ => typeof _ !== 'string') as string | undefined
  return invalid ?? ([...new Set(comments)].join('\n\n') || undefined)
}

/**
 * Tells which types are the same: what this returns for them is equal. The comment on the type itself
 * doesn't count, those within it do.
 */
function compareTypes(types: AST[], isSet: boolean): (ast: AST) => string {
  const indexes = new Map(types.map((_, i) => [_, i]))
  const members = types.map(_ => usedBy(_).map(member => indexes.get(member)!))
  const descriptions = types.map(
    _ => `${describe(_, isSet)}${_.comment === undefined ? '' : JSON.stringify(_.comment)}${_.deprecated}`,
  )
  const classes: number[] = []
  const ofMembers = (type: number) => members[type].map(_ => classes[_]).join()

  // From the bottom up: a type is known by what it says and the types it refers to, once those are
  const referrers: number[][] = types.map(() => [])
  members.forEach((list, type) => list.forEach(_ => referrers[_].push(type)))
  const unknown = members.map(_ => _.length)
  const known = new Map<string, number>()
  const ready = [...types.keys()].filter(_ => unknown[_] === 0)
  for (const type of ready) {
    classes[type] = intern(known, `${descriptions[type]}:${ofMembers(type)}`)
    for (const referrer of referrers[type]) {
      if (--unknown[referrer] === 0) {
        ready.push(referrer)
      }
    }
  }

  // What is left leads to a type that refers to itself. Take those that say the same for the same, and tell
  // apart the ones that refer to different types, until that finds no more
  const cyclic = [...types.keys()].filter(_ => classes[_] === undefined)
  const classify = (describe: (type: number) => string): number => {
    const found = new Map<string, number>()
    const next = cyclic.map(_ => -1 - intern(found, describe(_)))
    cyclic.forEach((type, i) => (classes[type] = next[i]))
    return found.size
  }
  let before = 0
  let count = classify(_ => descriptions[_])
  while (count > before) {
    before = count
    count = classify(_ => `${classes[_]}:${ofMembers(_)}`)
  }

  return ast => `${describe(ast, isSet)}:${ofMembers(indexes.get(ast)!)}`
}

/** The number of `text` in `numbers`, a new one if it has none */
function intern(numbers: Map<string, number>, text: string): number {
  let number = numbers.get(text)
  if (number === undefined) {
    number = numbers.size
    numbers.set(text, number)
  }
  return number
}

/** What a type says itself, without its comment and the types it refers to */
function describe(ast: AST, isSet: boolean): string {
  const {type, standaloneName} = ast
  switch (ast.type) {
    case 'ARRAY':
      return JSON.stringify([type, standaloneName, ast.isReadOnly])
    case 'CUSTOM_TYPE':
    case 'LITERAL':
      return JSON.stringify([type, standaloneName, ast.params])
    case 'ENUM':
      // (TypeScript takes no `enum` for another, and one of another file may be imported from there)
      return JSON.stringify([type, standaloneName, membersOfEnum(ast), isSet ? ast.source?.file : undefined])
    case 'INTERFACE':
      return JSON.stringify([
        type,
        standaloneName,
        ast.params.filter(_ => !_.isUnreachableDefinition).map(({ast: _, isReference, ...rest}) => rest),
        ast.superTypes.length,
        ast.patternProperties?.map(_ => _.pattern),
      ])
    case 'TUPLE':
      return JSON.stringify([
        type,
        standaloneName,
        ast.isReadOnly,
        ast.minItems,
        ast.maxItems,
        ast.spreadParam !== undefined,
      ])
    default:
      return `${type} ${standaloneName}`
  }
}

/** What the members of an `enum` are called, and what they are */
export function describeEnum(members: [string, unknown][]): string {
  return JSON.stringify(members)
}

function membersOfEnum(ast: TEnum): string {
  return describeEnum(ast.params.map(_ => [_.keyName, (_.ast as {params?: unknown}).params]))
}

////////////////////////////////////////////     places

/** Where a type is: below the root or a definition, which have no `parent`, or below the closest type to one that refers to it */
interface Place {
  ast: AST
  parent?: Place
  depth: number
  key?: string
  index: number
  /** Whether only a `$ref` leads there from the root or a definition */
  isByReference?: boolean
}

/** Types that are `used` are where they are used, whatever else is declared */
function findPlaces(root: AST, types: AST[], used: Set<AST>): Map<AST, Place> {
  const places = new Map<AST, Place>()
  const definitions = types.filter(_ => _ !== root && isDefinition(_))
  definitions.sort((a, b) => compareText(definitionId(a), definitionId(b)))
  const [first, last] = [true, false].map(_ => definitions.filter(ast => used.has(ast) === _))
  // First where types are written, so that one more `$ref` to a type doesn't move it
  addPlaces(places, [root, ...first], _ => isUse(_) && !isReference(_))
  addPlaces(places, undefined, isUse)
  addPlaces(places, last, () => true)
  // (what is left is in a list of definitions, such as those of `patternProperties`)
  addPlaces(
    places,
    types.filter(_ => !places.has(_) && hasStandaloneName(_)),
    () => true,
  )
  addPlaces(
    places,
    types.filter(_ => !places.has(_)),
    () => true,
  )
  return places
}

/** Whether the type is written somewhere else */
function isReference({param, to}: Edge): boolean {
  return param && !param.isIndexSignature ? param.isReference === true : to.naming?.isProperty === true
}

/** @param starts without this, it goes on from all `places` there are */
function addPlaces(places: Map<AST, Place>, starts: AST[] | undefined, isWay: (edge: Edge) => boolean): void {
  const isByReference = !starts
  let level: Place[] = starts ? starts.map((ast, i) => ({ast, depth: 0, index: places.size + i})) : [...places.values()]
  level.forEach(_ => places.set(_.ast, _))
  // Level by level, so that the first place found for a type is the closest; of two as close, the first by name
  while (level.length) {
    const next = new Map<AST, Place>()
    for (const parent of level) {
      for (const edge of edgesOf(parent.ast)) {
        const {to: ast, key, index} = edge
        if (places.has(ast) || !isWay(edge)) {
          continue
        }
        const place: Place = {ast, parent, depth: parent.depth + 1, key, index, isByReference}
        const other = next.get(ast)
        if (!other || comparePlaces(place, other) < 0) {
          next.set(ast, place)
        }
      }
    }
    next.forEach((place, ast) => places.set(ast, place))
    level = [...next.values()]
  }
}

/** Whether it is one of the `definitions` at the top of the document being compiled */
function isOwnDefinition({definitionKey, origin}: Naming): boolean {
  return definitionKey !== undefined && origin?.file === undefined
}

function definitionId(ast: AST): string {
  const {definitionKey, origin} = ast.naming ?? {}
  return definitionKey !== undefined && origin?.file === undefined
    ? `0${definitionKey}`
    : `1${[origin?.key, ...(origin?.within ?? []), origin?.file, ...(origin?.groups ?? [])].join('\0')}`
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** By property names rather than their order, which is only for places that have the same ones */
function comparePlaces(a: Place, b: Place): number {
  return (
    Number(a.isByReference ?? false) - Number(b.isByReference ?? false) ||
    a.depth - b.depth ||
    compareText(pathOf(a), pathOf(b)) ||
    compareIndexes(a, b)
  )
}

function pathOf(place: Place): string {
  return place.parent ? `${pathOf(place.parent)}\0${place.key ?? ''}` : place.index ? definitionId(place.ast) : ''
}

function compareIndexes(a: Place, b: Place): number {
  return (a.parent && b.parent && a.parent !== b.parent ? compareIndexes(a.parent, b.parent) : 0) || a.index - b.index
}

/** The names that a type could have by its place: `Address`, `ServerAddress`, `ConfigServerAddress`... */
function namesByPlace(ast: ASTWithStandaloneName, place: Place): string[] {
  let name = ast.standaloneName
  const names = [name, ...ownNames(ast)]
  // For when that is no different from another: `HomeAddress` is the `Address` of `home` and of `homeAddress`
  const others: string[] = []
  for (let at = place; at.parent; at = at.parent) {
    const parent = at.parent.ast
    const key = partOfName(at.key ?? '')
    const within = joinNames(key, name)
    if (key && !others.length) {
      others.push(within === key + name ? key : key + name)
    }
    name = hasStandaloneName(parent) ? joinNames(parent.standaloneName, within) : within
    names.push(within, name, ...ownNames(parent).map(_ => joinNames(_, within)))
  }
  return [...new Set([...names, ...others].map(startLikeName))]
}

/** `text` as it is within a name, where digits can come first: `404`, `2Fa` */
function partOfName(text: string): string {
  return toSafeString(`x${/^\s*\d/.test(text) ? '' : ' '}${text}`).slice(1)
}

function startLikeName(part: string): string {
  return /^\d/.test(part) ? `_${part}` : part
}

/**
 * What tells a definition apart from its namesakes: its key, what it is in, and the file it is from. The folders
 * count too, as in `v1/common.json` and `v2/common.json`: `CommonAddress`, `CommonV1Address`. Last is what lists
 * it: `ResponsesError` for one in `components.responses`.
 */
function ownNames(ast: AST): string[] {
  const {definitionKey, origin, source} = ast.naming ?? {}
  // (what `customName` returns stays in the name)
  const withCustom = (name: string) =>
    name && source === 'customName' ? joinNames(name, ast.standaloneName ?? '') : name
  const key = withCustom(typeName(isOwnDefinition(ast.naming ?? {}) ? definitionKey : origin?.key))
  const part = withCustom(partOfName(origin?.key ?? ''))
  const names = [key, key && startLikeName(part)]
  const own = key || ast.standaloneName || part
  if (origin && own) {
    const addWith = (prefix: string) => names.push(joinNames(toSafeString(prefix), own))
    let prefix = ''
    for (const holder of [...origin.within].reverse()) {
      prefix = `${holder} ${prefix}`
      addWith(prefix)
    }
    if (origin.file !== undefined) {
      const [, folders, file] = /^(?:\w+:\/\/)?(?:(.*)[\\/])?([^\\/]*)$/.exec(origin.file) ?? []
      prefix = justName(file)
      for (const folder of ['', ...(folders ?? '').split(/[\\/]/).reverse()]) {
        prefix = `${prefix} ${folder}`
        addWith(prefix)
      }
    }
    prefix = ''
    for (const group of [...(origin.groups ?? [])].reverse()) {
      prefix = `${group} ${prefix}`
      addWith(prefix)
    }
  }
  return names.filter(Boolean)
}

/** `Server` + `Address` = `ServerAddress`, but `HomeAddress` + `Address` = `HomeAddress` */
function joinNames(prefix: string, name: string): string {
  if (startsWithWord(name, prefix)) {
    return name
  }
  const rest = prefix.length - name.length
  return rest >= 0 && prefix.slice(rest) === name ? prefix : prefix + name
}

function startsWithWord(name: string, word: string): boolean {
  return name.startsWith(word) && !/^\p{Ll}/u.test(name.slice(word.length))
}

////////////////////////////////////////////     claims

interface Claim {
  ast: ASTWithStandaloneName
  place: Place
  /** From best to worst; just the first until another type claims that too */
  names: string[]
  /** Which of `names` it is after; past the last one, it needs a number */
  at: number
  /** How good its claim to the first of `names` is: lower is better */
  rank: number
}

const BY_KEY = 6
const BY_PLACE = 7

function rankOf(ast: ASTWithStandaloneName, root: AST): number {
  const {isDefinitionCopy, origin, source} = ast.naming ?? {}
  if (ast === root) {
    return 0
  }
  const byOwnKey = rankByOwnKey(ast, ast.standaloneName)
  if (byOwnKey !== undefined) {
    return byOwnKey
  }
  if (isOwnDefinition(ast.naming ?? {})) {
    return 2
  }
  if (origin !== undefined) {
    return origin.file !== undefined ? 4 : 3
  }
  return source === 'key' || (source === '$ref' && !isDefinitionCopy) ? BY_KEY : 5
}

/** How good a claim a definition has to `name` if that is its key, whether or not it asked for its title first */
function rankByOwnKey({naming}: AST, name: string): number | undefined {
  const {definitionKey, origin} = naming ?? {}
  if (isOwnDefinition(naming ?? {})) {
    return typeName(definitionKey) === name ? 1 : undefined
  }
  return origin && typeName(origin.key) === name ? (origin.file !== undefined ? 4 : 2) : undefined
}

/** @param taken names that others have; those given here are added */
function settleClaims(
  root: AST,
  types: ASTWithStandaloneName[],
  places: Map<AST, Place>,
  taken: Set<string>,
  reserved: ReservedNames,
): void {
  const claims = types.map((ast): Claim => {
    const place = places.get(ast)!
    return {ast, place, names: [ast.standaloneName], at: 0, rank: rankOf(ast, root)}
  })

  /** Names that more than one type had the same claim to, and so none of them has */
  const given = new Map<string, Claim>()
  const contested = new Set<string>()
  const numbered: Claim[] = []
  let open = claims
  while (open.length) {
    const claimed = groupBy([...given.values(), ...open], _ => _.names[_.at])
    given.clear()
    open = []
    for (const [name, claimants] of claimed) {
      const isTaken = taken.has(name)
      // A definition may yet come to use, or be declared
      const isAllowed = ({ast, at, rank}: Claim) =>
        (at === 0 && rank !== BY_KEY) ||
        !reserved.has(name) ||
        typeName(ast.naming?.definitionKey) === name ||
        (at === 0 && ast.type === 'ENUM' && reserved.get(name)!.has(membersOfEnum(ast)))
      if (claimants.length > 1 || contested.has(name) || isTaken || !claimants.every(isAllowed)) {
        claimants.filter(_ => _.at === 0).forEach(_ => (_.names = namesByPlace(_.ast, _.place)))
      }
      const rank = (_: Claim) => (_.at === 0 ? _.rank : (rankByOwnKey(_.ast, name) ?? BY_PLACE))
      const best = Math.min(...claimants.filter(isAllowed).map(rank))
      const holders = claimants.filter(_ => isAllowed(_) && rank(_) === best)
      // Nothing tells them apart (`foo-bar` and `fooBar` in `definitions`, members of one union): one has it, the rest get a number
      const areAlike = holders.every(_ => namesLeft(_) === namesLeft(holders[0]))
      const holder =
        isTaken || (best === BY_PLACE && contested.has(name))
          ? undefined
          : (holders.find(_ => isOwnDefinition(_.ast.naming ?? {}) && _.ast.naming!.definitionKey === name) ??
            (areAlike && holders.length ? first(holders) : undefined))
      if (holder) {
        given.set(name, holder)
      } else if (holders.length) {
        contested.add(name)
      }
      for (const claim of claimants) {
        if (claim === holder) {
          continue
        }
        if ((areAlike && !isTaken && holders.includes(claim)) || claim.at === claim.names.length - 1) {
          numbered.push(claim)
        } else {
          claim.at++
          open.push(claim)
        }
      }
    }
  }

  given.forEach((claim, name) => {
    if (RESERVED_TYPE_NAMES.has(name)) {
      numbered.push(claim)
    } else {
      claim.ast.standaloneName = name
      taken.add(name)
    }
  })
  numbered.sort((a, b) => comparePlaces(a.place, b.place))
  const lastNumbers = new Map<string, number>()
  for (const {ast, names, at} of numbered) {
    let number = lastNumbers.get(names[at]) ?? 0
    do {
      number++
    } while ([taken, contested, reserved].some(_ => _.has(names[at] + number)))
    lastNumbers.set(names[at], number)
    ast.standaloneName = names[at] + number
    taken.add(ast.standaloneName)
  }
}

function first(claims: Claim[]): Claim {
  return claims.reduce((a, b) => (comparePlaces(a.place, b.place) <= 0 ? a : b))
}

function namesLeft({names, at}: Claim): string {
  return names.slice(at).join()
}

////////////////////////////////////////////     comments with names in them

/** Where TypeScript can't say which keys a type is for, the types of `patternProperties` say it in their comments */
function mentionPatterns(ast: TInterface, places: Map<AST, Place>): void {
  if (!ast.patternProperties) {
    return
  }
  let holder = places.get(ast)!
  while (!hasStandaloneName(holder.ast) && holder.parent) {
    holder = holder.parent
  }
  for (const {ast: member, pattern, isInKeyType} of ast.patternProperties) {
    if (isInKeyType) {
      continue
    }
    const by = hasStandaloneName(holder.ast) ? ` by \`${holder.ast.standaloneName}\`'s JSON-Schema definition\n` : ' '
    const comment = `This interface was referenced${by}via the \`patternProperty\` "${pattern.replace(/\*\//g, '*\\/')}".`
    member.comment = member.comment ? `${member.comment}\n\n${comment}` : comment
  }
  // Those with a name have the comment on their declaration; the others' go on the index signature that unites them
  for (const {ast: united, isIndexSignature} of ast.params) {
    if (isIndexSignature && united.type === 'UNION' && united.isOfPatterns) {
      united.comment =
        united.params
          .filter(_ => !hasStandaloneName(_) && _.comment)
          .map(_ => _.comment)
          .join('\n\n') || undefined
    }
  }
}
