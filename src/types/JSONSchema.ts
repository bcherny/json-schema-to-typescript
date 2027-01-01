import {JSONSchema4, JSONSchema4Type, JSONSchema4TypeName} from 'json-schema'
import {isPlainObject} from '../objects'

export type SchemaType =
  | 'ALL_OF'
  | 'UNNAMED_SCHEMA'
  | 'ANY'
  | 'ANY_OF'
  | 'BOOLEAN'
  | 'NAMED_ENUM'
  | 'NAMED_SCHEMA'
  | 'NEVER'
  | 'NULL'
  | 'NUMBER'
  | 'STRING'
  | 'OBJECT'
  | 'ONE_OF'
  | 'TYPED_ARRAY'
  | 'REFERENCE'
  | 'UNION'
  | 'UNNAMED_ENUM'
  | 'UNTYPED_ARRAY'
  | 'CUSTOM_TYPE'

export type JSONSchemaTypeName = JSONSchema4TypeName
export type JSONSchemaType = JSONSchema4Type

export const DefinitionKey = Symbol('DefinitionKey')

/** On a schema that `describeApi` made for a part of an OpenAPI document (see src/openapi.ts): what there is to know about it */
export const Api = Symbol('Api')
export interface ApiMark {
  /** The name for its type, to be taken as it is: `paths` */
  name?: string
  /** Whether keys such as `200` are written as numbers, for `keyof` to give those */
  hasNumericKeys?: boolean
  /** Whether a property with a `default` stays optional whatever the options are: one can leave out a parameter */
  isDefaultOptional?: boolean
  /** The properties that have a `default` only because what they refer to has one */
  withoutDefault?: ReadonlySet<string>
  /** Whether `tsType` is ours, and not from the document */
  isOurType?: boolean
}

export interface JSONSchema extends JSONSchema4 {
  /**
   * schema extension to support numeric enums
   */
  tsEnumNames?: string[]
  /**
   * schema extension to support custom types
   */
  tsType?: string
  /**
   * property exists at least in https://json-schema.org/draft/2019-09/json-schema-validation.html#rfc.section.9.3
   * (the spec asks for a boolean; a text says what to use instead)
   */
  deprecated?: boolean | string
  /**
   * draft 7+ annotation (also OpenAPI): the value is managed by the owning authority
   * @see https://json-schema.org/draft-07/json-schema-validation#rfc.section.10.3
   */
  readOnly?: boolean
  /**
   * The name the parser declares this schema under: the (first) key it is held under in
   * the root schema's `$defs`, set by the normalizer once the definitions are final; or,
   * failing that, the key it had in the `definitions`/`$defs` of the separate file it was
   * dereferenced from, set by the resolver -- once merged into the referencing document
   * those maps no longer sit at the root (or are not part of the document at all, for a
   * `file.json#/definitions/X` pointer), so this is how such an entry keeps its name (#143).
   */
  [DefinitionKey]?: string
  [Api]?: ApiMark
  /** @see DefinitionKeywords */
  [DefinitionKeywords]?: Set<'definitions' | '$defs'>
}

/**
 * The type that TypeScript infers for a schema in a variable or a .json file. `JSONSchema4` and the others don't take
 * that, because its `type` is any `string`. `compile` reports one that isn't a type, but not in a `not` or in a
 * definition that nothing uses. It lets most other mistakes through, such as `properties: {name: 'string'}`, so this
 * has what the other keywords can hold, for TypeScript to report them.
 */
export interface InferredSchema
  extends
    Keywords<'$comment' | '$id' | '$ref' | '$schema' | 'description' | 'format' | 'id' | 'pattern' | 'title', string>,
    Keywords<'maxItems' | 'maxLength' | 'maxProperties' | 'maximum', number>,
    Keywords<'minItems' | 'minLength' | 'minProperties' | 'minimum' | 'multipleOf', number>,
    Keywords<'exclusiveMaximum' | 'exclusiveMinimum', boolean | number>,
    Keywords<'readOnly' | 'uniqueItems' | 'writeOnly', boolean> {
  type?: string | readonly string[] | undefined
  enum?: readonly unknown[] | undefined
  required?: boolean | readonly string[] | undefined
  tsEnumNames?: readonly string[] | undefined
  tsType?: string | undefined

  additionalItems?: InferredSchema | boolean | undefined
  additionalProperties?: InferredSchema | boolean | undefined
  contains?: InferredSchema | boolean | undefined
  else?: InferredSchema | boolean | undefined
  if?: InferredSchema | boolean | undefined
  not?: InferredSchema | boolean | undefined
  propertyNames?: InferredSchema | boolean | undefined
  then?: InferredSchema | boolean | undefined

  allOf?: InferredSchemas | undefined
  anyOf?: InferredSchemas | undefined
  extends?: InferredSchema | string | readonly (InferredSchema | string)[] | undefined
  items?: InferredSchema | boolean | InferredSchemas | undefined
  oneOf?: InferredSchemas | undefined
  prefixItems?: InferredSchemas | undefined

  $defs?: InferredSchemaMap | undefined
  definitions?: InferredSchemaMap | undefined
  dependencies?: InferredSchemaMap<readonly string[]> | undefined
  patternProperties?: InferredSchemaMap | undefined
  properties?: InferredSchemaMap | undefined

  [keyword: string]: any
}
type Keywords<K extends string, T> = {[keyword in K]?: T | undefined}
type InferredSchemas = readonly (InferredSchema | boolean)[]
/** (`undefined`, because `[{a: 1}, {b: 1}]` is a list of `{a: number; b?: undefined} | {a?: undefined; b: number}`) */
interface InferredSchemaMap<T = never> {
  readonly [name: string]: InferredSchema | boolean | T | undefined
}

