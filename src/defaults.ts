import {AST, hasStandaloneName, membersOf, TInterface, TInterfaceParam} from './types/AST'
import {isPlainObject} from './utils'

/** A longer `default` says more than fits in a comment */
const MAX_DEFAULT_LENGTH = 100

/**
 * `value` as JSON, for a comment: it neither ends the comment nor starts another tag or a link. The escapes mean the same
 * in JSON.
 */
export function textOfDefault(value: unknown): string | undefined {
  if (value === undefined || !isExactJSON(value)) {
    return undefined
  }
  const text = JSON.stringify(value)
  return text.length > MAX_DEFAULT_LENGTH
    ? undefined
    : text
        .replace(/\*\//g, '*\\/')
        .replace(/([\s{])@/g, '$1\\u0040')
        .replace(/[\u2028\u2029]/g, _ => `\\u${_.charCodeAt(0).toString(16)}`)
}

/**
 * Whether JSON can say what `value` is. Not so for a date in YAML, for `.inf`, or for an integer so large that it was
 * rounded when the file was read.
 */
function isExactJSON(value: unknown, depth = 0): boolean {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? Number.isSafeInteger(value) : Number.isFinite(value)
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    // (more levels than that don't fit anyway, and there is no end to them in an object that contains itself)
    return depth < MAX_DEFAULT_LENGTH / 2 && Object.values(value as object).every(_ => isExactJSON(_, depth + 1))
  }
  return value === null || typeof value === 'string' || typeof value === 'boolean'
}

/** Which types were compared with which, so that it is done once */
export type Compared = Map<AST, Set<AST>>

/**
 * Leaves out each `default` in `kept` that `other` doesn't have in the same place, or for which that place isn't found.
 * They are the same type otherwise, and `kept` is to stand for both.
 */
export function keepSharedDefaults(kept: AST, other: AST, compared: Compared = new Map()): void {
  const pending: [AST, AST | undefined][] = [[kept, other]]
  const compareAll = (kept: AST[], others: AST[]) =>
    kept.forEach((_, i) => pending.push([_, kept.length === others.length ? others[i] : undefined]))
  while (pending.length) {
    const [a, b] = pending.pop()!.map(_ => _ && withoutWrapper(_)) as [AST, AST | undefined]
    if (a === b) {
      continue
    }
    if (a.type !== b?.type) {
      leaveOutDefaults(a)
      continue
    }
    const others = compared.get(a) ?? new Set()
    compared.set(a, others)
    if (others.has(b)) {
      continue
    }
    others.add(b)
    if (a.type === 'INTERFACE' && b.type === 'INTERFACE') {
      const params = paramsByKey(b)
      for (const [key, param] of paramsByKey(a)) {
        const same = params.get(key)
        if (param.defaultText !== same?.defaultText) {
          delete param.defaultText
        }
        pending.push([param.ast, same?.ast])
      }
      compareAll(a.superTypes, b.superTypes)
    } else if (a.type === 'TUPLE' && b.type === 'TUPLE') {
      // (one may list the items that the other has as its rest)
      for (let i = 0; i < Math.max(a.params.length, b.params.length); i++) {
        const item = a.params[i] ?? a.spreadParam
        if (item) {
          pending.push([item, b.params[i] ?? b.spreadParam])
        }
      }
      if (a.spreadParam && b.spreadParam) {
        pending.push([a.spreadParam, b.spreadParam])
      }
    } else if (a.type === 'UNION' || a.type === 'INTERSECTION') {
      compareAll(a.params, (b as typeof a).params)
    } else {
      compareAll(membersOf(a), membersOf(b))
    }
  }
}

function leaveOutDefaults(ast: AST): void {
  const seen = new Set<AST>()
  const pending = [ast]
  while (pending.length) {
    const next = pending.pop()!
    if (seen.has(next)) {
      continue
    }
    seen.add(next)
    if (next.type === 'INTERFACE') {
      paramsByKey(next).forEach(_ => delete _.defaultText)
    }
    pending.push(...membersOf(next).filter(_ => !hasStandaloneName(_)))
  }
}

function paramsByKey(ast: TInterface): Map<string, TInterfaceParam> {
  return new Map(
    ast.params
      .filter(_ => !_.isUnreachableDefinition)
      .map(_ => [_.isIndexSignature ? `[${JSON.stringify(_.keyTypes)}]` : `.${_.keyName}`, _]),
  )
}

/** An unnamed set operation with one member is printed as that member */
function withoutWrapper(ast: AST): AST {
  while ((ast.type === 'UNION' || ast.type === 'INTERSECTION') && ast.params.length === 1 && !hasStandaloneName(ast)) {
    ast = ast.params[0]
  }
  return ast
}
