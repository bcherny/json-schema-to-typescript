import type {KeyTemplate} from '../keyPatterns'
import {JSONSchema4Type} from 'json-schema'
import type {Naming} from '../names'
import type {JSONSchemaOrigin, SchemaSource} from './JSONSchema'

export type AST_TYPE = AST['type']

export type AST =
  | TAny
  | TArray
  | TBoolean
  | TEnum
  | TInterface
  | TNamedInterface
  | TIntersection
  | TLiteral
  | TNever
  | TNumber
  | TNull
  | TObject
  | TString
  | TTuple
  | TUnion
  | TUnknown
  | TCustomType

export interface AbstractAST {
  comment?: string
  keyName?: string
  /** The name that its schema asks for, until `assignNames` settles which one it gets */
  standaloneName?: string
  naming?: Naming
  /**
   * It only has a name so as not to be written many times (see `declareRepeatedItems`). It is declared as an alias of what
   * would be written otherwise, never as an `interface`, which TypeScript is stricter about.
   */
  isRepeatedItem?: boolean
  type: AST_TYPE
  /** A text says what to use instead */
  deprecated?: boolean | string
  /**
   * Set on ASTs produced from `unreachableDefinitions`, so the generator knows to declare
   * them even though they aren't the root type and aren't reachable via `$ref`.
   */
  isUnreachableDefinition?: boolean
  /**
   * The file and JSON Pointer this type's schema was read from. Only set in `imports`
   * mode, where the generator uses it to import a type its own file declares instead of
   * declaring a copy.
   */
  source?: SchemaSource
  /** Where from, for each type that this one stands for (see `mergeSameTypes`) */
  mergedSources?: SchemaSource[]
  /** Where the schema is from, if from another file: see `ExternalOrigin` */
  externalOrigin?: JSONSchemaOrigin
  /** What `comment` was before it said which `patternProperties` the type is of */
  ownComment?: {comment?: string}
  /** The same for each type that this one stands for */
  mergedOrigins?: (JSONSchemaOrigin | undefined)[]
}

export type ASTWithComment = AST & {comment: string}
export type ASTWithName = AST & {keyName: string}
export type ASTWithStandaloneName = AST & {standaloneName: string}

export function hasComment(ast: AST): ast is ASTWithComment {
  return (
    ('comment' in ast && ast.comment != null && ast.comment !== '') || ('deprecated' in ast && Boolean(ast.deprecated))
  )
}

/**
 * A literal, or a union of nothing but literals: what a `const` or an inline `enum` parses to.
 */
export function isLiteralUnion(ast: AST): boolean {
  return ast.type === 'LITERAL' || (ast.type === 'UNION' && ast.params.every(_ => _.type === 'LITERAL'))
}

/** What a union stands for, or an intersection of one: `membersOf` without what it doesn't print */
function alternativesOf(ast: AST): AST[] {
  return ast.type === 'UNION' || (ast.type === 'INTERSECTION' && ast.params.length === 1) ? ast.params : []
}

/** Whether `ast` is a union with a string literal in it, or in a union that is a member of it */
export function listsStrings(ast: AST, seen = new Set<AST>()): boolean {
  if (seen.has(ast)) {
    return false
  }
  seen.add(ast)
  return alternativesOf(ast).some(_ => (_.type === 'LITERAL' && typeof _.params === 'string') || listsStrings(_, seen))
}

/** Whether a union that is printed with `(string & {})` is a part of `ast`, outside of other interfaces */
export function hasOpenUnion(ast: AST): boolean {
  const parts = new Set([ast])
  for (const part of parts) {
    if (listsStrings(part) && alternativesOf(part).some(_ => _.type === 'STRING')) {
      return true
    }
    if (part.type !== 'INTERFACE' || !hasStandaloneName(part)) {
      membersOf(part).forEach(_ => parts.add(_))
    }
  }
  return false
}

/** Whether `ast` is a union of string literals and `string`, which accepts every string and no other value */
export function isOpenEnum(ast: AST): boolean {
  const members = new Set([ast])
  for (const member of members) {
    const alternatives = alternativesOf(member)
    if (alternatives.length) {
      alternatives.forEach(_ => members.add(_))
    } else if (member.type !== 'STRING' && !(member.type === 'LITERAL' && typeof member.params === 'string')) {
      return false
    }
  }
  return listsStrings(ast) && [...members].some(_ => _.type === 'STRING')
}

export function hasStandaloneName(ast: AST): ast is ASTWithStandaloneName {
  return 'standaloneName' in ast && ast.standaloneName != null && ast.standaloneName !== ''
}

/** The types that `ast` refers to */
export function membersOf(ast: AST): AST[] {
  switch (ast.type) {
    case 'ARRAY':
      return [ast.params]
    case 'INTERFACE':
      return ast.params.map(_ => _.ast).concat(ast.superTypes)
    case 'INTERSECTION':
    case 'UNION':
      return ast.dropped ? ast.params.concat(ast.dropped) : ast.params
    case 'TUPLE':
      return ast.spreadParam ? ast.params.concat(ast.spreadParam) : ast.params
    default:
      return []
  }
}

