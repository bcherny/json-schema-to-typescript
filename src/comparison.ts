import {isAny, isPrinted, isReadonly, isUnknown, setOperationMember, signatureOf} from './generator'
import {Options} from './index'
import {memoize} from './memoize'
import {AST, hasStandaloneName, membersOf, TInterface, TInterfaceParam, TLiteral, TTuple, TUnion} from './types/AST'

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

/** A `tsType` like `string` or `"a" | "b"`, which is no different from what a schema can say */
const PLAIN_TYPE = /^(\s*(boolean|null|number|string|-?[\d.]+|"[^"\\]*"|'[^'\\]*')\s*(\||$))+$/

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
      ? isAny(ast) || isAny(other) || isUnknown(other) || isIdentical(ast, other)
      : // (a `tsType` is up to who wrote it)
        fits(ast, other)
  }

  function isSameProperty(a: TInterfaceParam, b: TInterfaceParam): boolean {
    return isSameButForType(a, b) && isSameType(a.ast, b.ast)
  }

  function isSameButForType(a: TInterfaceParam, b: TInterfaceParam): boolean {
    return a.isRequired === b.isRequired && isReadonlyIn(a) === isReadonlyIn(b)
  }

  /** Whether a value of type `ast` is one of type `other` */
  const fits = rememberPairs((first, second) => {
    const [ast, other] = [simplify(first), simplify(second)]
    if (isAny(other) || isUnknown(other) || (isAny(ast) && other.type !== 'NEVER') || ast.type === 'NEVER') {
      return true
    }
    if (isSameType(ast, other)) {
      return true
    }
    if (ast.type === 'UNION') {
      return ast.params.every(_ => fits(_, other))
    }
    if (other.type === 'UNION') {
      return (
        hasLiteral(other, ast) ||
        (ast.type === 'BOOLEAN' && BOOLEANS.every(_ => hasLiteral(other, _))) ||
        other.params.some(_ => !areLiterals(ast, _) && fits(ast, _)) ||
        (ast.type === 'INTERSECTION' && isObject(ast) && ast.params.some(_ => fits(_, other)))
      )
    }
    if (other.type === 'INTERSECTION') {
      return other.params.length > 0 && other.params.every(_ => fits(ast, _))
    }
    if (ast.type === 'CUSTOM_TYPE' || other.type === 'CUSTOM_TYPE' || areOtherEnums(ast, other)) {
      return true
    }
    if (ast.type === 'TUPLE' && other.type === 'TUPLE') {
      return isPartOfTuple(ast, other)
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
        return (other.type !== 'INTERFACE' || isObject(ast)) && ast.params.some(_ => fits(_, other))
      case 'LITERAL':
        if (ast.params === null) {
          return other.type === 'NULL'
        }
        if (typeof ast.params === 'object') {
          return isValueOf(ast.params, other)
        }
        return ['BOOLEAN', 'NUMBER', 'STRING'].includes(other.type) && typeof ast.params === other.type.toLowerCase()
      default:
        // (whatever it is called)
        return ast.type === other.type && isPlain(ast)
    }
  })

  /** Whether a `const` that is a list or an object, which is printed as it is, is of type `other` */
  function isValueOf(value: object, other: AST): boolean {
    if (Array.isArray(value)) {
      return other.type === 'ARRAY' && value.every(_ => fits({params: _, type: 'LITERAL'}, other.params))
    }
    return (
      other.type === 'INTERFACE' &&
      !other.superTypes.length &&
      other.params.filter(isPrinted).every(_ => _.isIndexSignature && !_.keyTypes && (isAny(_.ast) || isUnknown(_.ast)))
    )
  }

  function isPartOfTuple(ast: TTuple, other: TTuple): boolean {
    const isOpen = (_: TTuple) => _.spreadParam !== undefined && _.maxItems === undefined
    const lengthOf = (_: TTuple) => Math.max(_.params.length, (_.spreadParam && _.maxItems) ?? 0)
    const [length, otherLength] = [lengthOf(ast), lengthOf(other)]
    return (
      (!isReadonlyIn(ast) || isReadonlyIn(other)) &&
      ast.minItems >= other.minItems &&
      // (such a tuple is printed with `...unknown[]`)
      ast.minItems <= length &&
      // (one that is very long is printed with optional items)
      Math.max(length, otherLength) <= 100 &&
      (isOpen(other) ? !isOpen(ast) || length >= otherLength : !isOpen(ast) && length <= otherLength) &&
      Array.from({length}, (_, i) => i).every(i =>
        fits(ast.params[i] ?? ast.spreadParam, other.params[i] ?? other.spreadParam),
      ) &&
      (!isOpen(ast) || fits(ast.spreadParam!, other.spreadParam!))
    )
  }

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
    // (an optional property may be missing, unless `ast` allows that key with any type, or has nothing of `other`)
    const mayLack =
      !types.some(_ => _.params.some(_ => _.isIndexSignature)) &&
      (signatures.length > 0 || members.some(_ => own.has(_.keyName)))
    return (
      members.every(_ => {
        const param = own.get(_.keyName)
        return _.isIndexSignature || (param ? mayReplace(param, _) : mayLack && !_.isRequired)
      }) &&
      signatures.every(
        _ =>
          isForAll(_) &&
          (isAny(_.ast) ||
            isUnknown(_.ast) ||
            (!other.superTypes.length && ast.params.some(own => isForAll(own) && fitsSignature(own, ast, _, other)))),
      ) &&
      // (TypeScript doesn't take an `interface` for one with a signature, unless that has one too)
      (!signatures.length ||
        ast.params.some(isForAll) ||
        ((!hasStandaloneName(ast) || !!ast.isRepeatedItem) && !ast.superTypes.length))
    )
  }

  const signature = (_: TInterfaceParam, ast: TInterface) => signatureOf(_, ast, options)

  /** Whether an interface may have the `[k: string]` of `ast` where its base has the one of `other` */
  function fitsSignature(
    own: TInterfaceParam,
    ast: TInterface,
    inherited: TInterfaceParam,
    other: TInterface,
  ): boolean {
    const [a, b] = [signature(own, ast), signature(inherited, other)]
    return fits(a.type, b.type) && (b.mayBeUndefined || !a.mayBeUndefined)
  }

  function isSameSignature(a: TInterfaceParam, ofA: TInterface, b: TInterfaceParam, ofB: TInterface): boolean {
    const [some, other] = [signature(a, ofA), signature(b, ofB)]
    return isSameType(some.type, other.type) && some.mayBeUndefined === other.mayBeUndefined
  }

  /** The values of each union, as comparing each with each takes long for thousands */
  const literalsOf = memoize(
    (union: TUnion) => new Set(union.params.flatMap(_ => (_.type === 'LITERAL' ? [valueOf(_)] : []))),
  )

  function hasLiteral(union: TUnion, ast: AST): boolean {
    return ast.type === 'LITERAL' && literalsOf(union).has(valueOf(ast))
  }

  /**
   * Whether `a & b` may have no values though the schemas do, because one is a `tsType`, like `Date`, or an `enum` where
   * the other lists values too: TypeScript takes no value of an `enum` for a literal or for one of another `enum`
   */
  function differInTypeScript(a: AST, b: AST): boolean {
    if ([a, b].some(_ => isAny(_) || isUnknown(_))) {
      return false
    }
    const [some, others] = [valuesIn(a), valuesIn(b)]
    const listsOthers = (types: AST[], name: string) =>
      types.some(_ => _.type === 'LITERAL' || (_.type === 'ENUM' && _.standaloneName !== name))
    return (
      some.some(_ => _.type === 'ENUM' && listsOthers(others, _.standaloneName)) ||
      others.some(_ => _.type === 'ENUM' && listsOthers(some, _.standaloneName)) ||
      ([...some, ...others].some(_ => _.type === 'CUSTOM_TYPE' && !PLAIN_TYPE.test(_.params)) && !isSameType(a, b))
    )
  }

  /** Whether TypeScript finds them identical */
  const isIdentical = rememberPairs((a, b) => isSame(a, b, isIdentical))

  /** The same, but leaves it to TypeScript to say that an `enum` is not the same as another or a list of values */
  const isSameType = rememberPairs((a, b) => areOtherEnums(simplify(a), simplify(b)) || isSame(a, b, isSameType))

  function isSame(first: AST, second: AST, isSameType: (a: AST, b: AST) => boolean): boolean {
    const [a, b] = [simplify(first), simplify(second)]
    const areSameTypes = (some: AST[], others: AST[]) =>
      some.length === others.length && some.every((_, i) => isSameType(_, others[i]))
    if (a === b) {
      return true
    }
    if (isPlain(a) || isPlain(b)) {
      return a.type === b.type || (isNull(a) && isNull(b))
    }
    // (a `$ref` with a description of its own is another node, but the same type)
    const isNamed = (_: AST) => hasStandaloneName(_) && !_.isRepeatedItem
    if (isNamed(a) && isNamed(b) && a.standaloneName === b.standaloneName) {
      return true
    }
    switch (a.type) {
      case 'ARRAY':
        return b.type === 'ARRAY' && isReadonlyIn(a) === isReadonlyIn(b) && isSameType(a.params, b.params)
      case 'CUSTOM_TYPE':
        return b.type === 'CUSTOM_TYPE' && a.params === b.params
      case 'LITERAL':
        return b.type === 'LITERAL' && valueOf(a) === valueOf(b)
      case 'INTERFACE': {
        if (b.type !== 'INTERFACE') {
          return false
        }
        const [params, others] = [a, b].map(_ => _.params.filter(isPrinted))
        return (
          // (one with a name may be an `interface … extends`, and one without is an intersection)
          (isNamed(a) === isNamed(b) || !a.superTypes.length) &&
          params.length === others.length &&
          params.every(_ =>
            others.some(other => isSameKey(_, other) && isSameButForType(_, other) && isSameType(_.ast, other.ast)),
          ) &&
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
          a.params.every(
            _ => hasLiteral(b, _) || b.params.some(other => !areLiterals(_, other) && isSameType(_, other)),
          ) &&
          b.params.every(
            _ => hasLiteral(a, _) || a.params.some(other => !areLiterals(_, other) && isSameType(other, _)),
          )
        )
      case 'ENUM':
        return false
      default:
        return a.type === b.type
    }
  }

  return {
    differInTypeScript,
    fits,
    fitsSignature,
    isIdentical,
    isSameProperty,
    isSameSignature,
    mayReplace,
    signatureOf: signature,
  }
}

