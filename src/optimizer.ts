import {Options} from '.'
import {keepSharedDefaults} from './defaults'
import {generateType} from './generator'
import {
  AST,
  hasComment,
  hasStandaloneName,
  isLiteralUnion,
  isOpenEnum,
  matchesAnything,
  omitStandaloneName,
  T_ANY,
  T_UNKNOWN,
  TAny,
  TIntersection,
  TUnion,
  TUnknown,
} from './types/AST'
import {log} from './utils'

/**
 * What each node visited so far optimized to, or undefined while its `optimize` has yet to return:
 * a recursive type can be reached, and rendered, from inside itself before that
 */
type Processed = Map<AST, AST | undefined>

/**
 * `processed` maps each node already visited to what it optimized to, so that a node reached
 * from several places (a definition with more than one referrer) optimizes to one node, not one
 * per referrer -- which matters when the result is a new node rather than the input, mutated.
 */
export function optimize(ast: AST, options: Options, processed: Processed = new Map()): AST {
  const done = processed.get(ast)
  if (done !== undefined || processed.has(ast)) {
    return done ?? ast // a node reached again through itself (a cycle) stays as it is
  }
  processed.set(ast, undefined)
  const optimized = optimizeNode(ast, options, processed)
  processed.set(ast, optimized)
  return optimized
}

function optimizeNode(ast: AST, options: Options, processed: Processed): AST {
  switch (ast.type) {
    case 'ARRAY':
      return Object.assign(ast, {
        params: optimize(ast.params, options, processed),
      })
    case 'INTERFACE':
      return Object.assign(ast, {
        params: ast.params.map(_ => Object.assign(_, {ast: optimize(_.ast, options, processed)})),
        superTypes: ast.superTypes.map(_ => optimize(_, options, processed)),
      })
    case 'TUPLE':
      return Object.assign(ast, {
        params: ast.params.map(_ => optimize(_, options, processed)),
        spreadParam: ast.spreadParam && optimize(ast.spreadParam, options, processed),
      })
    case 'INTERSECTION':
    case 'UNION':
      // Start with the leaves...
      const optimizedAST = Object.assign(ast, {
        params: ast.params.map(_ => optimize(_, options, processed)),
      })

      // [A | (B | C)] -> [A | B | C]: an unnamed set operation of the same kind, nested, only adds
      // parentheses -- its members accept exactly what they accept one level up. A described
      // `const` / inline `enum` branch stays whole: its description belongs to it as one member,
      // and flattening would scatter or drop it
      const nested = (_: AST): _ is TIntersection | TUnion =>
        _.type === optimizedAST.type &&
        !hasStandaloneName(_) &&
        !(hasComment(_) && isLiteralUnion(_)) &&
        _ !== optimizedAST
      if (optimizedAST.params.some(nested)) {
        log('cyan', 'optimizer', '[A | (B | C)] -> [A | B | C]', optimizedAST)
        drop(optimizedAST, ...optimizedAST.params.filter(nested).flatMap(_ => _.dropped ?? []))
        optimizedAST.params = optimizedAST.params.flatMap(_ => (nested(_) ? _.params : [_]))
      }

      // [A] -> A is the generator's job (it prints a one-member set operation as that member):
      // nothing below has two members to work with, and trading the node for a bare `any`
      // would lose the member's name and the comment of whatever holds it
      if (optimizedAST.params.length === 1) {
        return optimizedAST
      }

      // [A & B & Unknown] -> [A & B], since a member that matches anything doesn't narrow an intersection
      if (optimizedAST.type === 'INTERSECTION') {
        const constrained = optimizedAST.params.filter(_ => !matchesAnything(_))
        if (constrained.length > 0 && constrained.length < optimizedAST.params.length) {
          log('cyan', 'optimizer', '[A & B & Unknown] -> [A & B]', optimizedAST)
          optimizedAST.params = constrained
        }

        // [("a" | string) & string] -> ["a" | string], for editors to suggest "a": see `generateMember`
        const isString = (_: AST) => _.type === 'STRING' && !hasStandaloneName(_)
        // (a deprecated one says so where a union has it as a member: see `memberComment`)
        if (!optimizedAST.deprecated && optimizedAST.params.some(isString) && optimizedAST.params.some(isOpenEnum)) {
          log('cyan', 'optimizer', '[("a" | string) & string] -> ["a" | string]', optimizedAST)
          optimizedAST.params = optimizedAST.params.filter(_ => !isString(_))
        }
      }

      // [A | never] -> [A]
      if (optimizedAST.type === 'UNION') {
        const isEmpty = (_: AST) => _.type === 'NEVER' && !hasStandaloneName(_)
        if (optimizedAST.params.some(isEmpty) && !optimizedAST.params.every(isEmpty)) {
          log('cyan', 'optimizer', '[A | never] -> [A]', optimizedAST)
          optimizedAST.params = optimizedAST.params.filter(_ => !isEmpty(_))
        }
      }

      // [A, B, C, Any] -> Any
      if (optimizedAST.params.some(_ => _.type === 'ANY')) {
        log('cyan', 'optimizer', '[A, B, C, Any] -> Any', optimizedAST)
        return collapse(optimizedAST, T_ANY)
      }

      // [A, B, C, Unknown] -> Unknown
      if (optimizedAST.params.some(_ => _.type === 'UNKNOWN')) {
        log('cyan', 'optimizer', '[A, B, C, Unknown] -> Unknown', optimizedAST)
        return collapse(optimizedAST, T_UNKNOWN)
      }

      // [A (named), A] -> [A (named)]
      if (optimizedAST.params.some(_ => _.standaloneName !== undefined)) {
        const [first, ...rest] = optimizedAST.params
        const type = generateStructuralType(first, options, processed)
        if (rest.every(_ => generateStructuralType(_, options, processed) === type)) {
          log('cyan', 'optimizer', '[A (named), A] -> [A (named)]', optimizedAST)
          drop(optimizedAST, ...optimizedAST.params.filter(_ => _.standaloneName === undefined))
          const [named, unnamed] = [true, false].map(is =>
            optimizedAST.params.filter(_ => (_.standaloneName !== undefined) === is),
          )
          // (in an intersection, the name is of a type that says its own)
          if (optimizedAST.type === 'UNION') {
            named.forEach(kept => unnamed.forEach(_ => keepSharedDefaults(kept, _)))
          }
          optimizedAST.params = named
        }
      }

      // [A, B, B] -> [A, B]
      const types = new Map<string, AST>()
      const params = optimizedAST.params.filter(_ => {
        const type = generateType(_, options)
        const same = types.get(type)
        if (same) {
          if (optimizedAST.type === 'UNION' || !hasStandaloneName(same)) {
            keepSharedDefaults(same, _, optimizedAST.type === 'INTERSECTION')
          }
          return false
        }
        types.set(type, _)
        return true
      })
      if (params.length !== optimizedAST.params.length) {
        log('cyan', 'optimizer', '[A, B, B] -> [A, B]', optimizedAST)
        drop(optimizedAST, ...optimizedAST.params.filter(_ => !params.includes(_)))
        optimizedAST.params = params
      }

      return Object.assign(optimizedAST, {
        params: optimizedAST.params.map(_ => optimize(_, options, processed)),
      })
    default:
      return ast
  }
}

