import {defaultTextOf} from './defaults'
import {JSONSchema4Type, JSONSchema4TypeName} from 'json-schema'
import {Options} from './'
import {applySchemaTyping} from './typesOfSchema'
import {describeEnum, nameOf, Naming, rootNameFromFile, typeName} from './names'
import type {AST, TInterface, TInterfaceParam, TIntersection, TNamedInterface, TTuple} from './types/AST'
import {
  hasStandaloneName,
  membersOf,
  T_ANY,
  T_ANY_ADDITIONAL_PROPERTIES,
  T_NEVER_ADDITIONAL_PROPERTIES,
  T_UNKNOWN,
  T_UNKNOWN_ADDITIONAL_PROPERTIES,
} from './types/AST'
import type {EnumJSONSchema, LinkedJSONSchema, NormalizedJSONSchema, SchemaSchema, SchemaType} from './types/JSONSchema'
import {
  Api,
  DefinitionKey,
  ExternalOrigin,
  Intersection,
  Shared,
  Source,
  copyMember,
  copyNames,
  excludedKeysOf,
  GivenName,
  NameForId,
  NamedByKey,
  Origin,
  Referenced,
  Unresolved,
  WrittenIn,
  Types,
  isBoolean,
  isPrimitive,
} from './types/JSONSchema'
import {ANNOTATION_KEYWORDS, TYPE_RELEVANT_KEYWORDS} from './keywords'
import {ANYTHING, isAnyKey, type KeyTemplate, keysOfPattern, mayOverlap, onlyKey, type PatternKeys} from './keyPatterns'
import {DereferencedPaths} from './resolver'
import {isOneType} from './typeText'
import {whyOnlySimpleTypes} from './optionValidator'
import {leftOutIn} from './unused'
import {partsOfOtherTypes, saidTypes} from './saidTypes'
import {
  admitsType,
  allowedNames,
  formatTypeOf,
  hasType,
  isOpaque,
  isPlainObject,
  justName,
  log,
  narrowType,
  testPattern,
  UserReferenceError,
  UserError,
} from './utils'
import {checkKeywords, MalformedKeywordError, throwIfUnresolved} from './validator'

/** What each schema became as each of its types. (By type first: most schemas have one, and a `Map` for each schema takes more memory than its type) */
export type Processed = Map<SchemaType, Map<NormalizedJSONSchema, AST>>

/**
 * The root of the document. From draft 6 on it may be a boolean schema on its own (`true`
 * admits every value, `false` none), which has no keyword to be named by: it is declared under
 * the file's name, as the normalizer names an object root that has no `$id` of its own. (The
 * `customName` option is not consulted for it: that function is handed schema objects.)
 */
export function parseRoot(
  schema: NormalizedJSONSchema | boolean,
  fileName: string,
  options: Options,
  processed: Processed,
): AST {
  const ast = isBoolean(schema)
    ? parseBooleanSchema(schema, undefined, options)
    : parse(schema, options, undefined, processed)
  ast.standaloneName ??= rootNameFromFile(fileName)
  return ast
}

export function parse(
  schema: NormalizedJSONSchema | JSONSchema4Type,
  options: Options,
  keyName?: string,
  processed: Processed = new Map(),
  enclosing: Scope = [],
): AST {
  const leftOut = isUnused ? leftOutIn(options) : undefined
  if (!leftOut || isPrimitive(schema)) {
    return parseAny(schema, options, keyName, processed, enclosing)
  }
  // What failed once fails for all that lead to it, also if `processed` has it half done
  if (leftOut.broken.has(schema)) {
    throw leftOut.broken.get(schema)
  }
  try {
    return parseAny(schema, options, keyName, processed, enclosing)
  } catch (e) {
    leftOut.broken.set(schema, e)
    throw e
  }
}

function parseAny(
  schema: NormalizedJSONSchema | JSONSchema4Type,
  options: Options,
  keyName: string | undefined,
  processed: Processed,
  enclosing: Scope,
): AST {
  if (isPrimitive(schema)) {
    if (isBoolean(schema)) {
      return parseBooleanSchema(schema, keyName, options)
    }

    return parseLiteral(schema, keyName)
  }

  const intersection = schema[Intersection]
  const types = schema[Types]
  // What else applies to this schema's instances, if they are all objects: the schema and what it was
  // handed (see `Scope`). The intersection split off of it looks keys up in these; so do the members
  // of its set operations -- unless it is a per-type copy, which shares its members with the others
  const alongside: Scope = isObjectOnly(schema) ? [schema, ...enclosing] : []
  const scope: Scope = perTypeCopies.has(schema) ? [] : alongside

  if (intersection) {
    // `parse` comes back to this schema once per place that refers to it, and, through
    // a cycle, while the first call is still inside `parseAsTypeWithCache` below. Either
    // way the intersection is the first call's to build: hand back its node -- finished,
    // or the placeholder that call fills in as it unwinds -- rather than pushing these
    // same types onto it a second time.
    const seen = processed.get('ALL_OF')?.get(intersection)
    if (seen) {
      return seen
    }
    const ast = parseAsTypeWithCache(intersection, 'ALL_OF', options, keyName, processed, alongside, schema)
    const {params} = ast as TIntersection
    // `deprecated` is about the whole type, not its members
    ast.deprecated = schema.deprecated
    types.forEach(type => {
      const member = parseAsTypeWithCache(schema, type, options, keyName, processed, scope)
      if (!hasStandaloneName(member)) {
        delete member.deprecated
      }
      params.push(member)
    })

    log('blue', 'parser', 'Types:', [...types], 'Input:', schema, 'Output:', ast)
    return ast
  }

  if (types.size === 1) {
    const type = [...types][0]
    const ast = parseAsTypeWithCache(schema, type, options, keyName, processed, scope)
    log('blue', 'parser', 'Type:', type, 'Input:', schema, 'Output:', ast)
    return ast
  }

  throw new ReferenceError('Expected intersection schema. Please file an issue on GitHub.')
}

/**
 * A schema that refers back to itself can only be emitted as a named declaration:
 * an anonymous type has no way to mention itself, so the generator would try to
 * inline it forever. Recursive schemas usually have a name by the time they get
 * here (a `title`, an `$id`, a key in `definitions`), but not always -- eg. a
 * self-referencing `oneOf` that lives outside of `definitions`, or the copy the
 * resolver makes of a definition wherever a `$ref` to it carries sibling keywords.
 *
 * Guarantees that every reference cycle in the AST passes through a named type, by
 * naming anonymous types where it has to: after the `$ref` they were dereferenced
 * from when there is one, else after the closest property key or `$ref` above them.
 */
export function nameAnonymousRecursiveTypes(
  asts: AST[],
  processed: Processed,
  dereferencedPaths: DereferencedPaths,
): void {
  const refNames = new Map<AST, string>()
  for (const asts of processed.values()) {
    asts.forEach((ast, schema) => {
      const name = justName(dereferencedPaths.get(schema))
      if (name) {
        refNames.set(ast, name)
      }
    })
  }

  // The generator emits a named type by reference (and declares it separately), and
  // inlines everything else -- so it recurses forever exactly when some cycle is made
  // of anonymous types only. Walk the AST the same way: a named type ends the current
  // path and becomes a root of its own, so an edge that leads back into the current
  // path (past its root) closes an all-anonymous cycle. Name one of that edge's two
  // ends; every cycle through the edge contains both. A type named part-way through a
  // walk can hide a second cycle that shares its path but not that type, so walk
  // again until a walk finds nothing to name (one extra walk, in practice).
  let named: boolean
  do {
    named = false
    const done = new Set<AST>()
    const roots = [...asts]
    const path: AST[] = []
    const visit = (node: AST): void => {
      if (done.has(node)) {
        return
      }
      if (path.length && hasStandaloneName(node)) {
        roots.push(node)
        return
      }
      const index = path.indexOf(node)
      if (index > -1) {
        if (!path.slice(index).some(hasStandaloneName)) {
          const target = pickEnd(node, path[path.length - 1])
          const refName = refNames.get(target)
          target.standaloneName = typeName(refName ?? target.keyName ?? closestName(path)) || 'NoName'
          target.naming = {...target.naming, source: refName === undefined ? 'key' : '$ref'}
          named = true
        }
        return
      }
      path.push(node)
      membersOf(node).forEach(visit)
      path.pop()
      done.add(node)
    }
    while (roots.length) {
      visit(roots.pop()!)
    }
  } while (named)

  // Prefer the end that was reached through a `$ref` (the resolver's copies share
  // their children with the original, so a cycle through a copy is often entered at
  // a child rather than at the copy), then the end that isn't a list, so that the
  // alias reads `type Foo = string | Foo[]` rather than naming the array.
  function pickEnd(node: AST, source: AST): AST {
    if (refNames.has(node) !== refNames.has(source)) {
      return refNames.has(node) ? node : source
    }
    return isList(node) && !isList(source) ? source : node
  }

  // Last resort is the root the walk started from: the schema itself or a named type
  function closestName(path: AST[]): string {
    const above = [...path].reverse()
    return (
      above.map(_ => refNames.get(_)).find(Boolean) ??
      above.map(_ => _.keyName).find(Boolean) ??
      path[0].standaloneName!
    )
  }
}

