import {isAny, isPrinted, isReadonly, isUnknown, setOperationMember} from './generator'
import {Options} from './index'
import {AST, hasStandaloneName, membersOf, TInterface, TInterfaceParam} from './types/AST'

/** `ast` and all that it extends (which may not be objects) */
export function withBases(ast: TInterface): Set<TInterface> {
  const all = new Set([ast])
  for (const one of all) {
    if (one.type === 'INTERFACE') {
      one.superTypes.forEach(_ => all.add(_))
    } else {
      all.delete(one)
    }
  }
  return all
}

export function extendsItself(ast: TInterface): boolean {
  return ast.superTypes.some(_ => withBases(_).has(ast))
}

/** The properties of `ast`. Its own replace those of its bases */
export function propertiesOf(ast: TInterface): Map<string, TInterfaceParam> {
  const properties = new Map<string, TInterfaceParam>()
  for (const {params} of withBases(ast)) {
    for (const param of params) {
      if (isPrinted(param) && !param.isIndexSignature && !properties.has(param.keyName)) {
        properties.set(param.keyName, param)
      }
    }
  }
  return properties
}

export type TypeComparison = ReturnType<typeof compareTypes>

/** Compares types as TypeScript does for an `interface` and what it extends. If the answer is hard to tell, it is no */
export function compareTypes(options: Options) {
  const isReadonlyIn = (_: {isReadOnly?: boolean}) => isReadonly(_.isReadOnly, options)

  /** Whether an interface may have the property `param` where its base has `inherited` */
  function mayReplace(param: TInterfaceParam, inherited: TInterfaceParam): boolean {
    if (inherited.isRequired && !param.isRequired) {
      return false
    }
    const [ast, other] = [param.ast, inherited.ast]
    return param.isListed
      ? isAny(ast) || isAny(other) || isUnknown(other) || isSameType(ast, other)
      : // (a `tsType` is up to who wrote it)
        fits(ast, other)
  }

  function isSameProperty(a: TInterfaceParam, b: TInterfaceParam): boolean {
    return a.isRequired === b.isRequired && isReadonlyIn(a) === isReadonlyIn(b) && isSameType(a.ast, b.ast)
  }

  /** Whether a value of type `ast` is one of type `other` */
  const fits = rememberPairs((ast, other) => {
    if (isAny(other) || isUnknown(other) || (isAny(ast) && other.type !== 'NEVER') || isSameType(ast, other)) {
      return true
    }
    if (ast.type === 'UNION') {
      return ast.params.every(_ => fits(_, other))
    }
    if (other.type === 'UNION') {
      return other.params.some(_ => fits(ast, _))
    }
    if (other.type === 'INTERSECTION') {
      return other.params.length > 0 && other.params.every(_ => fits(ast, _))
    }
    if (ast.type === 'CUSTOM_TYPE' || other.type === 'CUSTOM_TYPE') {
      return true
    }
    switch (ast.type) {
      case 'ARRAY':
      case 'TUPLE':
        return (
          other.type === 'ARRAY' &&
          (!isReadonlyIn(ast) || isReadonlyIn(other)) &&
          // (such a tuple is printed with `...unknown[]`)
          !(ast.type === 'TUPLE' && !ast.spreadParam && ast.minItems > ast.params.length) &&
          membersOf(ast).every(_ => fits(_, other.params))
        )
      case 'ENUM':
        return (other.type === 'NUMBER' || other.type === 'STRING') && ast.params.every(_ => fits(_.ast, other))
      case 'INTERFACE':
        return isMoreOf(ast, other)
      case 'INTERSECTION':
        // (`boolean & {…}` is no object to TypeScript)
        return ast.params.every(_ => _.type === 'INTERFACE') && ast.params.some(_ => fits(_, other))
      case 'LITERAL':
        return ast.params === null
          ? other.type === 'NULL'
          : ['BOOLEAN', 'NUMBER', 'STRING'].includes(other.type) && typeof ast.params === other.type.toLowerCase()
      default:
        return false
    }
  })

  /** Whether `ast` extends `other`, or has all that is in it */
  function isMoreOf(ast: TInterface, other: AST): boolean {
    const types = [...withBases(ast)]
    // (what extends itself may lack some of its bases: see `intersectWithBases`)
    if (other.type !== 'INTERFACE' || types.some(extendsItself)) {
      return false
    }
    if (hasStandaloneName(ast) && types.some(_ => isSameType(_, other))) {
      return true
    }
    const parts = [...withBases(other)]
    if (parts.some(_ => _.superTypes.some(base => base.type !== 'INTERFACE'))) {
      return false
    }
    const own = propertiesOf(ast)
    const members = parts.flatMap(_ => _.params.filter(isPrinted))
    const signatures = members.filter(_ => _.isIndexSignature)
    const isForAll = (_: TInterfaceParam) => _.isIndexSignature && !_.keyTypes
    return (
      members.every(_ => _.isIndexSignature || (own.has(_.keyName) && mayReplace(own.get(_.keyName)!, _))) &&
      signatures.every(_ => isForAll(_) && (isAny(_.ast) || isUnknown(_.ast))) &&
      // (TypeScript doesn't take an `interface` for one with a signature, unless that has one too)
      (!signatures.length ||
        ast.params.some(isForAll) ||
        ((!hasStandaloneName(ast) || !!ast.isRepeatedItem) && !ast.superTypes.length))
    )
  }

  /** Whether TypeScript finds them identical */
  const isSameType = rememberPairs((first, second) => {
    const [a, b] = [setOperationMember(first), setOperationMember(second)]
    if (a === b) {
      return true
    }
    // (a `$ref` with a description of its own is another node, but the same type)
    if (hasStandaloneName(a) || hasStandaloneName(b)) {
      return a.standaloneName === b.standaloneName
    }
    switch (a.type) {
      case 'ARRAY':
        return b.type === 'ARRAY' && isReadonlyIn(a) === isReadonlyIn(b) && isSameType(a.params, b.params)
      case 'CUSTOM_TYPE':
      case 'LITERAL':
        return b.type === a.type && a.params === b.params
      case 'INTERFACE': {
        if (b.type !== 'INTERFACE') {
          return false
        }
        const [params, others] = [a, b].map(_ => _.params.filter(isPrinted))
        return (
          params.length === others.length &&
          params.every(_ => others.some(other => isSameMember(_, other))) &&
          areSameTypes(a.superTypes, b.superTypes)
        )
      }
      case 'INTERSECTION':
        return b.type === 'INTERSECTION' && areSameTypes(a.params, b.params)
      case 'TUPLE':
        return (
          b.type === 'TUPLE' &&
          isReadonlyIn(a) === isReadonlyIn(b) &&
          a.minItems === b.minItems &&
          a.maxItems === b.maxItems &&
          !a.spreadParam === !b.spreadParam &&
          areSameTypes(membersOf(a), membersOf(b))
        )
      case 'UNION':
        return (
          b.type === 'UNION' &&
          a.params.every(_ => b.params.some(other => isSameType(_, other))) &&
          b.params.every(_ => a.params.some(other => isSameType(other, _)))
        )
      default:
        return a.type === b.type
    }
  })

  function isSameMember(a: TInterfaceParam, b: TInterfaceParam): boolean {
    return (
      a.keyName === b.keyName &&
      a.isIndexSignature === b.isIndexSignature &&
      JSON.stringify(a.keyTypes) === JSON.stringify(b.keyTypes) &&
      isSameProperty(a, b)
    )
  }

  function areSameTypes(some: AST[], others: AST[]): boolean {
    return some.length === others.length && some.every((_, i) => isSameType(_, others[i]))
  }

  /**
   * Whether `a & b` may have no values though the schemas do: TypeScript takes no value of an `enum` for one of another
   * `enum`, nor for a literal
   */
  function haveOtherEnums(a: AST, b: AST): boolean {
    const [parts, others] = [partsOf(a), partsOf(b)]
    if (![...parts, ...others].some(_ => _.type === 'ENUM')) {
      return false
    }
    const values = valuesIn(parts)
    return valuesIn(others).some(_ => values.includes(_)) && !fits(a, b) && !fits(b, a)
  }

  return {fits, haveOtherEnums, isSameProperty, isSameType, mayReplace}
}

/** `compare`, once for each pair. For types that refer to themselves the answer is no, unless something else says yes */
function rememberPairs(compare: (a: AST, b: AST) => boolean): (a: AST, b: AST) => boolean {
  const results = new Map<AST, Map<AST, boolean>>()
  return (a, b) => {
    const ofA = results.get(a) ?? new Map<AST, boolean>()
    results.set(a, ofA)
    if (!ofA.has(b)) {
      ofA.set(b, false) // (for when it gets here again before it is done)
      ofA.set(b, compare(a, b))
    }
    return ofA.get(b)!
  }
}

/** `ast`, what it refers to, what that refers to, and so on */
export function partsOf(ast: AST): Set<AST> {
  const parts = new Set([ast])
  for (const part of parts) {
    membersOf(part).forEach(_ => parts.add(_))
  }
  return parts
}

/** The values that `asts` list */
function valuesIn(asts: Set<AST>): unknown[] {
  return [...asts]
    .flatMap(_ => (_.type === 'ENUM' ? _.params.map(_ => _.ast) : [_]))
    .flatMap(_ => (_.type === 'LITERAL' ? [_.params] : []))
}
