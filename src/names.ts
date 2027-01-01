import {Options} from '.'
import {AST, ASTWithStandaloneName, hasStandaloneName, membersOf, TEnum, TInterface, TInterfaceParam} from './types/AST'
import {Api, GivenName, NameForId, LinkedJSONSchema, NamedByKey, Referenced, SchemaOrigin} from './types/JSONSchema'
import {SameTypes} from './defaults'
import {hasTag, isPlainObject, justName, stripSchemaExtension, toSafeString} from './utils'
import {path} from './node'
import {decodePercent, splitRef} from './pointer'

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
 *     (One that is named after the end of the URL in its `$id` is named after all of that before its place.)
 *     A title is meant as a name, so it comes before the key of a property, which only an `enum` is named after.
 *  3. A number is for types that no name of a place tells apart, such as two members of one `anyOf`.
 *
 * The `title` of a type that is written in a word or two (`string`, `string | null`, `number[]`) is a label
 * rather than a name, and goes in the comment. In `definitions`, such a type is one to share, and has a name.
 */

/** What a name was made from */
export type NameSource = 'customName' | 'given' | 'title' | '$id' | 'definition' | '$ref' | 'key'

/** What the parser notes on a type for `assignNames` */
export interface Naming {
  source?: NameSource
  title?: string
  /** The key of the schema in `definitions` or `$defs` */
  definitionKey?: string
  /** Where it is, if it is for others to refer to in another file */
  origin?: SchemaOrigin
  /** If `standaloneName` is only the end of the URL in its `$id`: a name with all of that */
  fullName?: string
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
  return rootNameFor(path.basename(fileName))
}

/** The same for a name that isn't the path of a file */
export function rootNameFor(name: string): string {
  return typeName(name) || NO_NAME
}

const SCHEMA_FILE = /\.(json|ya?ml)#?$/i