function isList(ast: AST): boolean {
  return ast.type === 'ARRAY' || ast.type === 'TUPLE'
}

/**
 * Parses the root schema's definitions so that they get declared even though nothing
 * refers to them (the `unreachableDefinitions` option). An object schema declares its
 * own definitions, nested `definitions` blocks included, when its interface is parsed
 * (see `parseSchema`); this covers every other kind of root -- a primitive, an array,
 * a union, an enum, a bare `$ref` -- whose definitions were otherwise dropped. Call it
 * once, on the root schema, after `parse`.
 */
export function parseUnreachableDefinitions(
  rootSchema: NormalizedJSONSchema | boolean,
  options: Options,
  processed: Processed,
): AST[] {
  // (a boolean root holds no definitions)
  if (!options.unreachableDefinitions || isBoolean(rootSchema) || declaresInterface(rootSchema)) {
    return []
  }

  return parseUnused(rootSchema, options, processed).map(_ => _.ast)
}

/** The definitions of `schema`, for the `unreachableDefinitions` option */
function parseUnused(schema: NormalizedJSONSchema, options: Options, processed: Processed): {key: string; ast: AST}[] {
  const leftOut = leftOutIn(options)
  return Object.entries(schema.$defs ?? {}).flatMap(([key, value]) => {
    // (what nothing refers to can be anything)
    if (leftOut?.definitions.has(value) || !(isBoolean(value) || isPlainObject(value))) {
      return []
    }
    try {
      return [{key, ast: parseUnreachableDefinition(value, key, options, processed)}]
    } catch (error) {
      if (!leftOut) {
        throw error
      }
      // (what is parsed by now may refer to a part of it, so the caller starts again without it)
      leftOut.definitions.set(value, {name: key, error})
      return []
    }
  })
}

/**
 * The names that the definitions of `rootSchema` ask for, and their keys as names, used or not. With each, the
 * `enum`s among those definitions, in the words of `describeEnum`
 */
export function definitionNames(
  rootSchema: NormalizedJSONSchema | boolean,
  options: Options,
): Map<string, Set<string | undefined>> {
  const names = new Map<string, Set<string | undefined>>()
  for (const [key, schema] of Object.entries((!isBoolean(rootSchema) && rootSchema.$defs) || {})) {
    // (what nothing refers to can be anything)
    const isSchema = !isBoolean(schema) && isPlainObject(schema) && schema[Types] !== undefined
    const wishes = isSchema ? [key, nameOf(asWritten(schema), key, options)?.name] : [key]
    const members =
      isSchema && isEnum(schema) && Array.isArray(schema.tsEnumNames)
        ? describeEnum(enumMemberNames(schema.tsEnumNames).map((name, i) => [name, schema.enum![i]]))
        : undefined
    for (const name of new Set(wishes.map(typeName).filter(Boolean))) {
      names.set(name, (names.get(name) ?? new Set()).add(members))
    }
  }
  return names
}

/**
 * Whether what is being parsed is parsed for `unreachableDefinitions` alone. It may be no schema then,
 * but a group of definitions, at any level: see `checkKeywords`.
 */
let isUnused = false

function parseUnreachableDefinition(
  schema: NormalizedJSONSchema,
  key: string,
  options: Options,
  processed: Processed,
): AST {
  const wasUnused = isUnused
  isUnused = true
  let ast: AST
  try {
    ast = parse(schema, options, key, processed)
  } finally {
    isUnused = wasUnused
  }
  ast.isUnreachableDefinition = true
  return ast
}

/** Whether `parse` renders this schema through `parseSchema` (which declares its definitions) */
function declaresInterface(schema: NormalizedJSONSchema): boolean {
  const types = schema[Types]
  return types.has('NAMED_SCHEMA') || types.has('UNNAMED_SCHEMA')
}

function parseAsTypeWithCache(
  schema: NormalizedJSONSchema,
  type: SchemaType,
  options: Options,
  keyName: string | undefined,
  processed: Processed,
  scope: Scope,
  /** The schema `applySchemaTyping` split `schema` off of, when `schema` is such an intersection */
  owner?: NormalizedJSONSchema,
): AST {
  // (each time, as what a definition may hold depends on whether it is used)
  checkSchema(schema, keyName)

  // If we've seen this node before, return it.
  let cache = processed.get(type)
  if (!cache) {
    cache = new Map()
    processed.set(type, cache)
  }
  const cachedAST = cache.get(schema)
  if (cachedAST) {
    return cachedAST
  }

  // Cache processed ASTs before they are actually computed, then update
  // them in place using set(). This is to avoid cycles.
  // TODO: Investigate alternative approaches (lazy-computing nodes, etc.)
  const ast = {} as AST
  cache.set(schema, ast)

  // Update the AST in place. This updates the `processed` cache, as well
  // as any nodes that directly reference the node.
  try {
    Object.assign(ast, parseNonLiteral(schema, type, options, keyName, processed, scope, owner))
  } catch (e) {
    // (a member of an `anyOf`, say, has no name of its own to be found by)
    throw e instanceof MalformedKeywordError ? e.within({key: nameInError(schema, keyName)}) : e
  }
  // Where the schema was read from (`imports` mode only), so the generator can tell a
  // type another file declares from one this file has to declare itself
  if (schema[Source]) {
    ast.source = schema[Source]
  }
  if (schema[ExternalOrigin] !== undefined) {
    ast.externalOrigin = schema[ExternalOrigin]
  }
  return ast
}

/** Has `checkKeywords` look at a schema about to be turned into a type */
function checkSchema(schema: NormalizedJSONSchema, keyName: string | undefined): void {
  checkKeywords(schema, nameInError(schema, keyName), perTypeCopies.has(schema) || isUnused)
}

function nameInError(schema: NormalizedJSONSchema, keyName: string | undefined): string | undefined {
  const {title, $id} = schema[Intersection] ?? schema
  return keyName ?? title ?? $id ?? schema[DefinitionKey]
}

function parseBooleanSchema(schema: boolean, keyName: string | undefined, options: Options): AST {
  if (schema) {
    return {
      keyName,
      type: options.unknownAny ? 'UNKNOWN' : 'ANY',
    }
  }

  return {
    keyName,
    type: 'NEVER',
  }
}

function parseLiteral(schema: JSONSchema4Type, keyName: string | undefined): AST {
  return {
    keyName,
    params: schema,
    type: 'LITERAL',
  }
}