export const Shared = Symbol('Shared')
/** Marks a node held in more than one place (see `markSharedNodes`, resolver.ts) */
export function markShared(node: object): void {
  Object.defineProperty(node, Shared, {enumerable: false, value: true, writable: false})
}
/**
 * Set on a document (the schema being compiled, or a file loaded for it) in which a keyword
 * that holds a list of schemas (`allOf`, `anyOf`, `oneOf`, `prefixItems`) holds a `$ref`
 * standing in for the whole list, or no schema at all (`true`, `null`, a string), as the
 * prenormalizer found it: what such a value leads to is judged by the resolver, once
 * dereferencing is done, in a walk that only marked documents pay for.
 */
export const ListsToJudge = Symbol('ListsToJudge')
/**
 * Set the same way on every document: which of `definitions` and `$defs` it has, anywhere. Only if the
 * documents have both between them can a schema end up with both (see `mergeDefinitions`).
 */
export const DefinitionKeywords = Symbol('DefinitionKeywords')
/**
 * Where a schema node was read from: the file (as the resolver addressed it) and the
 * JSON Pointer inside that file. Only stamped when compiling a set of files together
 * (the `imports` mode); absent otherwise.
 */
export const Source = Symbol('Source')
export interface SchemaSource {
  file: string
  pointer: string
}

/**
 * On a schema that comes from a file other than those being compiled, only with
 * `declareExternallyReferenced: false`: where it is from. See ./externalTypes
 */
export const ExternalOrigin = Symbol('ExternalOrigin')
export interface JSONSchemaOrigin {
  file: string
  pointer: string
  /** The types that compiling `file` on its own declares for it, as `nameEntry` gives them */
  names: Set<string>
  /** Where the type is from that this one is a copy of, if it is a `$ref` that only repeats the target's `type` */
  copyOf?: JSONSchemaOrigin
}
export function copyExternalOrigin(from: LinkedJSONSchema, to: JSONSchema): void {
  if (from[ExternalOrigin] !== undefined) {
    Object.defineProperty(to, ExternalOrigin, {
      configurable: true,
      enumerable: false,
      value: from[ExternalOrigin],
      writable: false,
    })
  }
}

/** On a schema that a `$ref` led to (a copy of the target, if there was more beside it): whether its `$id` is from there, and whether it leads to a definition */
export const Referenced = Symbol('Referenced')

/** On a `$ref` that leads nowhere, or to what may not be read: the error, if it is used */
export const Unresolved = Symbol('Unresolved')

/** On the schema of a property: the place that it is written in, whatever else has a `$ref` to it */
export const WrittenIn = Symbol('WrittenIn')

/** On a schema with an `anyOf` or `oneOf`: the properties that an object of each member can't have (see `readExclusions`) */
export const Excluded = Symbol('Excluded')

/** Has `copy`, which stands for the member `of` a list, go by what `Excluded` says of that */
export function copyMember(of: LinkedJSONSchema, copy: LinkedJSONSchema): LinkedJSONSchema {
  copiedFrom.set(copy, copiedFrom.get(of) ?? of)
  return copy
}
const copiedFrom = new WeakMap<LinkedJSONSchema, LinkedJSONSchema>()

export function excludedKeysOf(
  schema: LinkedJSONSchema,
  keyword: 'anyOf' | 'oneOf',
  member: LinkedJSONSchema,
): string[] {
  const byMember = schema[Excluded]?.[keyword]
  return byMember?.get(member) ?? byMember?.get(copiedFrom.get(member)!) ?? []
}

/** On a schema whose `$id` the normalizer made from the key of the property that it is in */
export const NamedByKey = Symbol('NamedByKey')

/** On a schema whose `$id` is not what to name it after: the name to use instead, such as that of its file (see `nameOf`) */
export const NameForId = Symbol('NameForId')

/** On a schema that the caller named, whatever `title` or `$id` it has */
export const GivenName = Symbol('GivenName')

export function giveName(schema: JSONSchema, value: string | undefined): void {
  if (value !== undefined) {
    Object.defineProperty(schema, GivenName, {configurable: true, enumerable: false, value})
  }
}

/** For a copy that has the `$id` of the original */
export function copyNameForId(from: LinkedJSONSchema, to: JSONSchema): void {
  const value = from[NameForId]
  if (value !== undefined) {
    Object.defineProperty(to, NameForId, {configurable: true, enumerable: false, value})
  }
}