// TODO: More clearly disambiguate standalone names vs. aliased names instead.
// Note: enums are kept as-is — an ENUM without its standaloneName is unrenderable.
export function omitStandaloneName<A extends AST>(ast: A): A {
  switch (ast.type) {
    case 'ENUM':
      return ast
    default: {
      const unnamed = {...ast}
      delete unnamed.standaloneName
      return unnamed
    }
  }
}

////////////////////////////////////////////     types

export interface TAny extends AbstractAST {
  type: 'ANY'
}

export interface TArray extends AbstractAST {
  type: 'ARRAY'
  params: AST
  /** The array schema is annotated `readOnly: true` */
  isReadOnly?: boolean
}

export interface TBoolean extends AbstractAST {
  type: 'BOOLEAN'
}

export interface TEnum extends AbstractAST {
  standaloneName: string
  type: 'ENUM'
  params: TEnumParam[]
}

export interface TEnumParam {
  ast: AST
  keyName: string
}

export interface TInterface extends AbstractAST {
  type: 'INTERFACE'
  params: TInterfaceParam[]
  superTypes: TNamedInterface[]
  /**
   * The types of its `patternProperties`, which are in `params` as part of an index signature. `isInKeyType`: the
   * index signature or property is for the keys that match the pattern and no others
   */
  patternProperties?: {ast: AST; pattern: string; isInKeyType: boolean}[]
}

export interface TNamedInterface extends TInterface {
  standaloneName: string
}

export interface TNever extends AbstractAST {
  type: 'NEVER'
}

export interface TInterfaceParam {
  ast: AST
  keyName: string
  isRequired: boolean
  isPatternProperty: boolean
  isUnreachableDefinition: boolean
  // True for the synthesized `[k: string]` index signature param, as opposed to a
  // named property that happens to be called "[k: string]".
  isIndexSignature: boolean
  /** Of an index signature: the keys that it is for, if not all: ``[k: `x-${string}`]`` */
  keyTypes?: readonly KeyTemplate[]
  // The property schema is annotated `readOnly: true` (for the index signature: every
  // schema folded into it is)
  isReadOnly?: boolean
  /** What to say about the property, where its type is declared with a comment of its own */
  comment?: string
  deprecated?: boolean | string
  // For one of the schema's own `properties`: the patterns of its `patternProperties`. The schemas
  // folded into the index signature apply to this property only if it matches one of these.
  siblingPatterns?: string[]
  /** It has no schema in `properties`: `patternProperties` or `propertyNames` list its key */
  isListed?: boolean
  // Its schema is written elsewhere, and this property has a `$ref` to it
  isReference?: boolean
}

interface SetOperation {
  params: AST[]
  /**
   * Former `params` that the optimizer left out for being the same as another. One may hold types that its text
   * doesn't mention, which are there to be declared (nested definitions, the types of `patternProperties`).
   */
  dropped?: AST[]
}

export interface TIntersection extends AbstractAST, SetOperation {
  type: 'INTERSECTION'
}

export interface TLiteral extends AbstractAST {
  params: JSONSchema4Type
  type: 'LITERAL'
}

export interface TNumber extends AbstractAST {
  type: 'NUMBER'
}

export interface TNull extends AbstractAST {
  type: 'NULL'
}

export interface TObject extends AbstractAST {
  type: 'OBJECT'
}

export interface TString extends AbstractAST {
  type: 'STRING'
}

export interface TTuple extends AbstractAST {
  type: 'TUPLE'
  params: AST[]
  spreadParam?: AST
  minItems: number
  maxItems?: number
  /** The array schema is annotated `readOnly: true` */
  isReadOnly?: boolean
}

export interface TUnion extends AbstractAST, SetOperation {
  type: 'UNION'
  /** Made to fold several `patternProperties` into one index signature */
  isOfPatterns?: boolean
}

export interface TUnknown extends AbstractAST {
  type: 'UNKNOWN'
}

export interface TCustomType extends AbstractAST {
  type: 'CUSTOM_TYPE'
  params: string
}

////////////////////////////////////////////     literals

export const T_ANY: TAny = {
  type: 'ANY',
}

export const T_ANY_ADDITIONAL_PROPERTIES: TAny & ASTWithName = {
  keyName: '[k: string]',
  type: 'ANY',
}

export const T_UNKNOWN: TUnknown = {
  type: 'UNKNOWN',
}

export const T_UNKNOWN_ADDITIONAL_PROPERTIES: TUnknown & ASTWithName = {
  keyName: '[k: string]',
  type: 'UNKNOWN',
}

export const T_NEVER_ADDITIONAL_PROPERTIES: TNever & ASTWithName = {
  keyName: '[k: string]',
  type: 'NEVER',
}

/**
 * `any`, `unknown`, or a set operation over nothing but those (which is printed as its member) --
 * not one with no members at all, which the generator prints as an open object or `never`. A set
 * operation can be its own member (`allOf: [{$ref: '#'}]`): one met again matches nothing more.
 */
export function matchesAnything(ast: AST, seen = new Set<AST>()): boolean {
  switch (ast.type) {
    case 'ANY':
    case 'UNKNOWN':
      return true
    case 'INTERSECTION':
    case 'UNION':
      if (seen.has(ast)) {
        return false
      }
      seen.add(ast)
      return ast.params.length > 0 && ast.params.every(_ => matchesAnything(_, seen))
    default:
      return false
  }
}