function parseNonLiteral(
  schema: NormalizedJSONSchema,
  type: SchemaType,
  options: Options,
  keyName: string | undefined,
  processed: Processed,
  scope: Scope,
  owner?: NormalizedJSONSchema,
): AST {
  const naming = nameFor(schema, type, options, keyName, owner)
  // The key that an `enum` below this schema is named after, if nothing else names it
  const keyForMembers = naming.standaloneName ?? schema[DefinitionKey] ?? keyName

  switch (type) {
    case 'ALL_OF': {
      const members = schema.allOf!
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        params: members
          .map(memberSchema => parseMember(memberSchema, schema, scope, options, processed, keyForMembers))
          .concat(
            parseRequired(
              schema,
              owner ?? schema,
              // what else renders as an object type in this intersection: a member, or -- when
              // this is the intersection `applySchemaTyping` split off of a schema -- that
              // schema's other types, which `parse` appends next
              owner !== undefined || members.some(memberSchema => isObjectSchema(memberSchema)),
              scope,
              options,
              processed,
            ),
          ),
        type: 'INTERSECTION',
      }
    }
    case 'ANY':
      return {
        ...(options.unknownAny ? T_UNKNOWN : T_ANY),
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
      }
    case 'ANY_OF': {
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        params: parseBranches('anyOf', schema, scope, options, processed, keyForMembers),
        type: 'UNION',
      }
    }
    case 'BOOLEAN':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        type: 'BOOLEAN',
      }
    case 'CUSTOM_TYPE':
      if (whyOnlySimpleTypes(options) && !schema[Api]?.isOurType && !isOneType(schema.tsType!)) {
        throw new UserError(
          `The tsType ${JSON.stringify(schema.tsType)} is not a type ${whyOnlySimpleTypes(options)}, so only simple types are allowed. Give this one a name in a file of your own, and refer to that, as in import('./my-types').MyType.`,
        )
      }
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        params: schema.tsType!,
        ...naming,
        type: 'CUSTOM_TYPE',
      }
    case 'NAMED_ENUM': {
      const values = (schema as EnumJSONSchema).enum!
      // A TypeScript enum member holds a string or a number: an `enum` with a `null`,
      // boolean, object or array value cannot become one (`None = null` does not compile),
      // so it is typed as a union of its values instead, like an `enum` without `tsEnumNames`.
      if (!values.every(isEnumMemberValue)) {
        return parseNonLiteral(schema, 'UNNAMED_ENUM', options, keyName, processed, scope)
      }
      // A TypeScript enum declaration requires a name. In positions that supply
      // none (an `anyOf`/`oneOf` branch, say) fall back to a union of literals
      // rather than emitting a nameless `export enum { ... }`, which is invalid.
      if (!naming.standaloneName) {
        return {
          comment: schema.description,
          deprecated: schema.deprecated,
          keyName,
          params: values.map(_ => parseLiteral(_, undefined)),
          type: 'UNION',
        }
      }
      const memberNames = enumMemberNames(schema.tsEnumNames!)
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        standaloneName: naming.standaloneName,
        params: values.map((_, n) => ({
          ast: parseLiteral(_, undefined),
          keyName: memberNames[n],
        })),
        type: 'ENUM',
      }
    }
    case 'NAMED_SCHEMA':
      return newInterface(schema as SchemaSchema, naming, scope, options, processed, keyName)
    case 'NEVER':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        type: 'NEVER',
      }
    case 'NULL':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        type: 'NULL',
      }
    case 'NUMBER':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        type: 'NUMBER',
      }
    case 'OBJECT':
      return {
        comment: schema.description,
        keyName,
        ...naming,
        type: 'OBJECT',
        deprecated: schema.deprecated,
      }
    case 'ONE_OF': {
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        params: parseBranches('oneOf', schema, scope, options, processed, keyForMembers),
        type: 'UNION',
      }
    }
    case 'REFERENCE':
      // If a $ref makes it this far unresolved, the most likely cause is a $ref
      // cycle with no concrete base case -- eg. `definitions.bar` being nothing
      // but `{"$ref": "#/definitions/bar"}`, which (directly, or through a chain
      // of other $refs) only ever points back to itself and never bottoms out
      // in an actual type. There's no TypeScript equivalent for that (it's like
      // `type Bar = Bar`), so surface a targeted error instead of the generic
      // one below.
      if (schema[Unresolved]) {
        throw schema[Unresolved]
      }
      throw new UserReferenceError(
        `Failed to resolve $ref "${schema.$ref}"` +
          (schema[DefinitionKey] ? ` in definition "${schema[DefinitionKey]}"` : '') +
          '. This usually means the $ref is part of a cycle with no concrete base case, so it can never resolve to an actual type.',
      )
    case 'STRING': {
      const ast = {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
      }
      // The `formatTypes` option maps a string's `format` to TypeScript type text, which is
      // emitted verbatim just like `tsType` (an explicit `tsType` never gets here: it wins).
      const formatType = formatTypeOf(schema, options)
      return formatType === undefined ? {...ast, type: 'STRING'} : {...ast, params: formatType, type: 'CUSTOM_TYPE'}
    }
    case 'TYPED_ARRAY':
      if (Array.isArray(schema.items)) {
        // normalised to not be undefined
        const minItems = schema.minItems!
        const maxItems = schema.maxItems!
        const arrayType: TTuple = {
          comment: schema.description,
          deprecated: schema.deprecated,
          isReadOnly: isReadOnly(schema),
          keyName,
          maxItems,
          minItems,
          ...naming,
          params: schema.items.map(_ => parse(_, options, arrayKey(_, keyForMembers), processed)),
          type: 'TUPLE',
        }
        if (schema.additionalItems === true) {
          arrayType.spreadParam = options.unknownAny ? T_UNKNOWN : T_ANY
        } else if (schema.additionalItems) {
          arrayType.spreadParam = parse(
            schema.additionalItems,
            options,
            arrayKey(schema.additionalItems, keyForMembers),
            processed,
          )
        }
        return arrayType
      } else {
        return {
          comment: schema.description,
          deprecated: schema.deprecated,
          isReadOnly: isReadOnly(schema),
          keyName,
          ...naming,
          // (the key names a titleless `enum` among the items: see the ENUM case)
          params: parse(schema.items!, options, keyForMembers && `${keyForMembers}Items`, processed),
          type: 'ARRAY',
        }
      }
    case 'UNION': {
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        params: (schema.type as JSONSchema4TypeName[]).flatMap(type => {
          const {$id, description, title, ...rest} = schema
          const member: LinkedJSONSchema = {...rest, type}
          // The schema's `anyOf`/`oneOf` hold within each of its types (`typesOfSchema` leaves
          // them to this case): keep the members a value of this type can match, narrowed to
          // it, and leave out a type that no member admits
          for (const key of ['anyOf', 'oneOf'] as const) {
            if (key in member) {
              member[key] = narrowMembers(member[key]!, type, options)
              if (!member[key]) {
                delete member[key]
              } else if (!member[key].length) {
                if (schema[key]!.length) {
                  log('yellow', 'parser', `No ${key} member admits "${type}": left out of the union`, schema)
                }
                return []
              }
            }
          }
          applySchemaTyping(member)
          perTypeCopies.add(member)
          return [parse(member, options, arrayKey(member, keyForMembers), processed)]
        }),
        type: 'UNION',
      }
    }
    case 'UNNAMED_ENUM':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        ...naming,
        params: (schema as EnumJSONSchema).enum!.map(_ => parseLiteral(_, undefined)),
        type: 'UNION',
      }
    case 'UNNAMED_SCHEMA':
      return newInterface(schema as SchemaSchema, naming, scope, options, processed, keyName)
    case 'UNTYPED_ARRAY':
      // normalised to not be undefined
      const minItems = schema.minItems!
      const maxItems = typeof schema.maxItems === 'number' ? schema.maxItems : -1
      const params = options.unknownAny ? T_UNKNOWN : T_ANY
      if (minItems > 0 || maxItems >= 0) {
        return {
          comment: schema.description,
          deprecated: schema.deprecated,
          isReadOnly: isReadOnly(schema),
          keyName,
          maxItems: schema.maxItems,
          minItems,
          // create a tuple of length N
          params: Array(Math.max(maxItems, minItems) || 0).fill(params),
          // if there is no maximum, then add a spread item to collect the rest
          spreadParam: maxItems >= 0 ? undefined : params,
          ...naming,
          type: 'TUPLE',
        }
      }

      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        isReadOnly: isReadOnly(schema),
        keyName,
        params,
        ...naming,
        type: 'ARRAY',
      }
  }
}

/**
 * Parses one member of the `allOf`/`anyOf`/`oneOf` on `schema`.
 *
 * A member that only lists `required` keys -- the "factoring" pattern, where the properties
 * are declared once on the enclosing object and each branch says which of them it needs --
 * has no `properties` of its own to apply that list to, so parsed in isolation it would come
 * out as `{a: unknown; [k: string]: unknown}` and the type of `a` would be lost. Instead, such a
 * member borrows the declaration of each key it lists from the schemas around it that apply to
 * the same instance (see `findDeclaration`), and becomes a pick of those with every key required
 * (`{a: A}`); the caller intersects the set operation with the enclosing schema's own
 * (all-optional) interface, so the result reads `({a: A} | {b: B}) & {a?: A; b?: B}`. A key that
 * isn't declared anywhere is required all the same, with the type that goes for `schema` as a
 * whole (`unknown`, mostly: see `valueType`); a member none of whose keys are, or that says
 * anything else about itself (its own `properties`, a `title`, a non-object `type`, ...), is
 * parsed on its own.
 *
 * @see https://github.com/bcherny/json-schema-to-typescript/issues/513
 */
function parseMember(
  member: NormalizedJSONSchema,
  schema: NormalizedJSONSchema,
  scope: Scope,
  options: Options,
  processed: Processed,
  key?: string,
): AST {
  const required = member.required as string[]
  if (
    isRequiredOnly(member) &&
    !isNamed(member, options) &&
    required.some(key => findDeclaration(schema, key, scope) !== undefined)
  ) {
    checkSchema(member, key)
    return {
      comment: member.description,
      deprecated: member.deprecated,
      ...interfaceOf(requireKeys(required, key => requiredKeyType(schema, key, scope, options, processed))),
    }
  }
  // a member inlined here and only here hands `scope` on to members of its own (see `Scope`)
  const inlined = !isPrimitive(member) && !member[Shared] && !isNamed(member, options)
  return parse(member, options, arrayKey(member, key), processed, inlined ? scope : [])
}

/**
 * The key a schema in a position with none of its own (a `oneOf`/`anyOf` branch, an `allOf`
 * member, a tuple slot, a per-type copy) takes from the schema above it: `key` if it is an
 * array, or a set operation that will hand it on to its own members, else nothing. An
 * `enum` there stays a union of literals rather than a declaration under the property's own
 * name; an array's items are named after the key plus `Items` (`RolesItems` for `roles:
 * {oneOf: [{type: 'array', items: {enum: …}}, …]}`), a name the property itself never takes.
 */
function arrayKey(schema: NormalizedJSONSchema | JSONSchema4Type, key: string | undefined): string | undefined {
  if (isPrimitive(schema) || 'enum' in schema) {
    return undefined
  }
  const isArray = hasType(schema, 'array') || (schema.type === undefined && 'items' in schema)
  const holdsMembers = 'anyOf' in schema || 'oneOf' in schema || 'allOf' in schema
  return isArray || holdsMembers ? key : undefined
}