const BOOLEANS: TLiteral[] = [
  {params: true, type: 'LITERAL'},
  {params: false, type: 'LITERAL'},
]

/** `ast`, or what TypeScript takes it for: `true | false` is `boolean`, and so is the `tsType` with that text */
function simplify(ast: AST): AST {
  const type = setOperationMember(ast)
  if (type.type === 'UNION' && type.params.length === 2 && BOOLEANS.every(_ => type.params.some(isSameValueAs(_)))) {
    return {type: 'BOOLEAN'}
  }
  if (type.type === 'CUSTOM_TYPE' && /^\s*(boolean|null|number|string)\s*$/.test(type.params)) {
    return {type: type.params.trim().toUpperCase() as 'BOOLEAN' | 'NULL' | 'NUMBER' | 'STRING'}
  }
  return type
}

function isSameValueAs({params}: TLiteral): (ast: AST) => boolean {
  return _ => _.type === 'LITERAL' && _.params === params
}

function isSameKey(a: TInterfaceParam, b: TInterfaceParam): boolean {
  return (
    a.keyName === b.keyName &&
    a.isIndexSignature === b.isIndexSignature &&
    JSON.stringify(a.keyTypes) === JSON.stringify(b.keyTypes)
  )
}

/** Whether it has only objects */
function isObject(ast: AST): boolean {
  return (
    ast.type === 'INTERFACE' || ((ast.type === 'INTERSECTION' || ast.type === 'UNION') && ast.params.every(isObject))
  )
}