/** Notes that `ast` is without `members`, which are the same as others of its members */
function drop(ast: TIntersection | TUnion, ...members: AST[]): void {
  if (members.length) {
    ast.dropped = [...(ast.dropped ?? []), ...members]
  }
}

/**
 * Makes `ast` a type without members: what names, documents and places it stays, so that a root (or definition) whose
 * set operation matches anything is still declared, as an alias. It stays the same node, since a recursive type holds it
 * already: with a new one, the type would be declared twice.
 */
function collapse(ast: TIntersection | TUnion, to: TAny | TUnknown): AST {
  const {params: _params, dropped: _dropped, ...rest} = ast
  for (const key of Object.keys(ast)) {
    delete ast[key as keyof typeof ast]
  }
  return Object.assign(ast, rest, to)
}

const structuralTypes = new WeakMap<AST, string>()

/**
 * The type `ast` renders as with its standalone name left out. `omitStandaloneName` returns a
 * copy that the memoized `generateType` has never seen, so that is a full render every time, and
 * the same named type sits in many unions: keep the result, once the node is settled.
 */
function generateStructuralType(ast: AST, options: Options, processed: Processed): string {
  const cached = structuralTypes.get(ast)
  if (cached !== undefined) {
    return cached
  }
  const type = generateType(omitStandaloneName(ast), options)
  if (processed.get(ast) !== undefined && !rendersFromOtherNodes(ast)) {
    structuralTypes.set(ast, type)
  }
  return type
}

/**
 * An interface with a typed index signature widens that signature over the *current* members of its
 * sibling and supertype properties (generateIndexSignatureType), and the optimizer can still rewrite
 * those after this node has settled -- a supertype it has not reached yet, an enclosing union it is
 * part-way through -- so its structural render is not a function of this node alone. (Everything
 * else a render reads is either this node's own fields or a child's memoized render.)
 */
function rendersFromOtherNodes(ast: AST): boolean {
  return (
    ast.type === 'INTERFACE' &&
    ast.params.some(_ => _.isIndexSignature && _.ast.type !== 'ANY' && _.ast.type !== 'UNKNOWN')
  )
}