/**
 * Parses the members of the `anyOf`/`oneOf` on `schema` and applies `schema`'s own `required` to
 * them: a key listed there that `schema` has no property of its own for becomes required in every
 * branch that is an object -- with the type the branch declares for it (see `findDeclarationIn`),
 * so that `{oneOf: [{$ref: '#/definitions/a'}, {$ref: '#/definitions/b'}], required: ['id']}`
 * reads `(A & {id: string}) | (B & {id: string})`, else the type that goes for `schema` as a
 * whole (see `requiredKeyType`). `parseRequired` is the `allOf` counterpart.
 *
 * @see https://github.com/bcherny/json-schema-to-typescript/issues/395
 */
function parseBranches(
  keyword: 'anyOf' | 'oneOf',
  schema: NormalizedJSONSchema,
  scope: Scope,
  options: Options,
  processed: Processed,
  key?: string,
): AST[] {
  const keys = undeclaredRequired(schema)
  return schema[keyword]!.map(member => {
    // (nothing holds for what isn't an object)
    const excluded = excludedKeysOf(schema, keyword, member)
    const ast = withoutKeys(
      parseMember(member, schema, scope, options, processed, key),
      excluded.length && isObjectSchema(member) ? excluded : [],
    )
    // The keys the branch doesn't declare go on the intersection instead, once, when `schema` was
    // split off of one (see `parseRequired`), and never on a branch that may match something other
    // than objects: `required` asks nothing of those, and the intersection would exclude them
    const takesRest = keys.length > 0 && !schema[Intersection] && isObjectSchema(member)
    const params = requireKeys(keys, key => {
      const own = findDeclarationIn(member, key)
      if (own !== undefined) {
        return declaredType(own, key, options, processed)
      }
      return takesRest ? requiredKeyType(schema, key, scope, options, processed) : undefined
    })
    const partial = new Map(
      keys.flatMap(key => {
        const found = findDeclarationIn(member, key) !== undefined ? undefined : findPartialDeclaration(member, key)
        return found
          ? [[key, {type: declaredType(found.declaration, key, options, processed), others: found.others}] as const]
          : []
      }),
    )
    const all = [...(params.length ? [interfaceOf(params)] : []), ...requiredOfObjects(partial, options, processed)]
    return all.length ? {params: [ast, ...all], type: 'INTERSECTION'} : ast
  })
}

/**
 * The extra `allOf` member that the `required` list next to it amounts to: the keys listed there
 * that the schema has no property of its own for (all of them, usually -- `{allOf: [{$ref:
 * '#/definitions/base'}], required: ['id']}`), each with the declaration found for it among the
 * members or further out (see `findDeclaration`), so that the example reads `Base & {id: string}`
 * rather than a plain `Base` that forgot about `id`. The referenced schema itself is left alone:
 * it is declared once, however many places refer to it and whatever they require of it. A key
 * declared nowhere is added too, with the type the schema gives any value at that key
 * (`unknown`, usually: see `valueType`) -- unless the schema has an interface of its own to list
 * it in (see `parseSchema`), or may match something other than objects (see `parseBranches`).
 * And when no actual member renders as an object type (they were dropped as vacuous, or print
 * as `unknown`), the extra member is all there is to the intersection, so it is the interface a
 * plain object schema gets, index signature and all, rather than a pick that would read as closed.
 *
 * @see https://github.com/bcherny/json-schema-to-typescript/issues/395
 */
function parseRequired(
  schema: NormalizedJSONSchema,
  /** `schema`, or the schema `applySchemaTyping` split it off of: it kept the `required` when `schema` took its `allOf` */
  owner: NormalizedJSONSchema,
  besideObjects: boolean,
  scope: Scope,
  options: Options,
  processed: Processed,
): AST[] {
  const keys = undeclaredRequired(owner)
  const ownTypes = otherTypesThanObject(owner)
  const partial = new Map<string, PartialKeyType>()
  const declarations = new Map(
    keys.map(key => {
      const declaration = findDeclaration(schema, key, scope)
      const found = declaration !== undefined ? {declaration, others: []} : findPartialDeclaration(schema, key)
      if (found && (ownTypes.length || found.others.length)) {
        partial.set(key, {
          type: declaredType(found.declaration, key, options, processed),
          others: [...ownTypes, ...found.others],
        })
      }
      return [key, found?.declaration]
    }),
  )
  // the keys declared nowhere too, unless the owner has an interface of its own to list them or
  // may match something other than objects
  const takesRest =
    keys.some(key => declarations.get(key) === undefined) && !declaresInterface(owner) && isObjectSchema(owner)
  if (takesRest && !besideObjects) {
    // its definitions are not this interface's to declare (`parseUnreachableDefinitions` sees to a root's)
    return [
      interfaceOf(
        parseSchema(owner as SchemaSchema, scope, {...options, unreachableDefinitions: false}, processed).params,
      ),
    ]
  }
  const strict = keys.filter(_ => !partial.has(_))
  const params = requireKeys(strict, key => {
    const declaration = declarations.get(key)
    if (declaration !== undefined) {
      return declaredType(declaration, key, options, processed)
    }
    return takesRest ? valueType(owner, key, options, processed) : undefined
  })
  return [...(params.length ? [interfaceOf(params)] : []), ...requiredOfObjects(partial, options, processed)]
}

/** The type of a property of the objects among the values, which can also be of the `others` */
interface PartialKeyType {
  type: KeyType
  others: readonly OtherType[]
}

/** `{a: A} | null`: the keys are required of objects, and any value of the other types is valid */
function requiredOfObjects(types: ReadonlyMap<string, PartialKeyType>, options: Options, processed: Processed): AST[] {
  if (!types.size) {
    return []
  }
  const others = new Map<JSONSchema4TypeName, NormalizedJSONSchema[]>()
  for (const {type, holder} of [...types.values()].flatMap(_ => _.others)) {
    others.set(type, [...(others.get(type) ?? []), holder])
  }
  const params = requireKeys([...types.keys()], key => types.get(key)!.type)
  return [{params: [interfaceOf(params), ...[...others].map(_ => astOfType(..._, options, processed))], type: 'UNION'}]
}

/** Any value of the type, with what one of the `holders` says of the items or the `format` */
function astOfType(
  type: JSONSchema4TypeName,
  holders: readonly NormalizedJSONSchema[],
  options: Options,
  processed: Processed,
): AST {
  switch (type) {
    case 'array': {
      const items = holders.map(_ => _.items).find(_ => isPlainObject(_)) as NormalizedJSONSchema | undefined
      const params = items ? parse(items, options, undefined, processed) : options.unknownAny ? T_UNKNOWN : T_ANY
      return {params, type: 'ARRAY'}
    }
    case 'boolean':
      return {type: 'BOOLEAN'}
    case 'integer':
    case 'number':
      return {type: 'NUMBER'}
    case 'null':
      return {type: 'NULL'}
    case 'string': {
      const formatType = holders.map(_ => formatTypeOf(_, options)).find(_ => _ !== undefined)
      return formatType === undefined ? {type: 'STRING'} : {params: formatType, type: 'CUSTOM_TYPE'}
    }
    default:
      return options.unknownAny ? T_UNKNOWN : T_ANY
  }
}

/**
 * True for a schema whose instances are all objects, going by the type this tool gives it (an
 * interface, or an intersection with one): more members required of that type exclude nothing
 * the schema allows.
 */
const OBJECT_TYPES: ReadonlySet<SchemaType> = new Set([
  'ALL_OF',
  'ANY_OF',
  'NAMED_SCHEMA',
  'OBJECT',
  'ONE_OF',
  'UNNAMED_SCHEMA',
])

function isObjectSchema(schema: NormalizedJSONSchema, known = new Map<NormalizedJSONSchema, boolean>()): boolean {
  if (!isPlainObject(schema) || !isObjectOnly(schema)) {
    return false
  }
  if (!known.has(schema)) {
    known.set(schema, false) // (for one that leads to itself)
    known.set(schema, findIsObject(schema, known))
  }
  return known.get(schema)!
}

function findIsObject(schema: NormalizedJSONSchema, known: Map<NormalizedJSONSchema, boolean>): boolean {
  // a schema that also renders as something other than an object type (an enum, an array by its
  // `items`, a `tsType`...), or whose `anyOf`/`oneOf` has a branch that may match something other
  // than objects, is objects-only only if its `type` says so
  if (
    [...schema[Types]].some(type => !OBJECT_TYPES.has(type)) ||
    [schema.anyOf, schema.oneOf].some(branches => branches?.some(branch => !isObjectSchema(branch, known)))
  ) {
    return schema.type === 'object'
  }
  return (
    schema.type === 'object' ||
    declaresInterface(schema) ||
    ((schema[Intersection] ?? schema).allOf ?? []).some(member => isObjectSchema(member, known))
  )
}

/** The keys `schema` lists as `required` (draft 4+ style) but has no `properties` entry for */
function undeclaredRequired(schema: NormalizedJSONSchema): string[] {
  throwIfUnresolved(schema.required)
  return Array.isArray(schema.required) ? schema.required.filter(key => !hasProperty(schema, key)) : []
}

