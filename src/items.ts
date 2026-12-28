import {Declarations, generateType} from './generator'
import type {Options} from './index'
import {compareText, groupBy, isPlain, isPrinted, partOfName} from './names'
import {AST, hasStandaloneName, matchesAnything, membersOf, TArray, TInterface, TTuple} from './types/AST'

/*
 * `maxItems: 20` is a union of 21 tuples, which has the items of the array 210 times. This declares them once, as
 * `PersonFriendsItem` for `friends` in `Person`.
 *
 * It is the last step before one output is printed, when all else has its name and it is known what is imported. So
 * no other name, comparison or import depends on these, and a type is the same with them as without.
 */

/** How often the items of a list may be written: `[A, ...A[]]` is fine as it is, whatever `A` is */
const MAX_COPIES = 2

/** What is written in a declaration: a type without a name of its own, and what it would be called there */
interface Written {
  ast: AST
  /** `PersonFriendsItem` */
  name: string
  /** The keys that lead there: what differs if `foo-bar` and `fooBar` give the same name */
  path: string
  /** Whether it is an item of a list, rather than what a property is, say */
  isItem: boolean
  /** Whether it is in an object that repeats the types of its properties: see `repeatsProperties` */
  isFixed: boolean
  /** Whether it is only a `$ref` that leads there */
  isReference?: boolean
}

/**
 * Gives a name to the items that `declarations` would repeat, where that makes the output shorter, and adds them.
 *
 * @param others names that are not to be used, besides those in `declarations`
 */
export function declareRepeatedItems(
  {enums, interfaces, types}: Declarations,
  others: Iterable<string>,
  options: Options,
): Declarations {
  const declared = [...types, ...interfaces]
  const taken = new Set([...others, ...[...declared, ...enums.flat()].map(_ => _.standaloneName)])
  const repeated = new Set<AST>()
  const names = new Map<AST, string>()
  // Level by level, so that a type that is in several places is named after the closest to a declaration, and of two as
  // close after the first by name: the order of properties and definitions makes no difference
  let level = declared.map((ast): Written => ({
    ast,
    name: ast.standaloneName,
    path: ast.standaloneName,
    isItem: false,
    isFixed: false,
  }))
  // (last, so that one more `$ref` to a type doesn't rename it)
  let references: Written[] = []
  while (level.length || references.length) {
    if (!level.length) {
      level = references
      references = []
    }
    const next: Written[] = []
    for (const place of level.sort((a, b) => compareText(a.name, b.name) || compareText(a.path, b.path))) {
      const {ast, name, isItem, isFixed} = place
      if (names.has(ast)) {
        continue
      }
      names.set(ast, isItem ? name : `${name}Item`)
      if (ast.type === 'CUSTOM_TYPE') {
        namesIn(ast.params).forEach(_ => taken.add(_))
      }
      const item = ast.type === 'TUPLE' && !isFixed ? repeatedItem(ast, name, options) : undefined
      if (item) {
        repeated.add(item)
      }
      for (const member of writtenIn(place)) {
        if (hasStandaloneName(member.ast)) {
          taken.add(member.ast.standaloneName)
        } else {
          ;(member.isReference ? references : next).push(member)
        }
      }
    }
    level = next
  }
  // (in the order in which they were found, which `names` has)
  const items = [...names].filter(([ast]) => repeated.has(ast))
  for (const [name, namesakes] of groupBy(items, _ => _[1])) {
    // If several want a name, none gets it: code that imports it had better stop compiling than find another type there
    let number = namesakes.length > 1 ? 1 : 0
    for (const [ast] of namesakes) {
      let unique = number ? `${name}${number}` : name
      while (taken.has(unique)) {
        unique = `${name}${++number}`
      }
      number++
      taken.add(unique)
      ast.standaloneName = unique
      ast.isRepeatedItem = true
    }
  }
  return {enums, interfaces, types: [...types, ...items.map(([ast]) => ast).filter(hasStandaloneName)]}
}

