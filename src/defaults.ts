import {AST, hasStandaloneName, membersOf} from './types/AST'

/** A longer `default` says more than fits in a comment */
const MAX_DEFAULT_LENGTH = 100

/**
 * `value` as JSON, for a comment: it neither ends the comment nor starts another tag or a link. The escapes mean the same
 * in JSON.
 */
export function textOfDefault(value: unknown): string | undefined {
  const text = JSON.stringify(value)
  return text === undefined || text.length > MAX_DEFAULT_LENGTH
    ? undefined
    : text
        .replace(/\*\//g, '*\\/')
        .replace(/([\s{])@/g, '$1\\u0040')
        .replace(/[\u2028\u2029]/g, _ => `\\u${_.charCodeAt(0).toString(16)}`)
}

/**
 * Leaves out each `default` in `kept` that `other` doesn't have in the same place. They are the same type otherwise, and
 * `kept` is to stand for both.
 */
export function keepSharedDefaults(kept: AST, other: AST, seen = new Set<AST>()): void {
  if (kept === other || seen.has(kept)) {
    return
  }
  seen.add(kept)
  if (kept.type === 'INTERFACE' && other.type === 'INTERFACE') {
    const others = new Map(other.params.filter(_ => !_.isUnreachableDefinition).map(_ => [_.keyName, _]))
    for (const param of kept.params) {
      const same = param.isUnreachableDefinition ? undefined : others.get(param.keyName)
      if (same) {
        if (param.defaultText !== same.defaultText) {
          delete param.defaultText
        }
        compareUnnamed(param.ast, same.ast)
      }
    }
  } else {
    const others = membersOf(other)
    membersOf(kept).forEach((_, i) => others[i] && compareUnnamed(_, others[i]))
  }

  /** (Those with a name are compared where they are merged) */
  function compareUnnamed(kept: AST, other: AST): void {
    if (!hasStandaloneName(kept)) {
      keepSharedDefaults(kept, other, seen)
    }
  }
}