/** What a required member borrows from the declaration found for its key */
type KeyType = Pick<TInterfaceParam, 'ast' | 'isReadOnly'>

/** A required member `k: K` for each of `keys` that `typeOf` has a type for */
function requireKeys(keys: string[], typeOf: (key: string) => KeyType | undefined): TInterfaceParam[] {
  const params: TInterfaceParam[] = []
  new Set(keys).forEach(key => {
    const type = typeOf(key)
    if (type !== undefined) {
      params.push({...type, ...onlyKeyParam(key), isRequired: true})
    }
  })
  return params
}

/**
 * A required member's type as `declaration` gives it, and whether it is `readOnly` there: in
 * TypeScript `{readonly a?: A} & {a: A}` is writable, so the pick has to repeat the modifier
 */
function declaredType(declaration: NormalizedJSONSchema, key: string, options: Options, processed: Processed): KeyType {
  return {ast: parse(declaration, options, key, processed), isReadOnly: isReadOnly(declaration)}
}

function onlyKeyParam(keyName: string) {
  return {isIndexSignature: false, isPatternProperty: false, isUnreachableDefinition: false, keyName}
}

/** `ast` for objects that don't have the `keys`: with `b?: never` in it or, if it has a name or isn't one interface, next to it */
function withoutKeys(ast: AST, keys: string[]): AST {
  if (!keys.length || isUnknown(ast)) {
    return ast // (`unknown & {b?: never}` would allow no other keys)
  }
  const params = keys.map(key => ({...onlyKeyParam(key), ast: {type: 'NEVER'} as const, isRequired: false}))
  if (ast.type !== 'INTERFACE' || hasStandaloneName(ast)) {
    const {comment, deprecated} = hasStandaloneName(ast) ? {} : ast // (a name comes with its own)
    return {comment, deprecated, params: [ast, interfaceOf(params)], type: 'INTERSECTION'}
  }
  // (a copy, as the schema can also be a member of another list)
  // (it may list one as optional, though no valid object has it)
  const isProperty = (_: TInterfaceParam) => !_.isIndexSignature && !_.isPatternProperty && !_.isUnreachableDefinition
  const own = ast.params.filter(_ => !isProperty(_) || !keys.includes(_.keyName)).map(_ => ({..._}))
  const [named, rest] = [true, false].map(is => own.filter(_ => isProperty(_) === is))
  return {...ast, params: [...named, ...params, ...rest], superTypes: [...ast.superTypes]}
}

/** Whether the optimizer makes `ast` an `unknown` */
function isUnknown(ast: AST, known = new Map<AST, boolean>()): boolean {
  if (ast.type !== 'INTERSECTION' && ast.type !== 'UNION') {
    return ast.type === 'UNKNOWN' || ast.type === 'ANY'
  }
  if (!known.has(ast)) {
    known.set(ast, false) // (for one that leads to itself. Without members, it is still being parsed)
    const isOne = (_: AST) => isUnknown(_, known)
    known.set(ast, ast.type === 'UNION' ? ast.params.some(isOne) : ast.params.length > 0 && ast.params.every(isOne))
  }
  return known.get(ast)!
}

function interfaceOf(params: TInterfaceParam[]): TInterface {
  return {params, superTypes: [], type: 'INTERFACE'}
}

/**
 * The type of a key `schema` requires but has no `properties` entry for: the one declared for it
 * closest to `schema` (see `findDeclaration`), else the type `schema` gives any value at that key.
 */
function requiredKeyType(
  schema: NormalizedJSONSchema,
  key: string,
  scope: Scope,
  options: Options,
  processed: Processed,
): KeyType {
  const declaration = findDeclaration(schema, key, scope)
  return declaration === undefined
    ? valueType(schema, key, options, processed)
    : declaredType(declaration, key, options, processed)
}

/** The schemas in `patternProperties` that are for `key`, or may be: some patterns take too long to test */
function matchingPatterns(
  schema: NormalizedJSONSchema,
  key: string,
  options: Options,
): {schema: NormalizedJSONSchema; isSure: boolean}[] {
  return Object.entries(schema.patternProperties ?? {}).flatMap(([pattern, schema]) => {
    const isMatch = testPattern(pattern, key, options)
    return isMatch === false ? [] : [{schema, isSure: isMatch === true}]
  })
}

/**
 * The type `schema` gives a value at `key`, its `properties` aside: that of the
 * `patternProperties` the key matches (all of them), else that of `additionalProperties` -- whose
 * `false` counts as `true` here. Strictly, a key that is required yet not allowed makes the schema
 * unsatisfiable, but it is a slip as a rule (the key was left out of `properties`), and a `never`
 * member, which would make the whole object type unusable, is a worse way to render one than
 * `unknown`.
 */
function valueType(
  schema: NormalizedJSONSchema,
  key: string,
  options: Options,
  processed: Processed,
  matching = matchingPatterns(schema, key, options),
): KeyType {
  const sure = matching.filter(_ => _.isSure)
  if (sure.length) {
    const params = sure.map(({schema: patternSchema}) => {
      const ast = parse(patternSchema, options, key, processed)
      // the index signature had it parsed already, and a comment naming the pattern appended
      // (see `parseSchema`) that the member does better without. (One that is still being parsed, for
      // a schema that leads back to itself, has nothing to copy yet.)
      return !ast.type || hasStandaloneName(ast) ? ast : {...ast, comment: patternSchema.description}
    })
    return {
      ast: params.length === 1 ? params[0] : {params, type: 'INTERSECTION'},
      // as for the index signature: readonly only if nothing writable applies to the key
      isReadOnly: matching.every(_ => isReadOnly(_.schema)),
    }
  }
  // (if one of the patterns may match, `additionalProperties` may not be for this key)
  if (!matching.length && isPlainObject(schema.additionalProperties)) {
    return {
      ast: parse(schema.additionalProperties, options, key, processed),
      isReadOnly: isReadOnly(schema.additionalProperties),
    }
  }
  return {ast: options.unknownAny ? T_UNKNOWN : T_ANY}
}

/**
 * True for a schema that says nothing but which keys are `required` (draft 4+ style) -- give or
 * take annotations, and the `type: 'object'` that is implied anyway (along with the boolean
 * `additionalProperties` the normalizer defaults next to it).
 */
function isRequiredOnly(schema: NormalizedJSONSchema): boolean {
  return (
    Array.isArray(schema.required) &&
    schema.required.length > 0 &&
    Object.keys(schema).every(
      key =>
        key === 'required' ||
        (key === 'type' && schema.type === 'object') ||
        (key === 'additionalProperties' && typeof schema.additionalProperties === 'boolean') ||
        ANNOTATION_KEYWORDS.has(key),
    )
  )
}

/**
 * The schemas around a member of an `allOf`/`anyOf`/`oneOf` that apply to the same instance it
 * does, innermost first, for as far out as they are objects (or don't say): the schema whose set
 * operation it is, then -- when that one is itself inlined as such a member, and only there: a
 * named schema (declared once, however many places refer to it) or a shared one (dereferenced into
 * several, parsed once for all) starts a scope over -- the schema around *it*, and so on out. An
 * intersection `applySchemaTyping` split off of a schema hands its members that schema's scope.
 */
type Scope = readonly NormalizedJSONSchema[]

/**
 * The per-type copies of multi-typed schemas (the `UNION` case, `narrowMember`). The copies share
 * their members, which are parsed once, so no one copy is the schema around them: a copy hands its
 * members an empty scope (its own split-off intersection still sees it).
 */
const perTypeCopies = new WeakSet<LinkedJSONSchema>()

/**
 * The schema of property `key` as declared closest to `schema` among the schemas that apply to
 * the same instance `schema` does: `schema` itself, if its instances are all objects, and the
 * members of its `allOf` (and of theirs, and so on in), then each schema of `scope` the same way.
 * Every schema visited holds for the whole instance, so requiring `key` with the type found for
 * it never asks more than the overall schema already does.
 */
function findDeclaration(schema: NormalizedJSONSchema, key: string, scope: Scope): NormalizedJSONSchema | undefined {
  const seen = new Set<NormalizedJSONSchema>()
  for (const node of [schema, ...scope]) {
    const declaration = findDeclarationIn(node, key, seen)
    if (declaration !== undefined) {
      return declaration
    }
  }
}

/**
 * The schema of property `key` as declared by `schema` itself, or else by a member of its `allOf`
 * or a schema it `extends` (draft 3), recursively
 */
function findDeclarationIn(
  schema: NormalizedJSONSchema,
  key: string,
  seen = new Set<NormalizedJSONSchema>(),
): NormalizedJSONSchema | undefined {
  if (isOpaque(schema) || seen.has(schema) || !isObjectOnly(schema)) {
    return undefined
  }
  seen.add(schema)
  if (hasProperty(schema, key)) {
    return schema.properties![key]
  }
  // `extends` stays on the schema itself when `applySchemaTyping` splits its `allOf` off
  const superSchemas = (schema.extends as unknown as NormalizedJSONSchema[] | undefined) ?? []
  for (const member of ((schema[Intersection] ?? schema).allOf ?? []).concat(superSchemas)) {
    const declaration = findDeclarationIn(member, key, seen)
    if (declaration !== undefined) {
      return declaration
    }
  }
}