/**
 * Whether one is a TypeScript `enum` and the other lists values too. They have no value in common for TypeScript, so
 * `a & b` would be `never`. As for a `tsType`, it is up to who wrote the `tsEnumNames` that they fit
 */
function areOtherEnums(a: AST, b: AST): boolean {
  const listsValues = (_: AST) => _.type === 'ENUM' || _.type === 'LITERAL'
  return (a.type === 'ENUM' || b.type === 'ENUM') && listsValues(a) && listsValues(b)
}

function areLiterals(a: AST, b: AST): boolean {
  return a.type === 'LITERAL' && b.type === 'LITERAL'
}

/** (Two objects or lists with the same content are the same value) */
function valueOf({params}: TLiteral): unknown {
  return typeof params === 'object' && params !== null ? `${typeof params}${JSON.stringify(params)}` : params
}

function isPlain({type}: AST): boolean {
  return ['BOOLEAN', 'NULL', 'NUMBER', 'OBJECT', 'STRING'].includes(type)
}

function isNull(ast: AST): boolean {
  return ast.type === 'NULL' || (ast.type === 'LITERAL' && ast.params === null)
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
export function partsOf(ast: AST, isOpened: (ast: AST) => boolean = () => true): Set<AST> {
  const parts = new Set([ast])
  for (const part of parts) {
    if (isOpened(part)) {
      membersOf(part).forEach(_ => parts.add(_))
    }
  }
  return parts
}

/** The types in the unions, intersections and lists that `ast` is made of */
function valuesIn(ast: AST): AST[] {
  return [...partsOf(ast, _ => _.type !== 'INTERFACE')]
}
