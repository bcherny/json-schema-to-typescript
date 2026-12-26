import {JSONSchema4Type, JSONSchema4TypeName} from 'json-schema'
import {Options} from './'
import {applySchemaTyping} from './typesOfSchema'
import type {AST, TInterface, TInterfaceParam, TIntersection, TNamedInterface, TTuple} from './types/AST'
import {
  hasStandaloneName,
  T_ANY,
  T_ANY_ADDITIONAL_PROPERTIES,
  T_NEVER_ADDITIONAL_PROPERTIES,
  T_UNKNOWN,
  T_UNKNOWN_ADDITIONAL_PROPERTIES,
} from './types/AST'
import type {EnumJSONSchema, LinkedJSONSchema, NormalizedJSONSchema, SchemaSchema, SchemaType} from './types/JSONSchema'
import {
  ClosedByOption,
  DefinitionKey,
  ExternalName,
  Intersection,
  Shared,
  Source,
  Types,
  isBoolean,
  isPrimitive,
} from './types/JSONSchema'
import {ANNOTATION_KEYWORDS, SCHEMA_HOLDING_KEYWORDS, TYPE_RELEVANT_KEYWORDS} from './keywords'
import {DereferencedPaths} from './resolver'
import {
  admitsType,
  formatTypeOf,
  generateName,
  hasType,
  isOpaque,
  isPlainObject,
  justName,
  log,
  nameOf,
  narrowType,
  rootNameFromFile,
  toSafeString,
  testPattern,
} from './utils'
import {checkKeywords, MalformedKeywordError} from './validator'

export type Processed = Map<NormalizedJSONSchema, Map<SchemaType, AST>>

export type UsedNames = Set<string>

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
  usedNames: UsedNames,
): AST {
  if (isBoolean(schema)) {
    return {
      ...parseBooleanSchema(schema, undefined, options),
      standaloneName: generateName(rootNameFromFile(fileName), usedNames),
    }
  }
  let names: Set<string> | undefined
  declaredNames.set(usedNames, () => (names ??= namesAskedFor(schema, options)))
  return parse(schema, options, undefined, processed, usedNames)
}

/** `namesAskedFor` in the document whose names in use are the key */
const declaredNames = new WeakMap<UsedNames, () => Set<string>>()

/**
 * The names that schemas in the document ask for (by `customName`, a `title`, an `$id` or the key of a
 * definition), where the output will have a type for them: a definition counts when something refers to
 * it, or with `unreachableDefinitions`.
 */
function namesAskedFor(root: NormalizedJSONSchema, options: Options): Set<string> {
  const names = new Set<string>()
  const seen = new Set<unknown>()
  function visit(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(visit)
      return
    }
    if (!isPlainObject(value) || seen.has(value)) {
      return
    }
    seen.add(value)
    const schema = value as NormalizedJSONSchema
    const name = nameOf(schema, schema[DefinitionKey], options)
    if (name) {
      names.add(toSafeString(name))
    }
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      const held: unknown = schema[keyword]
      const isEmitted =
        TYPE_RELEVANT_KEYWORDS.has(keyword) ||
        (options.unreachableDefinitions && (keyword === 'definitions' || keyword === '$defs'))
      if (held && isEmitted) {
        visit(holds === 'schemaMap' ? Object.values(held) : held)
      }
    }
    visit(schema[Intersection])
  }
  visit(root)
  return names
}

/** Whether a schema is an `enum` to declare, or passes the key it is given on to one (see `arrayKey`) */
function holdsEnum(value: unknown, seen = new Set<unknown>()): boolean {
  if (Array.isArray(value)) {
    return value.some(_ => holdsEnum(_, seen))
  }
  if (!isPlainObject(value) || seen.has(value)) {
    return false
  }
  seen.add(value)
  const schema = value as NormalizedJSONSchema
  return (
    'tsEnumNames' in schema ||
    [schema.items, schema.additionalItems, schema.anyOf, schema.oneOf, schema.allOf, schema[Intersection]].some(_ =>
      holdsEnum(_, seen),
    )
  )
}