/** For a copy that has all names of the original */
export function copyNames(from: LinkedJSONSchema, to: JSONSchema): void {
  copyNameForId(from, to)
  giveName(to, from[GivenName])
}

/**
 * On what is there to be referred to: another file as a whole, or a schema in some `definitions`, `$defs` or the
 * like, by `key`. (Those at the top of the document being compiled have a `DefinitionKey` too.)
 */
export const Origin = Symbol('Origin')
export interface SchemaOrigin {
  /** None if it is the document being compiled. Relative to the folder that all other files are in */
  file?: string
  key?: string
  /** The keys of the properties and definitions around it, outermost first */
  within: string[]
  /** What it is listed in, outermost first: `['definitions']`, `['components', 'schemas']` */
  groups?: string[]
}

/** A dereferenced schema: every `$ref` is now the schema it pointed at */
export interface LinkedJSONSchema extends JSONSchema {
  /** Set on a node that is reachable from more than one place (the target of a `$ref`, usually) */
  [Shared]?: true
  [Excluded]?: {[K in 'anyOf' | 'oneOf']?: ReadonlyMap<LinkedJSONSchema, string[]>}
  [Source]?: SchemaSource
  [ExternalOrigin]?: JSONSchemaOrigin
  [Unresolved]?: Error
  [Referenced]?: {isId: boolean; isDefinition: boolean}
  [WrittenIn]?: {properties: object; key: string}
  [NamedByKey]?: true
  [NameForId]?: string
  [GivenName]?: string
  [Origin]?: SchemaOrigin

  additionalItems?: boolean | LinkedJSONSchema
  additionalProperties?: boolean | LinkedJSONSchema
  /**
   * @see https://json-schema.org/draft/2019-09/json-schema-core.html#rfc.section.9.3.2.4
   */
  unevaluatedProperties?: boolean | LinkedJSONSchema
  items?: LinkedJSONSchema | LinkedJSONSchema[]
  /**
   * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.1.1
   */
  prefixItems?: LinkedJSONSchema[]
  definitions?: {
    [k: string]: LinkedJSONSchema
  }
  properties?: {
    [k: string]: LinkedJSONSchema
  }
  patternProperties?: {
    [k: string]: LinkedJSONSchema
  }
  dependencies?: {
    [k: string]: LinkedJSONSchema | string[]
  }
  allOf?: LinkedJSONSchema[]
  anyOf?: LinkedJSONSchema[]
  oneOf?: LinkedJSONSchema[]
  not?: LinkedJSONSchema
}

export const Types = Symbol('Types')
export const Intersection = Symbol('Intersection')

/**
 * Normalized JSON schema.
 *
 * Note: `definitions`, `id` and `prefixItems` are removed by the normalizer. Use `$defs`, `$id`
 * and `items`/`additionalItems` instead.
 */
export interface NormalizedJSONSchema extends Omit<LinkedJSONSchema, 'definitions' | 'id' | 'prefixItems'> {
  [Intersection]?: NormalizedJSONSchema
  [Types]: ReadonlySet<SchemaType>

  additionalItems?: boolean | NormalizedJSONSchema
  additionalProperties: boolean | NormalizedJSONSchema
  extends?: string[]
  items?: NormalizedJSONSchema | NormalizedJSONSchema[]
  $defs?: {
    [k: string]: NormalizedJSONSchema
  }
  properties?: {
    [k: string]: NormalizedJSONSchema
  }
  patternProperties?: {
    [k: string]: NormalizedJSONSchema
  }
  dependencies?: {
    [k: string]: NormalizedJSONSchema | string[]
  }
  allOf?: NormalizedJSONSchema[]
  anyOf?: NormalizedJSONSchema[]
  oneOf?: NormalizedJSONSchema[]
  not?: NormalizedJSONSchema
  /**
   * `false` is normalized to `[]`; `true` is the draft 3 property-level form (see `isRequired` in the parser)
   */
  required: string[] | true
}

export interface EnumJSONSchema extends NormalizedJSONSchema {
  enum: JSONSchema4Type[]
}

export interface NamedEnumJSONSchema extends NormalizedJSONSchema {
  tsEnumNames: string[]
}

export interface SchemaSchema extends NormalizedJSONSchema {
  properties: {
    [k: string]: NormalizedJSONSchema
  }
}

export interface JSONSchemaWithDefinitions extends NormalizedJSONSchema {
  $defs: {
    [k: string]: NormalizedJSONSchema
  }
}

export interface CustomTypeJSONSchema extends NormalizedJSONSchema {
  tsType: string
}

export function isBoolean(schema: LinkedJSONSchema | JSONSchemaType): schema is boolean {
  return schema === true || schema === false
}

export function isPrimitive(schema: LinkedJSONSchema | JSONSchemaType): schema is JSONSchemaType {
  return !isPlainObject(schema)
}

export function isCompound(schema: JSONSchema): boolean {
  return Array.isArray(schema.type) || 'allOf' in schema || 'anyOf' in schema || 'oneOf' in schema
}
