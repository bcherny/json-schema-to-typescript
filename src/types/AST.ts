import {JSONSchema4Type} from 'json-schema'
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
  standaloneName?: string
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
  /** Where the schema is from, if from another file: see `ExternalOrigin` */
  externalOrigin?: JSONSchemaOrigin
  /** Whether that file declares it by its `standaloneName`, so that this file doesn't have to */
  isExternal?: boolean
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

export function hasStandaloneName(ast: AST): ast is ASTWithStandaloneName {
  return 'standaloneName' in ast && ast.standaloneName != null && ast.standaloneName !== ''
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
  // The property schema is annotated `readOnly: true` (for the index signature: every
  // schema folded into it is)
  isReadOnly?: boolean
  // For one of the schema's own `properties`: the patterns of its `patternProperties`. The schemas
  // folded into the index signature apply to this property only if it matches one of these.
  siblingPatterns?: string[]
}

export interface TIntersection extends AbstractAST {
  type: 'INTERSECTION'
  params: AST[]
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

export interface TUnion extends AbstractAST {
  type: 'UNION'
  params: AST[]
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

export const T_UNDEFINED: TCustomType = {
  params: 'undefined',
  type: 'CUSTOM_TYPE',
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