/** Of a property in a schema that is also for values of the `others`, so that a value doesn't have to be an object */
interface PartialDeclaration {
  declaration: NormalizedJSONSchema
  others: readonly OtherType[]
}

/** A type that `holder` allows besides objects */
interface OtherType {
  type: JSONSchema4TypeName
  holder: NormalizedJSONSchema
}

/** What `findDeclarationIn` passes over: a declaration in a schema for objects and other types */
function findPartialDeclaration(
  schema: NormalizedJSONSchema,
  key: string,
  seen = new Set<NormalizedJSONSchema>(),
): PartialDeclaration | undefined {
  if (isOpaque(schema) || seen.has(schema)) {
    return undefined
  }
  seen.add(schema)
  const parts = partsOfOtherTypes(schema)
  if (parts) {
    const member = parts.member as NormalizedJSONSchema
    const declaration = findDeclarationIn(member, key)
    const found = declaration !== undefined ? {declaration, others: []} : findPartialDeclaration(member, key, seen)
    return found && {...found, others: [...othersOf(parts.others, parts.holder), ...found.others]}
  }
  const others = otherTypesThanObject(schema)
  if (!isObjectOnly(schema) && !others.length) {
    return undefined
  }
  if (hasProperty(schema, key)) {
    return {declaration: schema.properties![key], others}
  }
  for (const member of (schema[Intersection] ?? schema).allOf ?? []) {
    const declaration = findDeclarationIn(member, key)
    const found = declaration !== undefined ? {declaration, others: []} : findPartialDeclaration(member, key, seen)
    if (found) {
      return {...found, others: [...others, ...found.others]}
    }
  }
}

/** If the `type` of `schema` lists `object`, the others that it lists */
function otherTypesThanObject(schema: NormalizedJSONSchema): OtherType[] {
  const {type} = schema
  return Array.isArray(type) && type.includes('object')
    ? othersOf(
        type.filter(_ => _ !== 'object'),
        schema,
      )
    : []
}

function othersOf(types: readonly JSONSchema4TypeName[], holder: LinkedJSONSchema): OtherType[] {
  return types.map(type => ({type, holder: holder as NormalizedJSONSchema}))
}

/** True unless `schema`'s `type` says its instances may be something other than objects (`required` asks nothing of those) */
function isObjectOnly(schema: NormalizedJSONSchema): boolean {
  return schema.type === undefined || schema.type === 'object'
}

function hasProperty(schema: NormalizedJSONSchema, key: string): boolean {
  const {properties} = schema
  return typeof properties === 'object' && properties !== null && Object.prototype.hasOwnProperty.call(properties, key)
}

/** True for a schema that asks for a name (see `nameFor`) */
function isNamed(schema: NormalizedJSONSchema, options: Options): boolean {
  return nameOf(asWritten(schema), schema[DefinitionKey], options) !== undefined
}

/**
 * The `members` of an `anyOf`/`oneOf` that are for a value of the given `type` (see `narrowMember`), or `undefined` if
 * they say no more about it than that. A member that is only read as another type, because it has `properties` for
 * example, allows any value of this one. It is left out all the same if others name the type.
 */
function narrowMembers(
  members: LinkedJSONSchema[],
  type: JSONSchema4TypeName,
  options: Options,
): LinkedJSONSchema[] | undefined {
  const forType = members.filter(_ => {
    const said = saidTypes(_)
    return !said?.isImplied || said.types.includes(type)
  })
  const narrowed = forType.flatMap(_ => narrowMember(_, type, options))
  const isVacuous = narrowed.length
    ? narrowed.every(_ => isOnlyType(_, type, options))
    : forType.length < members.length
  return isVacuous ? undefined : narrowed
}

/** Whether `schema` allows every value of the given `type`, and has no name for it */
function isOnlyType(schema: LinkedJSONSchema, type: JSONSchema4TypeName, options: Options): boolean {
  return (
    isPlainObject(schema) &&
    schema.type === type &&
    !(schema as NormalizedJSONSchema)[Intersection] &&
    !isNamed(schema as NormalizedJSONSchema, options) &&
    Object.entries(schema).every(
      ([key, value]) =>
        !TYPE_RELEVANT_KEYWORDS.has(key) ||
        key === 'type' ||
        (key === 'required' && Array.isArray(value) && !value.length) ||
        (key === 'additionalProperties' && value === true) ||
        (key === 'minItems' && value === 0),
    )
  )
}

/**
 * `member` (of an `anyOf`/`oneOf`) as it applies to a value of the given `type`: left out if it
 * admits no such value, a copy typed `type` (its own members narrowed the same way) if that is
 * narrower than its `type` -- unless it is a declaration of its own, shared, or already split
 * into an intersection -- else as it is.
 */
function narrowMember(member: LinkedJSONSchema, type: JSONSchema4TypeName, options: Options): LinkedJSONSchema[] {
  if (type === 'null' && Array.isArray(member.enum) && member.enum.includes(null)) {
    return [member] // (its `type` may not say so anymore: see the normalizer)
  }
  if (!admitsType(member, type)) {
    return []
  }
  const narrowed = narrowType(member, type)
  const normalized = member as NormalizedJSONSchema
  if (!narrowed || isNamed(normalized, options) || normalized[Shared] || normalized[Intersection]) {
    return [member]
  }
  const copy = copyMember(member, {...member, type: narrowed})
  copyNames(member, copy)
  perTypeCopies.add(copy)
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (member[key]) {
      copy[key] = member[key]!.flatMap(_ => narrowMember(_, type, options))
    }
  }
  applySchemaTyping(copy)
  return [copy]
}

/**
 * What a TypeScript enum member can hold: a string or a (finite) number. `null`, `true`, an
 * object or an array is a fine `enum` value but not an enum member's (TS2474 / TS18033).
 */
function isEnumMemberValue(value: JSONSchema4Type): boolean {
  return typeof value === 'string' || (typeof value === 'number' && isFinite(value))
}

/**
 * The names of an enum's members, from its `tsEnumNames` (given, or inferred from the values):
 * each name as it is, except one TypeScript would reject. An enum member cannot have a numeric
 * name, quoted or not (TS2452) -- "numeric" meaning the text of a number as TypeScript prints
 * it: `1`, `-1`, `1.5`, but not `+1`, `01`, `1e3` or `Infinity`. Such a name gets a leading
 * underscore (more than one, should another member already be called that; two prefixed names
 * cannot clash with each other, since each ends in its own underscore-free number). The
 * generator quotes whatever is still not an identifier.
 */
function enumMemberNames(names: readonly string[]): string[] {
  const taken = new Set(names)
  return names.map(name => {
    if (!(String(Number(name)) === name && isFinite(Number(name)))) {
      return name
    }
    let legalName = '_' + name
    while (taken.has(legalName)) {
      legalName = '_' + legalName
    }
    return legalName
  })
}

/** Whether the schema of a property is written somewhere else, and this one has a `$ref` to it */
function isReference(schema: NormalizedJSONSchema | boolean, properties: object, key: string): boolean {
  if (isBoolean(schema) || schema[Referenced] === undefined) {
    return false
  }
  const written = schema[WrittenIn]
  return written?.properties !== properties || written.key !== key
}

/** What `parse` gets as the key of `additionalProperties` */
const INDEX_SIGNATURE_KEY = '[k: string]'

/** A schema that `applySchemaTyping` split in two, in one piece again */
function asWritten(schema: NormalizedJSONSchema): NormalizedJSONSchema {
  const intersection = schema[Intersection]
  if (!intersection) {
    return schema
  }
  const {$id, allOf, description, name, title} = intersection
  const moved = {$id, allOf: allOf!.length ? allOf : undefined, description, name, title}
  const given = Object.fromEntries(Object.entries(moved).filter(([, value]) => value !== undefined))
  return {
    ...schema,
    ...given,
    [GivenName]: schema[GivenName],
    [NameForId]: schema[NameForId],
    [NamedByKey]: schema[NamedByKey],
    [Origin]: schema[Origin],
    [Referenced]: schema[Referenced],
    [WrittenIn]: schema[WrittenIn],
  }
}

/** Whether a schema becomes a TypeScript `enum`: only strings and numbers can be in one, `None = null` does not compile */
function isEnum(schema: NormalizedJSONSchema): boolean {
  return schema[Types].has('NAMED_ENUM') && Array.isArray(schema.enum) && schema.enum.every(isEnumMemberValue)
}

/**
 * The name that a schema asks for as `type`, which is not yet the one it gets (see ./names).
 *
 * A schema with an `allOf` beside other keywords, say, is an intersection (see `applySchemaTyping`): `schema`
 * is that intersection if it has an `owner`, and the `owner` itself makes its members. The intersection is the
 * whole type, and takes the name. A member has one only if TypeScript can't do without.
 */
