import {Declarations, generateType} from './generator'
import type {Options} from './index'
import {groupBy, isPlain, isPrinted, partOfName} from './names'
import {AST, hasStandaloneName, matchesAnything, membersOf, TArray, TTuple} from './types/AST'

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
  /** Whether it is an item of a list, rather than what a property is, say */
  isItem: boolean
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
  let level = declared.map((ast): Written => ({ast, name: ast.standaloneName, isItem: false}))
  while (level.length) {
    const next: Written[] = []
    for (const {ast, name, isItem} of level.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (names.has(ast)) {
        continue
      }
      names.set(ast, isItem ? name : `${name}Item`)
      if (ast.type === 'CUSTOM_TYPE') {
        namesIn(ast.params).forEach(_ => taken.add(_))
      }
      const item = ast.type === 'TUPLE' ? repeatedItem(ast, name, options) : undefined
      if (item) {
        repeated.add(item)
      }
      for (const member of writtenIn(ast, name, isItem)) {
        if (hasStandaloneName(member.ast)) {
          taken.add(member.ast.standaloneName)
        } else {
          next.push(member)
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

/** What the type that is called `name` is made of, without what is in its declaration only to be declared as well */
function writtenIn(ast: AST, name: string, isItem: boolean): Written[] {
  switch (ast.type) {
    case 'INTERFACE': {
      const params = ast.params.filter(isPrinted)
      // (the index signature may then be `unknown` or `any` too: see `generateIndexSignatureType`)
      const isWidened = ast.superTypes.length > 0 || params.some(_ => !_.isIndexSignature && isAnything(_.ast))
      return [
        ...params
          .filter(_ => !(_.isIndexSignature && isWidened))
          .map(_ => ({ast: _.ast, name: _.isIndexSignature ? name : name + partOfName(_.keyName), isItem: false})),
        ...ast.superTypes.map(_ => ({ast: _, name, isItem})),
      ]
    }
    case 'INTERSECTION':
    case 'UNION':
      return ast.params.map(_ => ({ast: _, name, isItem}))
    case 'ARRAY':
    case 'TUPLE':
      // (always, so that `maxItems` makes no difference to the names of what is within the items)
      return itemsOf(ast).map(_ => ({ast: _, name: `${name}Item`, isItem: true}))
    default:
      return []
  }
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