/**
 * The key that the items of an array take from its name or key, for an `enum` among them to be declared
 * under: `RolesItems` for `roles`. Nobody wrote that name, so it makes way for a schema that somebody
 * did call `RolesItems`, wherever in the document it is, by a number on this one.
 */
function itemsKey(
  key: string | undefined,
  items: NormalizedJSONSchema | undefined,
  usedNames: UsedNames,
): string | undefined {
  if (key === undefined) {
    return undefined
  }
  const name = `${key}Items`
  if (!holdsEnum(items)) {
    return name
  }
  const declared = declaredNames.get(usedNames)?.()
  if (!declared?.has(toSafeString(name))) {
    return name
  }
  let counter = 1
  while (declared.has(toSafeString(`${name}${counter}`))) {
    counter++
  }
  return `${name}${counter}`
}

export function parse(
  schema: NormalizedJSONSchema | JSONSchema4Type,
  options: Options,
  keyName?: string,
  processed: Processed = new Map(),
  usedNames = new Set<string>(),
  enclosing: Scope = [],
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
    const seen = processed.get(intersection)?.get('ALL_OF')
    if (seen) {
      return seen
    }
    const ast = parseAsTypeWithCache(intersection, 'ALL_OF', options, keyName, processed, usedNames, alongside, schema)
    const {params} = ast as TIntersection
    // `deprecated` is about the whole type, not only the members below. (Whether that gets a declaration to say it
    // on is not settled yet: see `nameAnonymousRecursiveTypes`)
    ast.deprecated = schema.deprecated
    types.forEach(type => {
      params.push(parseAsTypeWithCache(schema, type, options, keyName, processed, usedNames, scope))
    })

    log('blue', 'parser', 'Types:', [...types], 'Input:', schema, 'Output:', ast)
    return ast
  }

  if (types.size === 1) {
    const type = [...types][0]
    const ast = parseAsTypeWithCache(schema, type, options, keyName, processed, usedNames, scope)
    log('blue', 'parser', 'Type:', type, 'Input:', schema, 'Output:', ast)
    return ast
  }

  throw new ReferenceError('Expected intersection schema. Please file an issue on GitHub.')
}

/** How many times as long the output may be for what is written out more than once, if it is longer than any usual one */
const MAX_REPETITION = 20
const MAX_WRITTEN = 50_000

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
  usedNames: UsedNames,
): void {
  const refNames = new Map<AST, string>()
  processed.forEach((asts, schema) => {
    const name = justName(dereferencedPaths.get(schema))
    if (name) {
      asts.forEach(_ => refNames.set(_, name))
    }
  })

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
          target.standaloneName = generateName(refNames.get(target) ?? target.keyName ?? closestName(path), usedNames)
          target.isExternal = isDeclaredExternally(target)
          named = true
        }
        return
      }
      path.push(node)
      subtrees(node).forEach(visit)
      path.pop()
      done.add(node)
    }
    while (roots.length) {
      visit(roots.pop()!)
    }
  } while (named)
  nameRepeatedTypes()

  // What has no name is written out wherever it is used, with all that is in it. When a recursive schema is
  // combined with itself in several ways that can be millions of times, so name what is used more than once
  function nameRepeatedTypes(): void {
    const sizes = new Map<AST, number>()
    const repeated = new Set<AST>()
    const roots = [...asts]
    // (no end of cycles: each of those has a name in it by now)
    const measure = (node: AST): number => {
      let size = 1
      // (the type of an index signature takes in those of the properties: they are written out again there)
      const again = node.type === 'INTERFACE' && node.params.some(_ => _.isIndexSignature && !isUnknown(_.ast))
      for (const _ of again ? [...subtrees(node), ...subtrees(node)] : subtrees(node)) {
        if (hasStandaloneName(_)) {
          roots.push(_)
        } else if (sizes.has(_)) {
          repeated.add(_)
          size += sizes.get(_)!
        } else {
          size += measure(_)
        }
      }
      sizes.set(node, size)
      return size
    }
    let written = 0
    while (roots.length) {
      const root = roots.pop()!
      written += sizes.has(root) ? 0 : measure(root)
    }
    if (written < MAX_WRITTEN || written < MAX_REPETITION * sizes.size) {
      return
    }
    for (const node of repeated) {
      if (subtrees(node).length > 1) {
        node.standaloneName = generateName(refNames.get(node) ?? node.keyName ?? 'Shared', usedNames)
        node.isExternal = isDeclaredExternally(node)
      }
    }
  }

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