function nameFor(
  schema: NormalizedJSONSchema,
  type: SchemaType,
  options: Options,
  keyName: string | undefined,
  owner?: NormalizedJSONSchema,
): Pick<AST, 'standaloneName' | 'naming'> {
  const byKey = (key: string | undefined): Pick<AST, 'standaloneName' | 'naming'> => ({
    standaloneName: typeName(key) || undefined,
    naming: {source: 'key'},
  })
  const takesKey = type === 'NAMED_ENUM' && isEnum(schema)

  if (!owner && schema[Intersection]) {
    const definitionKey = schema[DefinitionKey]
    if (takesKey) {
      const wish = nameOf(definitionKey === undefined ? schema : asWritten(schema), definitionKey ?? keyName, options)
      return definitionKey === undefined
        ? {
            standaloneName: wish?.name ?? nameByKey(keyName),
            naming: {source: wish?.source === 'definition' ? 'key' : wish?.source, fullName: wish?.fullName},
          }
        : byKey(`${wish?.name ?? definitionKey} enum`)
    }
    return {}
  }

  const whole = asWritten(owner ?? schema)
  const definitionKey = (owner ?? schema)[DefinitionKey]
  const wish = nameOf(whole, definitionKey ?? (takesKey ? keyName : undefined), options)
  const isByKey = wish?.source === 'definition' && definitionKey === undefined
  const title = typeof whole.title === 'string' ? whole.title : undefined
  const origin = whole[Origin]
  const isDefinitionCopy = whole[Referenced]?.isDefinition
  const isProperty = whole[WrittenIn] !== undefined
  return {
    // (an enum can't do without a name, whatever its key or title)
    standaloneName:
      wish?.name ?? (takesKey ? nameByKey(definitionKey ?? keyName ?? (whole.title || undefined)) : undefined),
    naming:
      wish || definitionKey !== undefined || title !== undefined || origin || isDefinitionCopy !== undefined
        ? {
            source: isByKey || (!wish && definitionKey === undefined) ? 'key' : wish?.source,
            // (the URL is that of the definition itself, not of what adds to it)
            fullName: isDefinitionCopy ? undefined : wish?.fullName,
            definitionKey,
            title,
            origin,
            isDefinitionCopy,
            isProperty,
          }
        : isProperty
          ? UNNAMED_PROPERTY
          : UNNAMED,
  }
}

/** The `naming` of most types, which ask for no name: one for all, as a large schema has a hundred thousand of them */
const UNNAMED: Naming = Object.freeze({source: 'key', isProperty: false} as const)
const UNNAMED_PROPERTY: Naming = Object.freeze({source: 'key', isProperty: true} as const)

/** The name of an `enum` whose key can't be one: `_404` */
function nameByKey(key: string | undefined): string | undefined {
  return key === undefined ? undefined : typeName(`_${key}`) || undefined
}

const CLOSED_EMPTY_OBJECT_PARAM: TInterfaceParam = {
  ast: T_NEVER_ADDITIONAL_PROPERTIES,
  isIndexSignature: true,
  isPatternProperty: false,
  isRequired: true,
  isUnreachableDefinition: false,
  keyName: '[k: string]',
}

function newInterface(
  schema: SchemaSchema,
  naming: Pick<AST, 'standaloneName' | 'naming'>,
  scope: Scope,
  options: Options,
  processed: Processed,
  keyName?: string,
): TInterface {
  const {params, patternProperties} = parseSchema(schema, scope, options, processed)
  const isClosed =
    schema.additionalProperties === false ||
    (allowedNames(schema) !== undefined ? !undeclaredRequired(schema).length : schema.patternProperties !== undefined)
  // `extends` holds schemas once dereferenced, whatever the draft 4 typings say
  const superTypes = ((schema.extends as SchemaSchema[] | undefined) ?? []).map(
    _ => parse(_, options, undefined, processed) as TNamedInterface,
  )
  return {
    comment: schema.description,
    deprecated: schema.deprecated,
    keyName,
    // A closed object (`additionalProperties: false`) that declares no members of
    // its own accepts nothing but the empty object. Emitting `{}` for it would say
    // the opposite: in TypeScript `{}` accepts any non-nullish value. Express the
    // constraint with a `never` index signature instead, which is what
    // `Record<string, never>` desugars to. Unreachable definitions (with the
    // `unreachableDefinitions` option) ride along as params only to get declared, never
    // as members, so they are kept beside the signature and do not count as members.
    params:
      params.every(_ => _.isUnreachableDefinition || _.isPatternProperty) && superTypes.length === 0 && isClosed
        ? [...params, CLOSED_EMPTY_OBJECT_PARAM]
        : params,
    patternProperties,
    ...naming,
    superTypes,
    type: 'INTERFACE',
    ...(schema[Api]?.hasNumericKeys && {hasNumericKeys: true}),
  }
}

/**
 * Draft 4+ lists an object's required properties on the object schema (`required: [...]`).
 * Draft 3 instead flagged each property schema (`required: true`), and some generators still
 * emit that form. Support both, reading the draft 3 form only when it is strictly `true` so
 * that a property's own `required` array (which of *its* properties are required) is never
 * mistaken for the flag.
 */
function isRequired(parentSchema: SchemaSchema, key: string, propertySchema: NormalizedJSONSchema): boolean {
  if (propertySchema.required === true) {
    return true
  }
  const required: unknown = parentSchema.required
  if (Array.isArray(required)) {
    return required.includes(key)
  }
  // Not a list, but clear enough: one name, or the list that a `$ref` with siblings was merged into (`{0: 'a', type: …}`)
  return required === key || (typeof required === 'object' && Object.values(required ?? {}).includes(key))
}

/**
 * The draft 7 `readOnly` annotation. Only a strict `true` counts; boolean schemas carry none.
 */
function isReadOnly(schema: LinkedJSONSchema | boolean): boolean {
  return !isBoolean(schema) && schema.readOnly === true
}

/**
 * Helper to parse schema properties into params on the parent schema's type
 */
function parseSchema(
  schema: SchemaSchema,
  scope: Scope,
  options: Options,
  processed: Processed,
): Pick<TInterface, 'params' | 'patternProperties'> {
  throwIfUnresolved(schema.properties)
  throwIfUnresolved(schema.patternProperties)
  const siblingPatterns = Object.keys(schema.patternProperties ?? {})
  const asts: TInterfaceParam[] = Object.entries(schema.properties ?? {}).map(([key, value]) => ({
    ast: parse(value, options, key, processed),
    isIndexSignature: false,
    isPatternProperty: false,
    isReadOnly: isReadOnly(value),
    isRequired:
      isRequired(schema, key, value) ||
      (options.removeOptionalIfDefaultExists &&
        !isBoolean(value) &&
        'default' in value &&
        !schema[Api]?.isDefaultOptional &&
        !schema[Api]?.withoutDefault?.has(key)),
    isUnreachableDefinition: false,
    defaultText: defaultTextOf(schema.properties!, key),
    siblingPatterns,
    isReference: isReference(value, schema.properties!, key),
    keyName: key,
  }))

  // rendered through index signatures (below), not as params of their own
  const patternProperties: PatternParam[] = Object.entries(schema.patternProperties ?? {}).map(([pattern, value]) => ({
    ...keysOfPattern(pattern),
    param: {
      ast: parse(value, options, pattern, processed),
      isIndexSignature: false,
      isPatternProperty: true,
      isReadOnly: isReadOnly(value),
      isReference: isReference(value, schema.patternProperties!, pattern),
      isRequired: isRequired(schema, pattern, value),
      isUnreachableDefinition: false,
      keyName: pattern,
    },
  }))

  const unreachableDefinitions: TInterfaceParam[] = !options.unreachableDefinitions
    ? []
    : parseUnused(schema, options, processed).map(({key, ast}) => ({
        ast,
        isIndexSignature: false,
        isPatternProperty: false,
        isRequired: isRequired(schema, key, schema.$defs![key]),
        isUnreachableDefinition: true,
        keyName: key,
      }))

  // A key that is `required` but has no `properties` entry is a member all the same (`required`
  // doesn't depend on `properties`, in any draft), typed by whatever does apply to a value at that
  // key: a declaration among the schemas that go with this one (see `findDeclaration`), else this
  // schema's `patternProperties`/`additionalProperties` (see `valueType`).
  const undeclared = undeclaredRequired(schema)
  asts.push(
    ...requireKeys(undeclared, key => {
      const declaration = findDeclaration(schema, key, scope)
      if (declaration === undefined) {
        return valueType(schema, key, options, processed)
      }
      // split off from an `allOf` (see `applySchemaTyping`): `parseRequired` adds the keys its
      // members declare, beside this interface
      return schema[Intersection] ? undefined : declaredType(declaration, key, options, processed)
    }),
  )

  // With `propertyNames: {enum: […]}` there are no other keys, and each one can be a member
  const names = allowedNames(schema)
  if (names) {
    const others = names.filter(_ => !hasProperty(schema, _) && !undeclared.includes(_))
    asts.push(
      ...requireKeys(others, key => {
        const matching = matchingPatterns(schema, key, options)
        return schema.additionalProperties !== false || matching.length
          ? valueType(schema, key, options, processed, matching)
          : undefined
      }).map(_ => ({..._, isListed: true, isRequired: false})),
    )
    return {params: asts.concat(unreachableDefinitions)}
  }

  const rest = typeOfOtherKeys(schema, patternProperties, options, processed)
  const isClosed =
    schema.additionalProperties === false || !(schema.additionalProperties ?? options.additionalProperties)
  const listed = new Set(asts.map(_ => _.keyName))
  const {named, signatures, declaredOnly, inKeyTypes} = parsePatterns(patternProperties, rest, isClosed, listed)
  // A pattern for certain keys only, such as `^(in|ex)clude$`, gives properties: TypeScript has no index signature for them
  asts.push(...named)

  // Declaration order as on master: types from patternProperties before unreachable definitions,
  // a signature that comes from additionalProperties alone after them.
  return patternProperties.length
    ? {
        params: asts.concat(signatures, declaredOnly, unreachableDefinitions),
        patternProperties: patternProperties.map(({param: {ast, keyName}}, i) => ({
          ast,
          pattern: keyName,
          isInKeyType: inKeyTypes.has(patternProperties[i]),
        })),
      }
    : {params: asts.concat(unreachableDefinitions, signatures)}
}