/** Whether an `$id` says where the schema is, as most do, rather than what it is called */
export function isAddress($id: unknown): $id is string {
  return typeof $id === 'string' && (/^[a-z][a-z\d+.-]*:\/\//i.test($id) || SCHEMA_FILE.test($id))
}

/** What a file or URL may end in that says too little to be a name. (And `Date` is what `formatTypes` may have in the output) */
function isVague(name: string): boolean {
  return /^(date|schema|v?[\d._-]*)$/i.test(name.replace(/\.schema$/i, ''))
}

/**
 * The name for a schema with this `$id`. For an address, that is its last part: `https://example.com/v1/order.json` is an
 * `Order`. If that is vague, all of it is the name.
 */
function nameFromId($id: unknown): Pick<Wish, 'name' | 'fullName'> {
  const fullName = typeName($id)
  const name = isAddress($id) ? nameFromEnd($id) : ''
  return name && name !== fullName ? {name, fullName} : {name: fullName}
}

/** Empty if there is no name in it, or a vague one */
function nameFromEnd(address: string): string {
  const [url, fragment] = splitRef(address)
  const location = url.split('?')[0].replace(/^[^:/]+:\/\/[^/]*/, '')
  const last = (fragment || location).split('/').filter(Boolean).pop() ?? ''
  const name = stripSchemaExtension(decodePercent(last))
  return isVague(name) ? '' : typeName(name)
}

/**
 * Has a schema that is a whole file go by the name of that `file` (without extension), which says more than an address in its
 * `$id` does, such as `https://example.com/v1/schema`. Unless it is the file that is called `schema.json`.
 *
 * @param isChosen whether the name isn't that of a file, but what the caller wants
 */
export function nameAfterFile(schema: unknown, file: string, isChosen = false): void {
  const value = rootNameFromFile(file)
  if (!isPlainObject(schema) || value === NO_NAME) {
    return
  }
  const {$id, id} = schema as LinkedJSONSchema
  const address = $id ?? id
  if (!isAddress(address)) {
    return
  }
  // (`compile(schema, schema.$id)` chooses no other name than the `$id`)
  const isIdBetter =
    (isChosen ? file === stripSchemaExtension(address) : isVague(path.basename(file))) &&
    (/[^./]\//.test(address) || nameFromEnd(address) !== '')
  if (!isIdBetter) {
    Object.defineProperty(schema, NameForId, {configurable: true, enumerable: false, value})
  }
}

interface Wish extends Pick<Naming, 'fullName'> {
  name: string
  source: NameSource
}

/** The name that a schema asks for, if any, and where it is from */
export function nameOf(
  schema: LinkedJSONSchema,
  definitionKey: string | undefined,
  options: Options,
): Wish | undefined {
  const {title, $id} = schema
  const ownName = schema[Api]?.name
  if (ownName !== undefined) {
    return {name: ownName, source: 'customName'}
  }
  // (the normalizer gives the target of a `$ref` an `$id` after it, and some an `$id` after their key)
  const sourceOfId = schema[Referenced]?.isId ? '$ref' : schema[NamedByKey] ? 'key' : '$id'
  const custom = options.customName?.(schema, definitionKey)
  const byId = nameFromId($id)
  // It may well return one of the others, which then is no more than that
  // (but a title that it returns is to be a name, also for a `string`)
  const given = schema[GivenName]
  if (custom === $id && byId.name) {
    return {...byId, source: given === undefined ? sourceOfId : 'customName'}
  }
  let name = typeName(custom)
  if (name) {
    return {name, source: custom === definitionKey ? 'definition' : 'customName'}
  }
  if (given !== undefined) {
    return {name: given, source: 'given'}
  }
  if ((name = typeName(title))) {
    return {name, source: 'title'}
  }
  if (byId.name) {
    const nameForId = schema[NameForId]
    return {...(nameForId ? {name: nameForId} : byId), source: sourceOfId}
  }
  if ((name = typeName(definitionKey))) {
    return {name, source: 'definition'}
  }
  return undefined
}

/**
 * Gets a type that another one refers to, and the place where it does: `index` is its position among the ones of the
 * same type, `param` the property it is in, if any. `isPattern` says that it is one of the `patternProperties`, which
 * `params` has too.
 */
type EdgeCallback<T> = (to: T, index: number, param: TInterfaceParam | undefined, isPattern: boolean) => void

export function eachEdge(ast: AST, visit: EdgeCallback<AST>): void {
  const visitList = (list: AST[]) => list.forEach((to, index) => visit(to, index, undefined, false))
  switch (ast.type) {
    case 'ARRAY':
      return visit(ast.params, 0, undefined, false)
    case 'INTERFACE':
      ast.params.forEach((param, index) => visit(param.ast, index, param, false))
      visitList(ast.superTypes)
      ast.patternProperties?.forEach((pattern, index) => visit(pattern.ast, index, undefined, true))
      return
    case 'INTERSECTION':
    case 'UNION':
      return visitList(ast.params)
    case 'TUPLE':
      visitList(ast.params)
      if (ast.spreadParam) {
        visit(ast.spreadParam, ast.params.length, undefined, false)
      }
  }
}

/** Puts what `replaced` gives for each type that `ast` refers to in its place */
function replaceMembers(ast: AST, replaced: (member: AST) => AST): void {
  const replaceIn = (list: AST[]) => list.forEach((member, i) => (list[i] = replaced(member)))
  switch (ast.type) {
    case 'ARRAY':
      ast.params = replaced(ast.params)
      break
    case 'INTERFACE':
      ast.params.forEach(_ => (_.ast = replaced(_.ast)))
      replaceIn(ast.superTypes)
      ast.patternProperties?.forEach(_ => (_.ast = replaced(_.ast)))
      break
    case 'INTERSECTION':
    case 'UNION':
      replaceIn(ast.params)
      break
    case 'TUPLE':
      replaceIn(ast.params)
      ast.spreadParam &&= replaced(ast.spreadParam)
  }
}

/**
 * Every type that `roots` lead to, themselves included, and what refers to what. Each type has a number here, its
 * position in `types`: a large schema has hundreds of thousands, and looking each up in a `Map` for every
 * question about them takes longer than all the rest. Half of them are a `string` or a constant with nothing
 * else to it: those are one type here, whichever of them `types` has.
 */
class Graph {
  readonly types: AST[] = []
  /** Which types the first of `roots` refers to, rather than lists as definitions to be declared */
  readonly isUsed: boolean[]
  /** Whether any type lists definitions to be declared */
  readonly hasListed: boolean
  private readonly numbers = new Map<unknown, number>()
  // Type `n` has the edges from `starts[n]` up to `starts[n + 1]`, each in the same position in all of these
  private readonly starts: number[] = [0]
  private readonly targets: number[] = []
  private readonly indexes: number[] = []
  private readonly params: (TInterfaceParam | undefined)[] = []
  private readonly arePatterns: boolean[] = []

  constructor(roots: AST[]) {
    roots.forEach(_ => this.add(_))
    // (`types` grows)
    for (const ast of this.types) {
      eachEdge(ast, (to, index, param, isPattern) => {
        this.targets.push(this.add(to))
        this.indexes.push(index)
        this.params.push(param)
        this.arePatterns.push(isPattern)
      })
      this.starts.push(this.targets.length)
    }
    this.hasListed = !this.params.every(isUse)
    const used = new Set(this.usedBy([this.numberOf(roots[0])]))
    this.isUsed = this.types.map((_, i) => used.has(i))
  }

  /** For something about each type, by its number, to be filled in. (An array that grows as it is filled in any order is many times slower) */
  list<T>(): T[] {
    return new Array(this.types.length)
  }

  private add(ast: AST): number {
    const key = keyOf(ast)
    let number = this.numbers.get(key)
    if (number === undefined) {
      number = this.types.length
      this.numbers.set(key, number)
      this.types.push(ast)
    }
    return number
  }

  numberOf(ast: AST): number {
    return this.numbers.get(keyOf(ast))!
  }

  eachEdge(type: number, visit: EdgeCallback<number>): void {
    for (let i = this.starts[type]; i < this.starts[type + 1]; i++) {
      visit(this.targets[i], this.indexes[i], this.params[i], this.arePatterns[i])
    }
  }

  /** The types that `type` refers to, without definitions that it just lists */
  membersOf(type: number): number[] {
    const members: number[] = []
    this.eachMember(type, _ => members.push(_))
    return members
  }

  private eachMember(type: number, visit: (member: number) => void): void {
    for (let i = this.starts[type]; i < this.starts[type + 1]; i++) {
      if (!this.arePatterns[i] && isUse(this.params[i])) {
        visit(this.targets[i])
      }
    }
  }

  /** The types that `starts` refer to, and those that they do, and so on. With `starts` themselves */
  usedBy(starts: number[]): number[] {
    const found: number[] = []
    const isFound = this.list<boolean>()
    const stack = [...starts]
    while (stack.length) {
      const type = stack.pop()!
      if (!isFound[type]) {
        isFound[type] = true
        found.push(type)
        this.eachMember(type, _ => stack.push(_))
      }
    }
    return found
  }
}

/** The same for types that `Graph` doesn't tell apart */
function keyOf(ast: AST): unknown {
  switch (ast.type) {
    case 'ANY':
    case 'BOOLEAN':
    case 'LITERAL':
    case 'NEVER':
    case 'NULL':
    case 'NUMBER':
    case 'OBJECT':
    case 'STRING':
    case 'UNKNOWN': {
      const {naming} = ast
      if (
        ast.standaloneName !== undefined ||
        ast.comment !== undefined ||
        ast.deprecated !== undefined ||
        naming?.title !== undefined ||
        naming?.definitionKey !== undefined ||
        naming?.origin !== undefined
      ) {
        return ast
      }
      if (ast.type !== 'LITERAL') {
        return KEYWORD_KEYS[ast.type]
      }
      return typeof ast.params === 'object' && ast.params !== null ? ast : ast.params
    }
    default:
      return ast
  }
}

/** (symbols, as a text is the key of that constant) */
const KEYWORD_KEYS = {
  ANY: Symbol(),
  BOOLEAN: Symbol(),
  NEVER: Symbol(),
  NULL: Symbol(),
  NUMBER: Symbol(),
  OBJECT: Symbol(),
  STRING: Symbol(),
  UNKNOWN: Symbol(),
}

/** Whether it refers to the type, rather than lists a definition to be declared */
function isUse(param: TInterfaceParam | undefined): boolean {
  return !param?.isUnreachableDefinition
}

/**
 * Gives every type that `root` and `definitions` lead to its final name, in place.
 *
 * @param reserved the names of all definitions of the document, used or not: no type is named after its place, or
 * after the key of a property, by one. (Except an `enum` that is the same as the definition: see `definitionNames`)
 * @param isSet whether several files are compiled together, so that each has an `enum` of its own for others to import
 * @param hasOthers whether other files may refer to a definition that this one doesn't use
 * @returns `definitions`, those that turned out to be the same type as another replaced by it
 */
export function assignNames(
  root: AST,
  definitions: AST[],
  reserved: ReservedNames,
  isSet: boolean,
  hasOthers = isSet,
): AST[] {
  const roots = [root, ...definitions]
  let graph = new Graph(roots)
  nameDefinitions(graph.types)
  labelPlainTypes(root, graph)
  const merged = mergeSameTypes(root, roots, graph, isSet, hasOthers)
  if (merged !== roots) {
    graph = new Graph(merged)
  }
  const places = findPlaces(root, graph)
  const named = graph.types.filter(hasStandaloneName).map(ast => ({ast, place: places[graph.numberOf(ast)]!}))
  const taken = new Set<string>()
  const givenToNone = new Set<string>()
  for (const areUsed of [true, false]) {
    settleClaims(
      root,
      named.filter(_ => graph.isUsed[graph.numberOf(_.ast)] === areUsed),
      taken,
      givenToNone,
      reserved,
    )
  }
  graph.types.forEach((type, i) => {
    if (type.type === 'INTERFACE' && type.patternProperties) {
      mentionPatterns(type, type.patternProperties, places[i]!)
    }
  })
  return merged.slice(1)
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

function labelPlainTypes(root: AST, graph: Graph): void {
  const titled = graph.types.filter(ast => {
    const {source, title} = ast.naming ?? {}
    return (
      ast !== root &&
      title !== undefined &&
      (ast.standaloneName === undefined || (source === 'title' && !isDefinition(ast) && !ast.naming!.isDefinitionCopy))
    )
  })
  if (!titled.length) {
    return
  }
  // (whether a type is used by definitions that nothing refers to makes no difference to its name)
  const all = [...graph.types.keys()]
  const used = all.filter(_ => graph.isUsed[_])
  const isLabelableInUse = findLabelable(graph, used)
  const isLabelableUnused = used.length === all.length ? isLabelableInUse : findLabelable(graph, all)
  const isLabelable = (ast: AST) => {
    const type = graph.numberOf(ast)
    return graph.isUsed[type] ? isLabelableInUse(type) : isLabelableUnused(type)
  }
  // (whether an array is plain turns on whether its items have a name, so that is settled for all of them first)
  const labels = titled.filter(_ => _.standaloneName === undefined || (isLabelable(_) && isPlain(_, isLabelable)))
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
 * Tells for which of `types` the comment is printed wherever they are: that of a property goes above it, and that of an array's
 * items above the property that has the array. There is no such place in a union, say.
 */
function findLabelable(graph: Graph, types: number[]): (type: number) => boolean {
  const elsewhere = graph.list<boolean>()
  const inProperties = graph.list<boolean>()
  const lists: number[] = []
  const isList = graph.list<boolean>()
  for (const type of types) {
    const ast = graph.types[type]
    if (ast.type === 'ARRAY' || (ast.type === 'TUPLE' && new Set(membersOf(ast)).size === 1)) {
      lists.push(type)
      isList[type] = true
    } else {
      graph.eachEdge(type, (to, _, param, isPattern) => {
        if (isPrinted(param)) {
          inProperties[to] = true
        } else if (!param && !isPattern) {
          elsewhere[to] = true
        }
      })
    }
  }
  const inLists = groupBy(lists, _ => graph.membersOf(_)[0])
  // (the items of an array of arrays have no such place either)
  inLists.forEach((holders, items) => {
    if (isList[items] && holders.some(_ => _ !== items)) {
      elsewhere[items] = true
    }
  })
  return type => {
    const holders = inLists.get(type)
    return (
      !elsewhere[type] &&
      (holders
        ? isItemsComment(graph.types[type]) &&
          holders.every(_ => isDefinition(graph.types[_]) || (inProperties[_] && !elsewhere[_]))
        : inProperties[type] === true)
    )
  }
}

/** Whether the title and comment of an array's items can be told in the comment of the array: see `getItemsComment` */
function isItemsComment({comment, deprecated, naming}: AST): boolean {
  return !deprecated && ![naming?.title, comment].some(_ => typeof _ === 'string' && hasTag(_))
}

/** Whether it is a property (or index signature) that is printed, with the comment of its type */
export function isPrinted(param: TInterfaceParam | undefined): boolean {
  return param !== undefined && !param.isPatternProperty && !param.isUnreachableDefinition
}

/** Whether it is a definition, of this file or another: written to be referred to, by a name */
function isDefinition(ast: AST): boolean {
  return ast.naming?.definitionKey !== undefined || ast.naming?.origin !== undefined
}

export function groupBy<T, K>(items: T[], keyOf: (item: T) => K): Map<K, T[]> {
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
export function isPlain(
  ast: AST,
  isLabelable: (ast: AST) => boolean,
  isMember = false,
  seen = new Set<AST>(),
): boolean {
  if (seen.has(ast)) {
    return false
  }
  // the title of a member may be a label too; any other name stays
  if (
    isMember &&
    hasStandaloneName(ast) &&
    (ast.naming?.source !== 'title' || isDefinition(ast) || !isLabelable(ast))
  ) {
    return false
  }
  const within = new Set(seen).add(ast)
  const isPlainMember = (_: AST) => !isConstant(_) && isPlain(_, isLabelable, true, within)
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
function mergeSameTypes(root: AST, roots: AST[], graph: Graph, isSet: boolean, hasOthers: boolean): AST[] {
  const {types} = graph
  const namesakes = groupBy(types.filter(hasStandaloneName), _ => _.standaloneName)
  const groups = [...namesakes.values()].filter(_ => _.length > 1)
  if (!groups.length) {
    return roots
  }

  const compared = compareTypes(graph, groups, isSet)
  const places = findPlaces(root, graph)
  const placeOf = (ast: AST) => places[graph.numberOf(ast)]!
  const isUsed = (ast: AST) => graph.isUsed[graph.numberOf(ast)]
  const uncommentable = findUncommentable(graph)
  roots.filter(_ => _.comment !== undefined).forEach(_ => uncommentable.add(_))
  /**
   * Types that are the same, but won't get the name they ask for: each is named after its place, so there is one for
   * each place, or a new one would take the others' name. (What just has a `$ref` to one is no place of its own.)
   */
  const byPlace = (all: ASTWithStandaloneName[]): ASTWithStandaloneName[][] => {
    if (all.some(_ => _ === root || isDefinition(_))) {
      return [all]
    }
    // (the whole URL in an `$id` is no name of a place)
    const byUrl = all.filter(_ => _.naming?.fullName)
    if (byUrl.length) {
      const rest = all.filter(_ => !byUrl.includes(_))
      return [...groupBy(byUrl, _ => _.naming!.fullName).values(), ...byPlace(rest)]
    }
    const written = [
      ...groupBy(
        all.filter(_ => !placeOf(_).isByReference),
        _ => pathOf(placeOf(_)),
      ).values(),
    ]
    const others = all.filter(_ => placeOf(_).isByReference)
    if (!written.length) {
      return [others]
    }
    written.sort((a, b) => comparePlaces(placeOf(a[0]), placeOf(b[0])))
    return [[...written[0], ...others], ...written.slice(1)]
  }
  // (what is deprecated where no comment can say so has a declaration for that)
  const sameAs = (ast: AST) => `${ast.deprecated && uncommentable.has(ast) ? ast.deprecated : ''}\0${compared(ast)}`
  const replacements = new Map<AST, AST>()
  const sameTypes = new SameTypes()
  const comments = new Map<AST, Pick<AST, 'comment' | 'deprecated'>>()
  for (const group of groups) {
    // A definition that nothing refers to stays one of its own if the same type in use won't get the name
    const best = Math.min(...group.filter(isUsed).map(_ => rankOf(_, root)))
    const winners = group.filter(_ => isUsed(_) && rankOf(_, root) === best)
    const sets = [...groupBy(group, sameAs).values()].flatMap(all =>
      winners.every(_ => all.includes(_)) ? [all] : [...byPlace(all.filter(isUsed)), all.filter(_ => !isUsed(_))],
    )
    for (const all of sets) {
      if (all.length < 2) {
        continue
      }
      const areUsed = all.some(isUsed)
      const same = all.filter(_ => isUsed(_) === areUsed)
      same.sort((a, b) => comparePlaces(placeOf(a), placeOf(b)))
      const [kept] = same
      const sources = all.flatMap(_ => _.source ?? [])
      // What this file defines is declared here, even if it only uses the same type of another file
      const own = all.find(_ => _ !== kept && isOwnDefinition(_.naming ?? {}))
      if (own && !isOwnDefinition(kept.naming ?? {})) {
        kept.source = own.source
      }
      if (graph.hasListed) {
        keepDefinitions(kept, all)
      }
      kept.mergedSources = sources
      kept.usedSources =
        !hasOthers && areUsed && same.every(_ => _.source && !_.isSourceUnknown)
          ? same.flatMap(_ => _.source!)
          : undefined
      kept.isSourceUnknown = all.some(_ => !_.source || _.isSourceUnknown)
      kept.mergedOrigins = [...new Set(all.map(_ => _.externalOrigin))]
      for (const ast of all.filter(_ => _ !== kept)) {
        replacements.set(ast, kept)
        sameTypes.add(kept, ast)
      }
      // Each may describe the property it is in, rather than the type
      if (all.some(_ => _.comment !== kept.comment || _.deprecated !== kept.deprecated)) {
        const isDefined = kept === root || isDefinition(kept)
        const shared = isDefined ? kept.comment : undefined
        const [first, ...others] = new Set(all.map(_ => _.deprecated))
        const areDeprecated = all.every(_ => _.deprecated) && (others.length ? true : first)
        for (const ast of all) {
          const {comment, deprecated} = ast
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
  sameTypes.leaveOutOthers()
  if (!replacements.size) {
    return roots
  }
  const replaced = (ast: AST) => replacements.get(ast) ?? ast
  // (all comments first: they are of the types as they were)
  for (const type of types) {
    if (type.type === 'INTERFACE') {
      type.params.forEach(param => comments.has(param.ast) && Object.assign(param, comments.get(param.ast)))
    }
  }
  types.forEach(_ => replaceMembers(_, replaced))
  return [...new Set(roots.map(replaced))]
}

/** Lists the definitions in `types`, which are the same type otherwise, in `kept`, to be declared */
function keepDefinitions(kept: AST, types: AST[]): void {
  // (another type with a name keeps its own)
  const interfacesIn = (type: AST) => {
    const seen = new Set<AST>()
    const interfaces: TInterface[] = []
    const stack = [type]
    while (stack.length) {
      const ast = stack.pop()!
      if (seen.has(ast)) {
        continue
      }
      seen.add(ast)
      if (ast.type === 'INTERFACE') {
        interfaces.push(ast)
      }
      eachEdge(ast, (to, _, param, isPattern) => {
        if (isUse(param) && !isPattern && !hasStandaloneName(to)) {
          stack.push(to)
        }
      })
    }
    return interfaces
  }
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
function findUncommentable(graph: Graph): Set<AST> {
  const found = new Set<AST>()
  const inProperties = new Set<AST>()
  const shown = new Set<AST>()
  for (const type of graph.types.keys()) {
    graph.eachEdge(type, (to, _, param, isPattern) => {
      const ast = graph.types[to]
      if (ast.comment !== undefined || ast.deprecated) {
        const list = isPrinted(param) ? shown : param || isPattern ? inProperties : found
        list.add(ast)
      }
    })
  }
  inProperties.forEach(_ => !shown.has(_) && found.add(_))
  return found
}

function joinComments(all: unknown[]): string | undefined {
  const comments = all.filter(_ => _ !== undefined)
  // (one that isn't a string is an error, once it is printed)
  const invalid = comments.find(_ => typeof _ !== 'string') as string | undefined
  return invalid ?? ([...new Set(comments)].join('\n\n') || undefined)
}

/**
 * Tells which types in one of `groups` are the same: what this returns for them is equal. The comment on the type
 * itself doesn't count, those within it do.
 */
function compareTypes(graph: Graph, groups: AST[][], isSet: boolean): (ast: AST) => string {
  // Each type and description is a number, as is what types that are the same have in common, their class
  const descriptions = graph.list<number>()
  const texts = new Map<string, number>()
  const descriptionOf = (type: number) => (descriptions[type] ??= intern(texts, describe(graph.types[type], isSet)))
  // Most namesakes differ in what they say themselves: only for the rest it matters what they refer to
  const alike = groups.flatMap(group => {
    const byDescription = groupBy(
      group.map(_ => graph.numberOf(_)),
      descriptionOf,
    )
    return [...byDescription.values()].filter(_ => _.length > 1).flat()
  })
  const types = graph.usedBy(alike)

  const members = graph.list<number[]>()
  const referrers = graph.list<number[]>()
  types.forEach(_ => (referrers[_] = []))
  for (const type of types) {
    members[type] = graph.membersOf(type)
    members[type].forEach(_ => referrers[_].push(type))
  }
  const comments = new Map<unknown, number>()
  const classes = graph.list<number>()
  const withMembers = (start: string, type: number) => {
    let text = start
    for (const member of members[type]) {
      text += `,${classes[member]}`
    }
    return text
  }
  const describeWithin = (type: number) => {
    const {comment, deprecated} = graph.types[type]
    const start = `${descriptionOf(type)}`
    return comment === undefined && deprecated === undefined
      ? start
      : `${start} ${intern(comments, comment)} ${intern(comments, deprecated)}`
  }

  // From the bottom up: a type is known by what it says and the types it refers to, once those are
  const known = new Map<string, number>()
  const unknown = graph.list<number>()
  types.forEach(_ => (unknown[_] = members[_].length))
  const ready = types.filter(_ => unknown[_] === 0)
  for (const type of ready) {
    classes[type] = intern(known, withMembers(describeWithin(type), type))
    for (const referrer of referrers[type]) {
      if (--unknown[referrer] === 0) {
        ready.push(referrer)
      }
    }
  }

  // What is left leads to a type that refers to itself. Take those that say the same for the same, and tell
  // apart the ones that refer to different types, until that finds no more
  const cyclic = types.filter(_ => classes[_] === undefined)
  const classify = (describe: (type: number) => string): number => {
    const found = new Map<string, number>()
    const next = cyclic.map(_ => -1 - intern(found, describe(_)))
    cyclic.forEach((type, i) => (classes[type] = next[i]))
    return found.size
  }
  let before = 0
  let count = classify(describeWithin)
  while (count > before) {
    before = count
    count = classify(_ => withMembers(`${classes[_]}`, _))
  }

  return ast => {
    const type = graph.numberOf(ast)
    return members[type] ? withMembers(`${descriptionOf(type)}`, type) : `${descriptionOf(type)}`
  }
}

/** The number of `text` in `numbers`, a new one if it has none */
function intern<T>(numbers: Map<T, number>, text: T): number {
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
      return `${type} ${standaloneName} ${ast.isReadOnly}`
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
        ast.params.filter(_ => !_.isUnreachableDefinition).map(describeParam),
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

/** What a property says, without its type and whether that is written elsewhere (a text, as that is faster than `JSON.stringify`) */
function describeParam(param: TInterfaceParam): string {
  const {comment, deprecated, isIndexSignature, isPatternProperty, isReadOnly, isRequired, siblingPatterns} = param
  const flags = (isRequired ? 8 : 0) + (isReadOnly ? 4 : 0) + (isIndexSignature ? 2 : 0) + (isPatternProperty ? 1 : 0)
  const rest = comment ?? deprecated ?? siblingPatterns
  return `${flags} ${param.keyName}${rest === undefined ? '' : `\0${JSON.stringify([comment, deprecated, siblingPatterns])}`}`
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
  /** Its number in the `Graph` */
  type: number
  parent?: Place
  depth: number
  key?: string
  /** Which list of `parent` it is in: what an object `extends` comes before its index signature, however many properties it has */
  list?: number
  /** Its position in that */
  index: number
  /** Whether only a `$ref` leads there from the root or a definition */
  isByReference?: boolean
  /** For `pathOf` */
  path?: string
}

/** The place of each type, by its number. Types in use are where they are used, whatever else is declared */
function findPlaces(root: AST, graph: Graph): (Place | undefined)[] {
  const places = graph.list<Place | undefined>()
  const definitions = graph.types
    .filter(_ => _ !== root && isDefinition(_))
    .map(ast => ({type: graph.numberOf(ast), id: definitionId(ast)}))
    .sort((a, b) => compareText(a.id, b.id))
    .map(_ => _.type)
  const [first, last] = [true, false].map(areUsed => definitions.filter(_ => graph.isUsed[_] === areUsed))
  const add = (starts: number[] | undefined, isWay: (to: AST, param?: TInterfaceParam) => boolean) =>
    addPlaces(graph, places, starts, isWay)
  // First where types are written, so that one more `$ref` to a type doesn't move it
  add([graph.numberOf(root), ...first], (to, param) => isUse(param) && !isReference(to, param))
  add(undefined, (_, param) => isUse(param))
  add(last, () => true)
  // (what is left is in a list of definitions, such as those of `patternProperties`)
  for (const isLeft of [hasStandaloneName, needsPlace]) {
    const left: number[] = []
    graph.types.forEach((ast, i) => !places[i] && isLeft(ast) && left.push(i))
    add(left, () => true)
  }
  return places
}

/** Whether anything is named after the place of `ast`: itself or what is in it. That leaves out half of the types, such as `string` */
function needsPlace(ast: AST): boolean {
  return hasStandaloneName(ast) || membersOf(ast).length > 0
}

/** Whether the type is written somewhere else */
function isReference(to: AST, param?: TInterfaceParam): boolean {
  return param && !param.isIndexSignature ? param.isReference === true : to.naming?.isProperty === true
}

/** @param starts without this, it goes on from all `places` there are */
function addPlaces(
  graph: Graph,
  places: (Place | undefined)[],
  starts: number[] | undefined,
  isWay: (to: AST, param?: TInterfaceParam) => boolean,
): void {
  const isByReference = !starts
  const isPlaced = (_: Place | undefined): _ is Place => _ !== undefined
  // (the root is the first one, and the only one with 0)
  const count = starts ? places.filter(isPlaced).length : 0
  let level: Place[] = starts
    ? starts.map((type, i) => ({ast: graph.types[type], type, depth: 0, index: count + i}))
    : places.filter(isPlaced)
  level.forEach(_ => (places[_.type] = _))
  // Level by level, so that the first place found for a type is the closest; of two as close, the first by name
  while (level.length) {
    const next = new Map<number, Place>()
    for (const parent of level) {
      graph.eachEdge(parent.type, (type, index, param, isPattern) => {
        const ast = graph.types[type]
        if (places[type] || !needsPlace(ast) || !isWay(ast, param)) {
          return
        }
        const key = param && !param.isIndexSignature && !param.isPatternProperty ? param.keyName : undefined
        const list = param ? 2 : isPattern ? 1 : 0
        const place: Place = {ast, type, parent, depth: parent.depth + 1, key, list, index, isByReference}
        const other = next.get(type)
        if (!other || comparePlaces(place, other) < 0) {
          next.set(type, place)
        }
      })
    }
    level = [...next.values()]
    level.forEach(_ => (places[_.type] = _))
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

export function compareText(a: string, b: string): number {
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
  return (place.path ??= place.parent
    ? `${pathOf(place.parent)}\0${place.key ?? ''}`
    : place.index
      ? definitionId(place.ast)
      : '')
}

function compareIndexes(a: Place, b: Place): number {
  return (
    (a.parent && b.parent && a.parent !== b.parent ? compareIndexes(a.parent, b.parent) : 0) ||
    (a.list ?? 0) - (b.list ?? 0) ||
    a.index - b.index
  )
}

/** The names that a type could have by its place: `Address`, `ServerAddress`, `ConfigServerAddress`... */
function namesByPlace(ast: ASTWithStandaloneName, place: Place): string[] {
  let name = ast.standaloneName
  const names = [name, ...ownNames(ast), ast.naming?.fullName ?? name]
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
export function partOfName(text: string): string {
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

/**
 * @param taken names that others have; those given here are added
 * @param givenToNone names that others had the same claim to, so that none of them has it: only a definition with that
 * key does. Those that are given to none here are added
 */
function settleClaims(
  root: AST,
  types: Pick<Claim, 'ast' | 'place'>[],
  taken: Set<string>,
  givenToNone: Set<string>,
  reserved: ReservedNames,
): void {
  const claims = types.map(({ast, place}): Claim => ({
    ast,
    place,
    names: [ast.standaloneName],
    at: 0,
    rank: rankOf(ast, root),
  }))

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
        typeName(ast.naming?.definitionKey) === name ||
        (!givenToNone.has(name) &&
          ((at === 0 && rank !== BY_KEY) ||
            !reserved.has(name) ||
            (at === 0 && ast.type === 'ENUM' && reserved.get(name)!.has(membersOfEnum(ast)))))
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
  contested.forEach(_ => taken.has(_) || givenToNone.add(_))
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
function mentionPatterns(
  ast: TInterface,
  patternProperties: NonNullable<TInterface['patternProperties']>,
  place: Place,
): void {
  let holder = place
  while (!hasStandaloneName(holder.ast) && holder.parent) {
    holder = holder.parent
  }
  for (const {ast: member, pattern, isInKeyType} of patternProperties) {
    if (isInKeyType) {
      continue
    }
    const by = hasStandaloneName(holder.ast) ? ` by \`${holder.ast.standaloneName}\`'s JSON-Schema definition\n` : ' '
    const comment = `This interface was referenced${by}via the \`patternProperty\` "${pattern.replace(/\*\//g, '*\\/')}".`
    member.ownComment ??= {comment: member.comment}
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