function isUnknown({type}: AST): boolean {
  return type === 'UNKNOWN' || type === 'ANY'
}

function subtrees(ast: AST): AST[] {
  switch (ast.type) {
    case 'ARRAY':
      return [ast.params]
    case 'INTERFACE':
      return ast.params.map(_ => _.ast).concat(ast.superTypes)
    case 'INTERSECTION':
    case 'UNION':
      return ast.params
    case 'TUPLE':
      return ast.spreadParam ? ast.params.concat(ast.spreadParam) : ast.params
    default:
      return []
  }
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
  usedNames: UsedNames,
): AST[] {
  // (a boolean root holds no definitions)
  if (!options.unreachableDefinitions || isBoolean(rootSchema) || declaresInterface(rootSchema)) {
    return []
  }

  return Object.entries(rootSchema.$defs ?? {}).map(([key, value]) =>
    parseUnreachableDefinition(value, key, options, processed, usedNames),
  )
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
  usedNames: UsedNames,
): AST {
  const wasUnused = isUnused
  isUnused = true
  let ast: AST
  try {
    ast = parse(schema, options, key, processed, usedNames)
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
  usedNames: UsedNames,
  scope: Scope,
  /** The schema `applySchemaTyping` split `schema` off of, when `schema` is such an intersection */
  owner?: NormalizedJSONSchema,
): AST {
  // (each time, as what a definition may hold depends on whether it is used)
  checkSchema(schema, keyName)

  // If we've seen this node before, return it.
  let cachedTypeMap = processed.get(schema)
  if (!cachedTypeMap) {
    cachedTypeMap = new Map()
    processed.set(schema, cachedTypeMap)
  }
  const cachedAST = cachedTypeMap.get(type)
  if (cachedAST) {
    return cachedAST
  }

  // Cache processed ASTs before they are actually computed, then update
  // them in place using set(). This is to avoid cycles.
  // TODO: Investigate alternative approaches (lazy-computing nodes, etc.)
  const ast = {} as AST
  cachedTypeMap.set(type, ast)

  // Update the AST in place. This updates the `processed` cache, as well
  // as any nodes that directly reference the node.
  try {
    Object.assign(ast, parseNonLiteral(schema, type, options, keyName, processed, usedNames, scope, owner))
  } catch (e) {
    // (a member of an `anyOf`, say, has no name of its own to be found by)
    throw e instanceof MalformedKeywordError ? e.within({key: nameInError(schema, keyName)}) : e
  }
  // Where the schema was read from (`imports` mode only), so the generator can tell a
  // type another file declares from one this file has to declare itself
  if (schema[Source]) {
    ast.source = schema[Source]
  }
  if (schema[ExternalName] !== undefined) {
    const {name, definitionKey} = schema[ExternalName]
    ast.externalName = options.customName?.(schema, definitionKey) || name
    ast.isExternal = isDeclaredExternally(ast)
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

/**
 * Whether the other file that a type is from, if it is, has it under the name it got here. It hasn't
 * if the name comes from a key in this file (`properties: {bg: {$ref: 'colors.json#/definitions/Color'}}`
 * names an `enum` there `Bg`), or had to be numbered.
 */
function isDeclaredExternally({externalName, standaloneName}: AST): boolean {
  return externalName !== undefined && standaloneName === toSafeString(externalName)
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
  usedNames: UsedNames,
  scope: Scope,
  owner?: NormalizedJSONSchema,
): AST {
  const keyNameFromDefinition = schema[DefinitionKey]

  switch (type) {
    case 'ALL_OF': {
      const name = standaloneName(schema, keyNameFromDefinition, usedNames, options)
      const members = schema.allOf!
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: name,
        params: members
          .map(memberSchema => parseMember(memberSchema, schema, scope, options, processed, usedNames, name ?? keyName))
          .concat(
            parseRequired(
              schema,
              owner ?? schema,
              // what else renders as an object type in this intersection: a member, or -- when
              // this is the intersection `applySchemaTyping` split off of a schema -- that
              // schema's other types, which `parse` appends next
              owner !== undefined || members.some(memberSchema => isObjectSchema(memberSchema)),
              name,
              scope,
              options,
              processed,
              usedNames,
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
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
      }
    case 'ANY_OF': {
      const name = standaloneName(schema, keyNameFromDefinition, usedNames, options)
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: name,
        params: parseBranches(schema.anyOf!, schema, scope, options, processed, usedNames, name ?? keyName),
        type: 'UNION',
      }
    }
    case 'BOOLEAN':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
        type: 'BOOLEAN',
      }
    case 'CUSTOM_TYPE':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        params: schema.tsType!,
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
        type: 'CUSTOM_TYPE',
      }
    case 'NAMED_ENUM': {
      const values = (schema as EnumJSONSchema).enum!
      // A TypeScript enum member holds a string or a number: an `enum` with a `null`,
      // boolean, object or array value cannot become one (`None = null` does not compile),
      // so it is typed as a union of its values instead, like an `enum` without `tsEnumNames`.
      if (!values.every(isEnumMemberValue)) {
        return parseNonLiteral(schema, 'UNNAMED_ENUM', options, keyName, processed, usedNames, scope)
      }
      const enumName = standaloneName(schema, keyNameFromDefinition ?? keyName, usedNames, options)
      // A TypeScript enum declaration requires a name. In positions that supply
      // none (an `anyOf`/`oneOf` branch, say) fall back to a union of literals
      // rather than emitting a nameless `export enum { ... }`, which is invalid.
      if (!enumName) {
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
        standaloneName: enumName,
        params: values.map((_, n) => ({
          ast: parseLiteral(_, undefined),
          keyName: memberNames[n],
        })),
        type: 'ENUM',
      }
    }
    case 'NAMED_SCHEMA':
      return newInterface(schema as SchemaSchema, scope, options, processed, usedNames, keyName)
    case 'NEVER':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
        type: 'NEVER',
      }
    case 'NULL':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
        type: 'NULL',
      }
    case 'NUMBER':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
        type: 'NUMBER',
      }
    case 'OBJECT':
      return {
        comment: schema.description,
        keyName,
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
        type: 'OBJECT',
        deprecated: schema.deprecated,
      }
    case 'ONE_OF': {
      const name = standaloneName(schema, keyNameFromDefinition, usedNames, options)
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: name,
        params: parseBranches(schema.oneOf!, schema, scope, options, processed, usedNames, name ?? keyName),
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
      throw new ReferenceError(
        `Failed to resolve $ref "${schema.$ref}"` +
          (keyNameFromDefinition ? ` in definition "${keyNameFromDefinition}"` : '') +
          '. This usually means the $ref is part of a cycle with no concrete base case, so it can never resolve to an actual type.',
      )
    case 'STRING': {
      const ast = {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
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
        const name = standaloneName(schema, keyNameFromDefinition, usedNames, options)
        const arrayType: TTuple = {
          comment: schema.description,
          deprecated: schema.deprecated,
          isReadOnly: isReadOnly(schema),
          keyName,
          maxItems,
          minItems,
          standaloneName: name,
          params: schema.items.map(_ => parse(_, options, arrayKey(_, name ?? keyName), processed, usedNames)),
          type: 'TUPLE',
        }
        if (schema.additionalItems === true) {
          arrayType.spreadParam = options.unknownAny ? T_UNKNOWN : T_ANY
        } else if (schema.additionalItems) {
          arrayType.spreadParam = parse(
            schema.additionalItems,
            options,
            arrayKey(schema.additionalItems, name ?? keyName),
            processed,
            usedNames,
          )
        }
        return arrayType
      } else {
        const name = standaloneName(schema, keyNameFromDefinition, usedNames, options)
        return {
          comment: schema.description,
          deprecated: schema.deprecated,
          isReadOnly: isReadOnly(schema),
          keyName,
          standaloneName: name,
          // (the key names a titleless `enum` among the items: see the ENUM case)
          params: parse(
            schema.items!,
            options,
            itemsKey(name ?? keyName, schema.items, usedNames),
            processed,
            usedNames,
          ),
          type: 'ARRAY',
        }
      }
    case 'UNION': {
      const unionName = standaloneName(schema, keyNameFromDefinition, usedNames, options)
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: unionName,
        params: (schema.type as JSONSchema4TypeName[]).flatMap(type => {
          const {$id, description, title, ...rest} = schema
          const member: LinkedJSONSchema = {...rest, type}
          // The schema's `anyOf`/`oneOf` hold within each of its types (`typesOfSchema` leaves
          // them to this case): keep the members a value of this type can match, narrowed to
          // it, and leave out a type that no member admits
          for (const key of ['anyOf', 'oneOf'] as const) {
            if (key in member) {
              member[key] = member[key]!.flatMap(_ => narrowMember(_, type, options))
              if (!member[key]!.length) {
                if (schema[key]!.length) {
                  log('yellow', 'parser', `No ${key} member admits "${type}": left out of the union`, schema)
                }
                return []
              }
            }
          }
          applySchemaTyping(member)
          perTypeCopies.add(member)
          return [parse(member, options, arrayKey(member, unionName ?? keyName), processed, usedNames)]
        }),
        type: 'UNION',
      }
    }
    case 'UNNAMED_ENUM':
      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        keyName,
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
        params: (schema as EnumJSONSchema).enum!.map(_ => parseLiteral(_, undefined)),
        type: 'UNION',
      }
    case 'UNNAMED_SCHEMA':
      return newInterface(schema as SchemaSchema, scope, options, processed, usedNames, keyName, keyNameFromDefinition)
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
          standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
          type: 'TUPLE',
        }
      }

      return {
        comment: schema.description,
        deprecated: schema.deprecated,
        isReadOnly: isReadOnly(schema),
        keyName,
        params,
        standaloneName: standaloneName(schema, keyNameFromDefinition, usedNames, options),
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
  usedNames: UsedNames,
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
      ...interfaceOf(requireKeys(required, key => requiredKeyType(schema, key, scope, options, processed, usedNames))),
    }
  }
  // a member inlined here and only here hands `scope` on to members of its own (see `Scope`)
  const inlined = !isPrimitive(member) && !member[Shared] && !isNamed(member, options)
  return parse(member, options, arrayKey(member, key), processed, usedNames, inlined ? scope : [])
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
  members: NormalizedJSONSchema[],
  schema: NormalizedJSONSchema,
  scope: Scope,
  options: Options,
  processed: Processed,
  usedNames: UsedNames,
  key?: string,
): AST[] {
  const keys = undeclaredRequired(schema)
  return members.map(member => {
    const ast = parseMember(member, schema, scope, options, processed, usedNames, key)
    // The keys the branch doesn't declare go on the intersection instead, once, when `schema` was
    // split off of one (see `parseRequired`), and never on a branch that may match something other
    // than objects: `required` asks nothing of those, and the intersection would exclude them
    const takesRest = keys.length > 0 && !schema[Intersection] && isObjectSchema(member)
    const params = requireKeys(keys, key => {
      const own = findDeclarationIn(member, key)
      if (own !== undefined) {
        return declaredType(own, key, options, processed, usedNames)
      }
      return takesRest ? requiredKeyType(schema, key, scope, options, processed, usedNames) : undefined
    })
    return params.length ? {params: [ast, interfaceOf(params)], type: 'INTERSECTION'} : ast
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
  standaloneName: string | undefined,
  scope: Scope,
  options: Options,
  processed: Processed,
  usedNames: UsedNames,
): AST[] {
  const keys = undeclaredRequired(owner)
  const declarations = new Map(keys.map(key => [key, findDeclaration(schema, key, scope)]))
  // the keys declared nowhere too, unless the owner has an interface of its own to list them or
  // may match something other than objects
  const takesRest =
    keys.some(key => declarations.get(key) === undefined) && !declaresInterface(owner) && isObjectSchema(owner)
  if (takesRest && !besideObjects) {
    // its definitions are not this interface's to declare (`parseUnreachableDefinitions` sees to a root's)
    return [
      interfaceOf(
        parseSchema(
          owner as SchemaSchema,
          scope,
          {...options, unreachableDefinitions: false},
          processed,
          usedNames,
          standaloneName,
        ),
      ),
    ]
  }
  const params = requireKeys(keys, key => {
    const declaration = declarations.get(key)
    if (declaration !== undefined) {
      return declaredType(declaration, key, options, processed, usedNames)
    }
    return takesRest ? valueType(owner, key, options, processed, usedNames) : undefined
  })
  return params.length ? [interfaceOf(params)] : []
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

function isObjectSchema(schema: NormalizedJSONSchema, seen = new Set<NormalizedJSONSchema>()): boolean {
  if (!isPlainObject(schema) || seen.has(schema) || !isObjectOnly(schema)) {
    return false
  }
  seen.add(schema)
  // a schema that also renders as something other than an object type (an enum, an array by its
  // `items`, a `tsType`...), or whose `anyOf`/`oneOf` has a branch that may match something other
  // than objects, is objects-only only if its `type` says so
  if (
    [...schema[Types]].some(type => !OBJECT_TYPES.has(type)) ||
    [schema.anyOf, schema.oneOf].some(branches => branches?.some(branch => !isObjectSchema(branch, new Set(seen))))
  ) {
    return schema.type === 'object'
  }
  return (
    schema.type === 'object' ||
    declaresInterface(schema) ||
    ((schema[Intersection] ?? schema).allOf ?? []).some(member => isObjectSchema(member, seen))
  )
}

/** The keys `schema` lists as `required` (draft 4+ style) but has no `properties` entry for */
function undeclaredRequired(schema: NormalizedJSONSchema): string[] {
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
      params.push({
        ...type,
        isIndexSignature: false,
        isPatternProperty: false,
        isRequired: true,
        isUnreachableDefinition: false,
        keyName: key,
      })
    }
  })
  return params
}