/** One of the `patternProperties`, and its keys as TypeScript can tell them */
interface PatternParam extends PatternKeys {
  param: TInterfaceParam
}

/**
 * What a key that no `properties` or `patternProperties` are for can hold: nothing (`undefined`), or a type.
 *
 * A schema without `additionalProperties` allows anything there. But if TypeScript can't tell which keys match a pattern,
 * to say so would give `[k: string]: unknown`, without a word of the pattern's type. So the pattern's type is then the one
 * for all keys.
 */
function typeOfOtherKeys(
  {additionalProperties}: SchemaSchema,
  patterns: PatternParam[],
  options: Options,
  processed: Processed,
): TInterfaceParam | undefined {
  const isOpen =
    additionalProperties ??
    (!patterns.length ||
      (options.additionalProperties && patterns.every(_ => _.isExact || _.param.ast.type === 'NEVER')))
  if (isOpen === false) {
    return undefined
  }
  const isSchema = isOpen !== true
  return {
    ast: isSchema
      ? parse(isOpen, options, INDEX_SIGNATURE_KEY, processed)
      : options.unknownAny
        ? T_UNKNOWN_ADDITIONAL_PROPERTIES
        : T_ANY_ADDITIONAL_PROPERTIES,
    isIndexSignature: false,
    isPatternProperty: true,
    isReadOnly: isSchema && isReadOnly(isOpen),
    isRequired: false,
    isUnreachableDefinition: false,
    keyName: INDEX_SIGNATURE_KEY,
  }
}

/**
 * The index signatures for `patternProperties` and for the keys that they leave (`rest`):
 *
 *     {patternProperties: {'^x-': {type: 'string'}}, additionalProperties: {type: 'number'}}
 *     {[k: `x-${string}`]: string; [k: string]: string | number}
 *
 * TypeScript wants the second to allow what the first does (see `generateIndexSignatureType`), and checks a value
 * against every index signature that is for its key, as JSON Schema does with patterns.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.2
 */
function parsePatterns(
  patterns: PatternParam[],
  rest: TInterfaceParam | undefined,
  /** There are no other keys than those of `properties` and `patternProperties` */
  isClosed: boolean,
  /** The keys that are in the type already */
  listed: ReadonlySet<string>,
): {
  /** The properties whose names patterns list */
  named: TInterfaceParam[]
  signatures: TInterfaceParam[]
  /** Listed only so that their named types get declared */
  declaredOnly: TInterfaceParam[]
  /** The patterns that need no comment to say which keys they are for */
  inKeyTypes: Set<PatternParam>
} {
  const named = new Map<string, TInterfaceParam>()
  const inKeyTypes = new Set<PatternParam>()
  const declaredOnly = new Set<TInterfaceParam>()
  const allowsAnything = ({ast}: TInterfaceParam) => ast.type === 'ANY' || ast.type === 'UNKNOWN'
  const isForAllKeys = !isClosed || patterns.some(_ => _.keys.some(isAnyKey))
  const ofAnyKey: TInterfaceParam[] = []
  const ofSomeKeys: PatternParam[] = []
  for (const pattern of patterns) {
    const {isExact, keys, param} = pattern
    if (!isForAllKeys && param.ast.type === 'NEVER' && !patterns.some(_ => _ !== pattern && shareKeys(pattern, _))) {
      continue // (no other key is allowed either)
    }
    const names = keys.map(onlyKey).filter(_ => _ !== undefined)
    const types = keys.filter(_ => _.includes(ANYTHING))
    // Where all keys have an index signature, one for some of them is only of use if it says more, and is only right
    // if it isn't for more of them than the pattern
    if (isForAllKeys && (!isExact || (types.length > 0 && allowsAnything(param)))) {
      ofAnyKey.push(param)
      continue
    }
    if (isExact) {
      inKeyTypes.add(pattern)
    }
    if (types.some(isAnyKey)) {
      ofAnyKey.push(param)
      continue
    }
    for (const keyName of names) {
      if (listed.has(keyName)) {
        declaredOnly.add(param)
        continue
      }
      const other = named.get(keyName)
      named.set(keyName, {
        ...param,
        // (both apply)
        ...(other && {
          ast: {params: [other.ast, param.ast], type: 'INTERSECTION'},
          isReadOnly: other.isReadOnly && param.isReadOnly,
          isReference: false,
        }),
        isListed: true,
        isPatternProperty: false,
        isRequired: false,
        keyName,
        siblingPatterns: patterns.filter(_ => _ !== pattern).map(_ => _.param.keyName),
      })
    }
    if (types.length) {
      ofSomeKeys.push({...pattern, keys: types})
    }
  }

  const signatures = signaturesOf(ofSomeKeys)
  const ofAll = [...ofAnyKey]
  if (rest && patterns.some(_ => _.isExact && _.keys.some(isAnyKey))) {
    declaredOnly.add(rest) // (a pattern is for the other keys too)
  } else if (rest && allowsAnything(rest)) {
    ofAll.splice(0).forEach(_ => declaredOnly.add(_))
    ofAll.push(rest)
  } else if (rest) {
    ofAll.push(rest)
  }
  if (ofAll.length) {
    signatures.push({keys: undefined, members: ofAll})
  }
  for (const {members} of signatures) {
    if (members.length > 1) {
      members.forEach(_ => declaredOnly.add(_))
    }
  }
  return {
    declaredOnly: [...declaredOnly],
    inKeyTypes,
    named: [...named.values()],
    signatures: signatures.map(({keys, members}) => indexSignatureOf(members, keys)),
  }
}

/** The key types of `patterns`, each once (TypeScript allows no more), with the types of the patterns that it is for */
function signaturesOf(patterns: PatternParam[]): {keys: KeyTemplate[] | undefined; members: TInterfaceParam[]}[] {
  const signatures: {keys: KeyTemplate[]; members: TInterfaceParam[]}[] = []
  const done: KeyTemplate[] = []
  for (const key of patterns.flatMap(_ => _.keys)) {
    if (done.some(_ => isSameKey(_, key))) {
      continue
    }
    done.push(key)
    const [own, others] = partition(patterns, _ => _.keys.some(_ => isSameKey(_, key)))
    // One that is for more keys than its pattern also has to allow what other patterns say about those
    const isExact = own.every(_ => _.isExact)
    const members = [...own, ...others.filter(_ => !isExact && _.keys.some(_ => mayOverlap(_, key)))].map(_ => _.param)
    const same = signatures.find(_ => _.members.length === members.length && members.every(m => _.members.includes(m)))
    if (same) {
      same.keys.push(key)
    } else {
      signatures.push({keys: [key], members})
    }
  }
  return signatures
}

function isSameKey(a: KeyTemplate, b: KeyTemplate): boolean {
  return a.length === b.length && a.every((part, i) => part === b[i])
}

function shareKeys({keys: a}: PatternKeys, {keys: b}: PatternKeys): boolean {
  return a.some(key => b.some(_ => mayOverlap(key, _)))
}

function partition<T>(all: readonly T[], isFirst: (one: T) => boolean): [T[], T[]] {
  return [all.filter(isFirst), all.filter(_ => !isFirst(_))]
}

/** The index signature that is for the keys of all of `members` */
function indexSignatureOf(members: TInterfaceParam[], keyTypes?: KeyTemplate[]): TInterfaceParam {
  return {
    ast:
      members.length === 1
        ? members[0].ast
        : {isOfPatterns: true, keyName: INDEX_SIGNATURE_KEY, type: 'UNION', params: members.map(_ => _.ast)},
    isIndexSignature: true,
    isPatternProperty: false,
    // nothing writable may come in through a readonly index signature
    isReadOnly: members.every(_ => _.isReadOnly),
    // (it already says that a key may be missing)
    isRequired: true,
    isUnreachableDefinition: false,
    keyName: INDEX_SIGNATURE_KEY,
    keyTypes,
  }
}