/** Everything in a piece of TypeScript that may be the name of a type */
export function namesIn(text: string): string[] {
  return text.match(/[\p{ID_Continue}$]+/gu) ?? []
}

/** What the type at a place is made of, without what is in its declaration only to be declared as well */
function writtenIn({isReference: _, ...place}: Written): Written[] {
  const {ast, name, path} = place
  switch (ast.type) {
    case 'INTERFACE': {
      const isFixed = place.isFixed || repeatsProperties(ast)
      return [
        ...ast.params.filter(isPrinted).map(({ast, isIndexSignature, isReference, keyName}) => ({
          ast,
          name: isIndexSignature ? name : name + partOfName(keyName),
          path: `${path}\0${keyName}`,
          isItem: false,
          isFixed,
          isReference,
        })),
        ...ast.superTypes.map(ast => ({...place, ast, isFixed})),
      ]
    }
    case 'INTERSECTION':
    case 'UNION':
      return ast.params.map(ast => ({...place, ast}))
    case 'ARRAY':
    case 'TUPLE':
      // (always, so that `maxItems` makes no difference to the names of what is within the items)
      return itemsOf(ast).map(ast => ({...place, ast, name: `${name}Item`, isItem: true}))
    default:
      return []
  }
}

/**
 * Whether the index signature of an object is a union of all types in it, inherited ones too, or `unknown` if that
 * includes everything (see `generateIndexSignatureType`). It leaves out those with the same text, which names would change.
 */
function repeatsProperties({params, superTypes}: TInterface): boolean {
  const printed = params.filter(isPrinted)
  return (
    (printed.length > 1 || superTypes.length > 0) &&
    printed.some(_ => _.isIndexSignature && !isAnything(_.ast) && _.ast.type !== 'NEVER')
  )
}

function isAnything(ast: AST): boolean {
  return matchesAnything(ast) || (ast.type === 'CUSTOM_TYPE' && /^\s*(any|unknown)\s*$/.test(ast.params))
}

/** The types of the items, without one for items after the last that `maxItems` allows */
function itemsOf(list: TArray | TTuple): AST[] {
  return list.type === 'TUPLE' && list.maxItems !== undefined && list.params.length >= list.maxItems
    ? list.params
    : membersOf(list)
}

/** What is to have a name in the items of the list `name`, if anything */
function repeatedItem(list: TTuple, name: string, options: Options): AST | undefined {
  const members = new Set(itemsOf(list))
  const copies = copiesOfItems(list)
  if (members.size !== 1 || copies <= MAX_COPIES) {
    return undefined
  }
  // (a type for each position: how long those are decides whether the generator writes a union or optional items)
  if (list.maxItems === undefined && list.params.length > list.minItems) {
    return undefined
  }
  let [item] = members
  let itemName = `${name}Item`
  // For `A[]` that is `A`, as for a union of nothing but `A`
  while (!hasStandaloneName(item)) {
    if (item.type === 'ARRAY') {
      item = item.params
      itemName += 'Item'
    } else if ((item.type === 'UNION' || item.type === 'INTERSECTION') && item.params.length === 1) {
      item = item.params[0]
    } else {
      break
    }
  }
  if (
    hasStandaloneName(item) ||
    isPlain(item, () => false) ||
    // (what is left out of a base depends on where the type is: see `intersectWithBases`)
    (item.type === 'INTERFACE' && item.superTypes.length)
  ) {
    return undefined
  }
  const text = generateType(item, options)
  const after = copies * itemName.length + `export type ${itemName} = ${text}`.length
  return after < copies * text.length ? item : undefined
}

/** How often the generator writes the items of a list that has one type for all of them */
function copiesOfItems({maxItems, minItems, params, spreadParam}: TTuple): number {
  const length = maxItems !== undefined && spreadParam ? Math.max(params.length, maxItems) : params.length
  let copies = spreadParam && maxItems === undefined ? 1 : 0
  for (let i = Math.min(minItems, length); i <= length; i++) {
    copies += i
  }
  return copies
}