/**
 * A required member's type as `declaration` gives it, and whether it is `readOnly` there: in
 * TypeScript `{readonly a?: A} & {a: A}` is writable, so the pick has to repeat the modifier
 */
function declaredType(
  declaration: NormalizedJSONSchema,
  key: string,
  options: Options,
  processed: Processed,
  usedNames: UsedNames,
): KeyType {
  return {ast: parse(declaration, options, key, processed, usedNames), isReadOnly: isReadOnly(declaration)}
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
  usedNames: UsedNames,
): KeyType {
  const declaration = findDeclaration(schema, key, scope)
  return declaration === undefined
    ? valueType(schema, key, options, processed, usedNames)
    : declaredType(declaration, key, options, processed, usedNames)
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
  usedNames: UsedNames,
): KeyType {
  const matching = Object.entries(schema.patternProperties ?? {}).filter(([pattern]) => testPattern(pattern, key))
  if (matching.length) {
    const params = matching.map(([, patternSchema]) => {
      const ast = parse(patternSchema, options, key, processed, usedNames)
      // the index signature had it parsed already, and a comment naming the pattern appended
      // (see `parseSchema`) that the member does better without
      return hasStandaloneName(ast) ? ast : {...ast, comment: patternSchema.description}
    })
    return {
      ast: params.length === 1 ? params[0] : {params, type: 'INTERSECTION'},
      // as for the index signature: readonly only if nothing writable applies to the key
      isReadOnly: matching.every(([, patternSchema]) => isReadOnly(patternSchema)),
    }
  }
  if (isPlainObject(schema.additionalProperties)) {
    return {
      ast: parse(schema.additionalProperties, options, key, processed, usedNames),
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

/** True unless `schema`'s `type` says its instances may be something other than objects (`required` asks nothing of those) */
function isObjectOnly(schema: NormalizedJSONSchema): boolean {
  return schema.type === undefined || schema.type === 'object'
}

function hasProperty(schema: NormalizedJSONSchema, key: string): boolean {
  const {properties} = schema
  return typeof properties === 'object' && properties !== null && Object.prototype.hasOwnProperty.call(properties, key)
}

/** True for a schema `standaloneName` will name (by a title or id since hoisted onto its intersection, maybe) */
function isNamed(schema: NormalizedJSONSchema, options: Options): boolean {
  return Boolean(nameOf(schema[Intersection] ?? schema, schema[DefinitionKey], options))
}

/**
 * `member` (of an `anyOf`/`oneOf`) as it applies to a value of the given `type`: left out if it
 * admits no such value, a copy typed `type` (its own members narrowed the same way) if that is
 * narrower than its `type` -- unless it is a declaration of its own, shared, or already split
 * into an intersection -- else as it is.
 */
function narrowMember(member: LinkedJSONSchema, type: JSONSchema4TypeName, options: Options): LinkedJSONSchema[] {
  if (!admitsType(member, type)) {
    return []
  }
  const narrowed = narrowType(member, type)
  const normalized = member as NormalizedJSONSchema
  if (!narrowed || isNamed(normalized, options) || normalized[Shared] || normalized[Intersection]) {
    return [member]
  }
  const copy: LinkedJSONSchema = {...member, type: narrowed}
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

/**
 * Compute a schema name using a series of fallbacks
 */
function standaloneName(
  schema: NormalizedJSONSchema,
  keyNameFromDefinition: string | undefined,
  usedNames: UsedNames,
  options: Options,
): string | undefined {
  const name = nameOf(schema, keyNameFromDefinition, options)
  if (name) {
    return generateName(name, usedNames)
  }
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
  scope: Scope,
  options: Options,
  processed: Processed,
  usedNames: UsedNames,
  keyName?: string,
  keyNameFromDefinition?: string,
): TInterface {
  const name = standaloneName(schema, keyNameFromDefinition, usedNames, options)!
  // The object part of an intersection has no name of its own, but the intersection (parsed first) may have
  const intersectionName = schema[Intersection]
    ? processed.get(schema[Intersection])?.get('ALL_OF')?.standaloneName
    : undefined
  const params = parseSchema(schema, scope, options, processed, usedNames, name ?? intersectionName)
  // `extends` holds schemas once dereferenced, whatever the draft 4 typings say
  const superTypes = ((schema.extends as SchemaSchema[] | undefined) ?? []).map(
    _ => parse(_, options, undefined, processed, usedNames) as TNamedInterface,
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
    // Not for a base that only the option closed: nothing with a property could extend it.
    params:
      params.every(_ => _.isUnreachableDefinition) &&
      superTypes.length === 0 &&
      schema.additionalProperties === false &&
      !schema[ClosedByOption]
        ? [...params, CLOSED_EMPTY_OBJECT_PARAM]
        : params,
    standaloneName: name,
    superTypes,
    type: 'INTERFACE',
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
  usedNames: UsedNames,
  parentSchemaName: string | undefined,
): TInterfaceParam[] {
  const siblingPatterns = Object.keys(schema.patternProperties ?? {})
  const asts: TInterfaceParam[] = Object.entries(schema.properties ?? {}).map(([key, value]) => ({
    ast: parse(value, options, key, processed, usedNames),
    isIndexSignature: false,
    isPatternProperty: false,
    isReadOnly: isReadOnly(value),
    isRequired:
      isRequired(schema, key, value) ||
      (options.removeOptionalIfDefaultExists && !isBoolean(value) && 'default' in value),
    isUnreachableDefinition: false,
    siblingPatterns,
    keyName: key,
  }))

  // rendered through the index signature (below), not as params of their own
  const patternProperties: TInterfaceParam[] = Object.entries(schema.patternProperties ?? {}).map(([key, value]) => {
    const ast = parse(value, options, key, processed, usedNames)
    const parent = parentSchemaName === undefined ? ' ' : ` by \`${parentSchemaName}\`'s JSON-Schema definition\n`
    const comment = `This interface was referenced${parent}via the \`patternProperty\` "${key.replace(/\*\//g, '*\\/')}".`
    ast.comment = ast.comment ? `${ast.comment}\n\n${comment}` : comment
    return {
      ast,
      isIndexSignature: false,
      isPatternProperty: true,
      isReadOnly: isReadOnly(value),
      isRequired: isRequired(schema, key, value),
      isUnreachableDefinition: false,
      keyName: key,
    }
  })

  const unreachableDefinitions: TInterfaceParam[] = !options.unreachableDefinitions
    ? []
    : Object.entries(schema.$defs ?? {}).map(([key, value]) => ({
        ast: parseUnreachableDefinition(value, key, options, processed, usedNames),
        isIndexSignature: false,
        isPatternProperty: false,
        isRequired: isRequired(schema, key, value),
        isUnreachableDefinition: true,
        keyName: key,
      }))

  // TypeScript cannot constrain keys by regex, so patternProperties are folded into the one
  // string index signature, typed as the union of their value types:
  let declaredOnly: TInterfaceParam[] = [] // listed only so that their named types get declared
  let indexSignatureMembers: TInterfaceParam[]
  switch (schema.additionalProperties) {
    case true: // already admits every value; the patterns are listed only to get their named types declared
      declaredOnly = patternProperties
      indexSignatureMembers = []
      break
    case undefined: // validate against the patterns alone, as if it were `false`
    case false:
      indexSignatureMembers = patternProperties
      break
    default:
      indexSignatureMembers = patternProperties.concat({
        ast: parse(schema.additionalProperties, options, '[k: string]', processed, usedNames),
        isIndexSignature: false,
        isPatternProperty: true,
        isReadOnly: isReadOnly(schema.additionalProperties),
        isRequired: false,
        isUnreachableDefinition: false,
        keyName: '[k: string]',
      })
  }

  // A key that is `required` but has no `properties` entry is a member all the same (`required`
  // doesn't depend on `properties`, in any draft), typed by whatever does apply to a value at that
  // key: a declaration among the schemas that go with this one (see `findDeclaration`), else this
  // schema's `patternProperties`/`additionalProperties` (see `valueType`).
  asts.push(
    ...requireKeys(undeclaredRequired(schema), key => {
      const declaration = findDeclaration(schema, key, scope)
      if (declaration === undefined) {
        return valueType(schema, key, options, processed, usedNames)
      }
      // split off from an `allOf` (see `applySchemaTyping`): `parseRequired` adds the keys its
      // members declare, beside this interface
      return schema[Intersection] ? undefined : declaredType(declaration, key, options, processed, usedNames)
    }),
  )

  if (!indexSignatureMembers.length && schema.additionalProperties === false) {
    return asts.concat(unreachableDefinitions)
  }

  const members = indexSignatureMembers.map(_ => _.ast)
  let indexSignature: AST
  if (!members.length) {
    indexSignature = options.unknownAny ? T_UNKNOWN_ADDITIONAL_PROPERTIES : T_ANY_ADDITIONAL_PROPERTIES
  } else if (members.length === 1) {
    indexSignature = members[0]
  } else {
    indexSignature = {
      // Members with a standalone name carry their comment on their own declaration;
      // the others' comments (which name their pattern) go on the index signature.
      comment:
        members
          .filter(_ => !hasStandaloneName(_) && _.comment)
          .map(_ => _.comment)
          .join('\n\n') || undefined,
      keyName: '[k: string]',
      type: 'UNION',
      params: members,
    }
  }

  // pass "true" for isRequired because in TS, properties
  // defined via index signatures are already optional
  const indexSignatureParam: TInterfaceParam = {
    ast: indexSignature,
    isIndexSignature: true,
    isPatternProperty: false,
    // nothing writable may come in through a readonly index signature
    isReadOnly: indexSignatureMembers.length > 0 && indexSignatureMembers.every(_ => _.isReadOnly),
    isRequired: true,
    isUnreachableDefinition: false,
    keyName: '[k: string]',
  }

  // The members of a union are also listed as non-rendered params, so that their named types are
  // still declared when the optimizer collapses it (e.g. `X | unknown` to `unknown`). They go
  // after the index signature: the optimizer rewrites only the first param that holds a given AST.
  if (indexSignatureMembers.length > 1) {
    declaredOnly = indexSignatureMembers
  }
  // Declaration order as on master: types from patternProperties before unreachable definitions,
  // a signature that comes from additionalProperties alone after them.
  return patternProperties.length
    ? asts.concat(indexSignatureParam, declaredOnly, unreachableDefinitions)
    : asts.concat(unreachableDefinitions, indexSignatureParam)
}
