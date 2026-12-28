import {AST, hasStandaloneName, TArray, TTuple} from './types/AST'

/**
 * Whether TypeScript would say that a tuple with a `spreadParam` "circularly references itself" (TS2456), as in
 *
 *     type A = string | [string, ...[A][]]
 *
 * It can work out the items of an array or tuple later, once it knows what `A` is, and only does so if
 *
 * - one of them is a named type, or a union or intersection with one, and
 * - the array or tuple isn't itself in the `...` of another tuple. That is what is wrong here with `[A]`.
 *
 * @see https://github.com/microsoft/TypeScript/blob/v5.9.3/src/compiler/checker.ts (`isDeferredTypeReferenceNode`)
 */
export function isCircularTuple(tuple: TTuple): boolean {
  const {spreadParam} = tuple
  if (!spreadParam || hasStandaloneName(spreadParam) || isDeferred(tuple)) {
    return false
  }
  // What is in a `...` and what isn't are looked at separately, as only the latter can wait
  const seen = {inRest: new Set<AST>(), elsewhere: new Set<AST>()}
  const isNeededFor = (ast: AST, isInRest: boolean): boolean => {
    if (hasStandaloneName(ast)) {
      isInRest = false // it is declared elsewhere
    }
    if ((ast.type === 'ARRAY' || ast.type === 'TUPLE') && !isInRest && isDeferred(ast)) {
      return false
    }
    const seenHere = isInRest ? seen.inRest : seen.elsewhere
    if (seenHere.has(ast) || (ast === spreadParam && seen.inRest.size)) {
      return ast === spreadParam
    }
    seenHere.add(ast)
    switch (ast.type) {
      case 'ARRAY':
        return isNeededFor(ast.params, isInRest)
      case 'INTERSECTION':
      case 'UNION':
        return ast.params.some(_ => isNeededFor(_, isInRest))
      case 'TUPLE':
        return (
          ast.params.some(_ => isNeededFor(_, isInRest)) ||
          (ast.spreadParam !== undefined && isNeededFor(ast.spreadParam, true))
        )
      default:
        return false // TypeScript always works out the properties of an object later
    }
  }
  return isNeededFor(spreadParam, true)
}

function isDeferred(ast: TArray | TTuple): boolean {
  const items = ast.type === 'ARRAY' ? [ast.params] : ast.spreadParam ? [...ast.params, ast.spreadParam] : ast.params
  return items.some(isNamedInPart)
}

function isNamedInPart(ast: AST): boolean {
  return (
    hasStandaloneName(ast) || ((ast.type === 'INTERSECTION' || ast.type === 'UNION') && ast.params.some(isNamedInPart))
  )
}
