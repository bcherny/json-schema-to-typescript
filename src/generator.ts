import {isDeclaredInOrigin} from './externalTypes'
import {declareRepeatedItems, namesIn} from './items'
import {Doc, flatten, hardline, print, Style} from './layout'
import {memoize} from './memoize'
import {isPlainObject} from './objects'
import {DEFAULT_OPTIONS, Options} from './index'
import {
  AST,
  ASTWithStandaloneName,
  hasComment,
  hasStandaloneName,
  listsStrings,
  matchesAnything,
  membersOf,
  omitStandaloneName,
  T_ANY,
  T_ANY_ADDITIONAL_PROPERTIES,
  TEnum,
  TInterface,
  TInterfaceParam,
  TIntersection,
  TNamedInterface,
  TUnion,
  T_UNKNOWN,
  T_UNKNOWN_ADDITIONAL_PROPERTIES,
} from './types/AST'
import {isForApi} from './optionValidator'
import * as syntax from './syntax'
import {MemberText, TypeText} from './syntax'
import {isWithin, matchesKey, mayOverlap} from './keyPatterns'
import {hasTag, log, testPattern} from './utils'

/** Characters, about, that a union of tuples may repeat; above it, it is one tuple with optional items */
const MAX_TUPLE_REPETITION = 100_000

/**
 * Hooks for compiling a set of files into a set of modules (`imports` mode): the linker
 * decides which named types this file imports rather than declares, and hears about
 * every type it does declare.
 */
export interface ModuleLinker {
  /** True if `ast` is declared by another module; it is then neither declared nor descended into here */
  imports(ast: ASTWithStandaloneName): boolean
  declared?(ast: ASTWithStandaloneName): void
}

interface Scope {
  rootASTName: string
  linker?: ModuleLinker
}

/**
 * Generates the declarations for `ast` and all it refers to, in groups that have a blank line between them:
 * the type aliases, the interfaces, and the enums of `ast` and of each of the `unreachableDefinitions`.
 */
export function generate(
  ast: AST,
  options = DEFAULT_OPTIONS,
  unreachableDefinitions: AST[] = [],
  linker?: ModuleLinker,
  reservedNames: Iterable<string> = [],
): string[] {
  const taken = new Set([...reservedNames, ...namesIn(options.bannerComment || '')])
  const declarations = findDeclarations(
    ast,
    unreachableDefinitions,
    linker && {
      ...linker,
      imports(ast) {
        const isImported = linker.imports(ast)
        if (isImported) {
          taken.add(ast.standaloneName)
        }
        return isImported
      },
    },
  )
  const unique = declarations.hasTuples ? declareRepeatedItems(declarations, taken, options) : declarations
  forgetGeneratedTypes() // (they lack the new names)
  return generateDeclarations(unique, options)
}

export function generateDeclarations(
  {enums, interfaces, items = [], types}: Declarations,
  options: Options,
  areDefaultsShown = true,
): string[] {
  return withDefaults(areDefaultsShown, () => [
    types.map(_ => generateStandaloneType(_, options)),
    interfaces.map(_ => generateStandaloneInterface(_, options)),
    items.map(_ => generateStandaloneType(_, options)),
    ...enums.map(group => group.map(_ => generateStandaloneEnum(_, options))),
  ])
    .map(group => group.map(_ => print(_, styleOf(options))).join('\n'))
    .filter(_ => _ !== '')
}

/** (`compile` fills in the settings that the caller left out) */
function styleOf(options: Options): Style {
  return options.style as Style
}

export type Declarations = {
  enums: TEnum[][]
  interfaces: TNamedInterface[]
  /**
   * Names that only save space (see `declareRepeatedItems`). They come after the types that use them, because some
   * projects take the first declaration for the type of the whole schema.
   */
  items?: ASTWithStandaloneName[]
  /** Whether there is any list with a length, which is all that can repeat its items */
  hasTuples?: boolean
  types: ASTWithStandaloneName[]
}

/** One walk over the ASTs that finds every named type to declare, by kind, and tells the linker (if any) */
export function findDeclarations(ast: AST, unreachableDefinitions: AST[], linker?: ModuleLinker): Declarations {
  const scope: Scope = {rootASTName: ast.standaloneName!, linker}
  const declarations: Declarations = {enums: [], interfaces: [], types: []}
  const processed = new Set<AST>()
  for (const root of [ast, ...unreachableDefinitions]) {
    declarations.enums.push([])
    collectDeclarations(root, scope, processed, declarations)
  }
  return declarations
}

/**
 * Appends every named type reachable from `ast` (itself included) to `declarations`: enums and
 * interfaces as such, everything else as a type alias. An array's alias follows the declarations
 * found in its items; any other declaration precedes the ones found beneath it. A type declared
 * elsewhere (see `isDeclaredElsewhere`) is skipped, with all that is beneath it.
 */
function collectDeclarations(ast: AST, scope: Scope, processed: Set<AST>, declarations: Declarations): void {
  if (processed.has(ast) || isDeclaredElsewhere(ast, scope)) {
    return
  }
  processed.add(ast)
  declarations.hasTuples ||= ast.type === 'TUPLE'

  if (ast.type === 'ARRAY') {
    collectDeclarations(ast.params, scope, processed, declarations)
  }
  if (hasStandaloneName(ast)) {
    scope.linker?.declared?.(ast)
    if (ast.type === 'ENUM') {
      declarations.enums[declarations.enums.length - 1].push(ast)
    } else if (ast.type === 'INTERFACE') {
      declarations.interfaces.push(ast as TNamedInterface)
    } else {
      declarations.types.push(ast)
    }
  }
  if (ast.type !== 'ARRAY' && ast.type !== 'ENUM') {
    membersOf(ast).forEach(child => collectDeclarations(child, scope, processed, declarations))
  }
}

/**
 * A named type that this output refers to but does not declare: one that another module declares
 * (`imports` mode), or one from another file with `declareExternallyReferenced: false`, which the
 * user provides. The root type is always declared.
 */
function isDeclaredElsewhere(ast: AST, scope: Scope): boolean {
  if (!hasStandaloneName(ast) || ast.standaloneName === scope.rootASTName) {
    return false
  }
  // (if that file doesn't have it under the name it got here, it has to be declared: the name can come from a key
  // in this file, or be numbered)
  return isDeclaredInOrigin(ast) || scope.linker?.imports(ast) === true
}

/** Whether the comments of properties are to say what their `default` is */
let showsDefaults = false

function withDefaults<T>(value: boolean, generate: () => T): T {
  const previous = showsDefaults
  showsDefaults = value
  try {
    return generate()
  } finally {
    showsDefaults = previous
  }
}

let typeTexts = {plain: memoize(generateTypeText), withDefaults: memoize(generateTypeText)}

function typeText(ast: AST, options: Options): TypeText {
  return (showsDefaults ? typeTexts.withDefaults : typeTexts.plain)(ast, options)
}

/**
 * `ast`'s type as text on as few lines as possible: the same text means the same type (and comments). It lacks the
 * defaults, so that types which only differ in those are the same.
 */
export let generateType = memoize(generateRawType)

/** For when the types have changed since: `generateType` remembers its results */
export function forgetGeneratedTypes(): void {
  typeTexts = {plain: memoize(generateTypeText), withDefaults: memoize(generateTypeText)}
  generateType = memoize(generateRawType)
  contradictsBases = memoize(findContradiction)
}

function generateRawType(ast: AST, options: Options): string {
  return withDefaults(false, () => flatTextOf(typeText(ast, options)))
}

function flatTextOf({comment, doc}: TypeText): string {
  return comment === undefined ? flatten(doc) : flatten([comment, '\n', doc])
}

function generateTypeText(ast: AST, options: Options): TypeText {
  log('magenta', 'generator', ast)

  if (hasStandaloneName(ast)) {
    return syntax.reference(ast.standaloneName)
  }

  switch (ast.type) {
    case 'ANY':
    case 'BOOLEAN':
    case 'NEVER':
    case 'NUMBER':
    case 'NULL':
    case 'OBJECT':
    case 'STRING':
    case 'UNKNOWN':
      return syntax.keyword(ast.type.toLowerCase())
    case 'ARRAY':
      return syntax.arrayOf(typeText(ast.params, options), isReadonly(ast.isReadOnly, options))
    case 'INTERFACE':
      return intersectWithBases(ast, generateInterface(ast, options), options)
    case 'LITERAL':
      return syntax.literal(ast.params, styleOf(options))
    case 'TUPLE':
      return (() => {
        const minItems = ast.minItems
        const isReadonlyTuple = isReadonly(ast.isReadOnly, options)
        let spreadParam = ast.spreadParam
        const astParams = [...ast.params]
        if (typeof ast.maxItems === 'number') {
          // Bounded: spell out the items `additionalItems` allows (the spread param) up to the
          // cap instead of as a rest element. Without one (`additionalItems: false`) nothing may
          // follow the tuple's own items, whatever `maxItems` says.
          if (spreadParam) {
            while (astParams.length < ast.maxItems) astParams.push(spreadParam)
            spreadParam = undefined
          }
        } else if (minItems > astParams.length && spreadParam === undefined) {
          // `additionalItems: false` with a `minItems` beyond the tuple's own items, which no
          // array satisfies: emitted as an open tuple, as it always has been, rather than `never`
          spreadParam = options.unknownAny ? T_UNKNOWN : T_ANY
        }

        function toTuple(items: TypeText[]): TypeText {
          return syntax.tuple(items, styleOf(options), isReadonlyTuple)
        }

        function withSpreadParam(items: TypeText[]): TypeText[] {
          return spreadParam ? [...items, syntax.rest(typeText(spreadParam, options))] : items
        }

        const items = astParams.map(param => typeText(param, options))
        if (items.length > minItems) {
          /*
        if there are more items than the min, we return a union of tuples instead of
        using the optional element operator. This is done because it is more typesafe.

        // optional element operator
        type A = [string, string?, string?]
        const a: A = ['a', undefined, 'c'] // no error

        // union of tuples
        type B = [string] | [string, string] | [string, string, string]
        const b: B = ['a', undefined, 'c'] // TS error

        The union repeats each item once per tuple that has it, and tuples of tuples multiply: 30
        tuples of 30 numbers took 4 MB. So a union that would repeat too much uses the operator. (One
        for a `maxItems` doesn't: the option of that name says how long it may get.)
        */
          const repetitionOf = (texts: string[]) =>
            texts.reduce((sum, _, i) => sum + _.length * (items.length - 1 - Math.max(i, minItems - 1)), 0)
          const repetition = repetitionOf(astParams.map(_ => generateType(_, options)))
          // (which type it is doesn't depend on the defaults)
          if (showsDefaults && repetitionOf(items.map(flatTextOf)) > MAX_TUPLE_REPETITION) {
            return withDefaults(false, () => typeText(ast, options))
          }
          if (ast.maxItems === undefined && repetition > MAX_TUPLE_REPETITION) {
            return toTuple(withSpreadParam(items.map((item, i) => (i < minItems ? item : syntax.optional(item)))))
          }

          const tuples: TypeText[] = []
          for (let length = minItems; length <= items.length; length++) {
            const first = items.slice(0, length)
            // only the last tuple of the union has the spread parameter
            tuples.push(toTuple(length === items.length ? withSpreadParam(first) : first))
          }
          return syntax.union(tuples)
        }

        // no optional items, so a single tuple type
        return toTuple(withSpreadParam(items))
      })()
    case 'INTERSECTION':
    case 'UNION':
      return generateSetOperation(ast, options)
    case 'CUSTOM_TYPE':
      return syntax.verbatim(ast.params)
  }
}

/**
 * TypeScript's `readonly` modifier, for a property or an array type: on for everything under the
 * `readonly` option, or driven by the schema's own `readOnly` annotation under `readonlyKeyword`.
 */
function isReadonly(isReadOnly: boolean | undefined, options: Options): boolean {
  return options.readonly || (options.readonlyKeyword && isReadOnly === true)
}

/**
 * Generate a Union or Intersection
 */
function generateSetOperation(ast: TIntersection | TUnion, options: Options): TypeText {
  if (ast.params.length === 0) {
    // A union of nothing accepts nothing (`never`). An intersection of nothing (eg. every
    // `allOf` member turned out to contribute no information) constrains nothing -- render it
    // exactly like the `{[k: string]: unknown}` a single vacuous member would otherwise have
    // produced, so it still dedupes against an identical sibling rather than showing up as a
    // spurious, differently-spelled extra member.
    return ast.type === 'UNION' ? syntax.keyword('never') : generateInterface(vacuousInterface(options), options)
  }
  const isOfOpenUnion = isOpen(ast) && !isForApi(options)
  const members = ast.params.map(_ => generateMember(_, options, isOfOpenUnion))
  if (members.length === 1) {
    return members[0]
  }
  return ast.type === 'UNION' ? syntax.union(flattenVerbatim(ast.params, members)) : syntax.intersection(members)
}

/**
 * `ast` as a member of a union or intersection: the member it stands for, with its comment.
 *
 * In a union that `isOpen`, `string` is `(string & {})`. That is the same type, but TypeScript reduces `"a" | string` to
 * `string`, and then editors don't suggest `"a"`.
 */
function generateMember(ast: AST, options: Options, isOfOpenUnion = false): TypeText {
  const member = setOperationMember(ast)
  const text = typeText(member, options)
  const type =
    isOfOpenUnion && member.type === 'STRING' ? syntax.intersection([text, syntax.object([], styleOf(options))]) : text
  return {...type, comment: type.comment ?? memberComment(member)}
}

/**
 * Whether `ast` is a union of some strings and any `string`. That is printed with `(string & {})`, but for an API:
 * openapi-fetch goes through all that a response holds, and would take `string & {}` for an object
 */
function isOpen(ast: AST): boolean {
  return ast.type === 'UNION' && ast.params.some(_ => setOperationMember(_).type === 'STRING') && listsStrings(ast)
}

/** `types` (of `asts`), with the members of each `tsType` that is a union (`Date | null`) in its place */
function flattenVerbatim(asts: AST[], types: TypeText[]): TypeText[] {
  return types.flatMap((type, i) =>
    asts[i].type === 'CUSTOM_TYPE' && !hasStandaloneName(asts[i]) && type.members ? type.members : [type],
  )
}

/**
 * What a set operation renders for `ast` as one of its members: an anonymous one-member set
 * operation (a lone `oneOf` branch, say) renders as its member, so it is that member — whose
 * comment then goes where the enclosing operation puts member comments, not inside its text. A
 * one-value `enum` or a `const` is a union of one literal, and a unit of its own (see memberComment).
 */
function setOperationMember(ast: AST): AST {
  while (
    (ast.type === 'UNION' || ast.type === 'INTERSECTION') &&
    ast.params.length === 1 &&
    !hasStandaloneName(ast) &&
    !isLiteralUnion(ast)
  ) {
    ast = ast.params[0]
  }
  return ast
}

/**
 * The comment of an anonymous member that renders as one self-contained unit -- an object literal,
 * or a literal or union of literals (a `const` or inline `enum` branch) -- eg. a `oneOf`/`anyOf`
 * branch with its own `description` but no name of its own, which would otherwise be silently
 * dropped: a named member's comment is printed on its own declaration (see
 * generateStandaloneInterface, generateStandaloneType), arrays and tuples carry `@minItems`-style
 * block tags in their descriptions, and primitive types (string, number, ...) are not handled yet.
 * It goes on lines of its own before the member (see generateUnion and generateIntersection), which
 * keeps the formatter from attaching it to the end of the previous member (`} /** ... * / | {`).
 */
function memberComment(ast: AST): Doc | undefined {
  const isUnit = ast.type === 'INTERFACE' || isLiteralUnion(ast)
  return (isUnit || (ast.type === 'INTERSECTION' && ast.deprecated)) && hasComment(ast) && !hasStandaloneName(ast)
    ? generateComment(ast.comment, ast.deprecated)
    : undefined
}

/**
 * A literal, or a union of nothing but literals: what a `const` or an inline `enum` parses to.
 */
function isLiteralUnion(ast: AST): boolean {
  return ast.type === 'LITERAL' || (ast.type === 'UNION' && ast.params.every(_ => _.type === 'LITERAL'))
}

function vacuousInterface(options: Options): TInterface {
  return {
    params: [
      {
        ast: options.unknownAny ? T_UNKNOWN_ADDITIONAL_PROPERTIES : T_ANY_ADDITIONAL_PROPERTIES,
        isIndexSignature: true,
        isPatternProperty: false,
        isRequired: true,
        isUnreachableDefinition: false,
        keyName: '[k: string]',
      },
    ],
    superTypes: [],
    type: 'INTERFACE',
  }
}

// `any`/`unknown` accept every other type, making index-signature widening
// unnecessary. Checked on the AST (which covers named aliases, since the name is
// metadata on the same node); `tsType` overrides are compared textually since they
// are opaque.
function isAny(ast: AST): boolean {
  return ast.type === 'ANY' || (ast.type === 'CUSTOM_TYPE' && ast.params.trim() === 'any')
}
function isUnknown(ast: AST): boolean {
  return ast.type === 'UNKNOWN' || (ast.type === 'CUSTOM_TYPE' && ast.params.trim() === 'unknown')
}

/**
 * `T | undefined`, for an optional property under `undefinedOptionalProperties`. An
 * anonymous union takes `undefined` as one more member rather than nesting
 * (`string | number | undefined`, not `(string | number) | undefined`); `any`,
 * `unknown` and a `tsType` union that lists `undefined` itself already include it.
 */
function orUndefined(ast: AST, type: TypeText): TypeText {
  if (isAny(ast) || isUnknown(ast)) {
    return type
  }
  if (ast.type === 'CUSTOM_TYPE' && syntax.unionOfNames(ast.params).includes('undefined')) {
    return type
  }
  return withUndefined(ast, type)
}

/** `T | undefined`, or `A | B | undefined` for a union without a name */
function withUndefined(ast: AST, type: TypeText): TypeText {
  const members = ast.type === 'TUPLE' || type.comment !== undefined ? undefined : type.members
  return syntax.union([...(members ?? [type]), syntax.keyword('undefined')])
}

/**
 * Named properties (own and inherited) and other index signatures that TypeScript checks
 * against an interface's index signature: those whose keys are all keys of it.
 */
function getIndexSignatureSiblings(
  params: TInterfaceParam[],
  indexSignature: TInterfaceParam,
  superTypes: TNamedInterface[],
): TInterfaceParam[] {
  const siblings = params.filter(_ => _ !== indexSignature)
  const visited = new Set<TNamedInterface>()
  function collectInherited(superTypes: TNamedInterface[]): void {
    for (const superType of superTypes) {
      if (visited.has(superType)) {
        continue
      }
      visited.add(superType)
      // the parser casts `extends` schemas to TNamedInterface unchecked, so a
      // non-object supertype has no params to collect
      if (superType.type !== 'INTERFACE') {
        continue
      }
      siblings.push(
        ...superType.params.filter(_ => !_.isPatternProperty && !_.isUnreachableDefinition && !_.isIndexSignature),
      )
      collectInherited(superType.superTypes)
    }
  }
  collectInherited(superTypes)
  const {keyTypes} = indexSignature
  return siblings.filter(sibling =>
    sibling.isIndexSignature
      ? sibling.keyTypes?.some(key => !keyTypes || keyTypes.some(_ => isWithin(key, _)))
      : !keyTypes || keyTypes.some(_ => matchesKey(_, sibling.keyName)),
  )
}

// Types that render without recursing into other ASTs.
const LEAF_TYPES = new Set<AST['type']>([
  'BOOLEAN',
  'CUSTOM_TYPE',
  'LITERAL',
  'NEVER',
  'NULL',
  'NUMBER',
  'OBJECT',
  'STRING',
])

/**
 * TypeScript requires every named property's type to be assignable to the interface's
 * index signature type (TS2411), including properties inherited via `extends`. Widen
 * the index signature's type into a union that also covers the named properties'
 * types — `T | undefined` for optional properties, since that is the type TypeScript
 * checks them against.
 *
 * Operates on ASTs rather than generated strings so members are deduplicated and
 * rendered by the normal generator machinery. Returns undefined when no widening is
 * needed and the index signature should render its own type as usual.
 *
 * Known limitation: when a supertype declares its own index signature, widening the
 * subtype's can make the two incompatible (TS2430) — that case needs narrowing, not
 * widening, and is out of scope here.
 */
function generateIndexSignatureType(
  indexSignature: TInterfaceParam,
  params: TInterfaceParam[],
  superTypes: TNamedInterface[],
  options: Options,
): TypeText | undefined {
  if (isAny(indexSignature.ast) || isUnknown(indexSignature.ast)) {
    return undefined
  }

  const memberASTs: AST[] = []
  function addMember(ast: AST): void {
    // flatten anonymous unions so their members participate in deduplication
    if (ast.type === 'UNION' && !hasStandaloneName(ast)) {
      // (a value with a description of its own keeps it)
      const isUnit = (_: AST) =>
        ast === indexSignature.ast && !ast.isOfPatterns && !_.ownComment && hasComment(_) && isLiteralUnion(_)
      ast.params.forEach(_ => (isUnit(_) ? memberASTs.push(_) : addMember(_)))
      return
    }
    // also flatten anonymous tsType unions, when provably safe to split
    const members = ast.type === 'CUSTOM_TYPE' && !hasStandaloneName(ast) ? syntax.unionOfNames(ast.params) : []
    if (members.length) {
      members.forEach(params => memberASTs.push({type: 'CUSTOM_TYPE', params}))
      return
    }
    memberASTs.push(ast)
  }

  addMember(indexSignature.ast)
  let needsUndefined = options.strictIndexSignatures
  let acceptsAnything = false
  for (const sibling of getIndexSignatureSiblings(params, indexSignature, superTypes)) {
    if (isAny(sibling.ast) && sibling.isIndexSignature) {
      acceptsAnything ||= indexSignature.keyTypes === undefined // (which is for the keys that no pattern matches)
      continue
    }
    if (isAny(sibling.ast)) {
      // `any` (even when optional) is assignable to every index signature type but `never`, so TypeScript
      // allows `{a?: any; [k: string]: boolean}`. But it checks the value of `a` against the signature too,
      // which the schema doesn't
      acceptsAnything ||=
        params.includes(sibling) &&
        (indexSignature.ast.type === 'NEVER' ||
          (sibling.siblingPatterns !== undefined &&
            !sibling.siblingPatterns.some(pattern => testPattern(pattern, sibling.keyName, options))))
      continue
    }
    if (!sibling.isRequired) {
      needsUndefined = true
    }
    if (sibling.ast.type === 'NEVER') {
      continue
    }
    addMember(sibling.ast)
  }

  // `unknown` absorbs every other member; so does an `any` among the index
  // signature's own members that the optimizer did not already collapse (a
  // `tsType: 'any'` patternProperty, say)
  const top = memberASTs.some(isAny)
    ? 'any'
    : memberASTs.some(isUnknown)
      ? 'unknown'
      : acceptsAnything
        ? 'any'
        : undefined
  if (top) {
    const type = syntax.keyword(top)
    return options.strictIndexSignatures ? syntax.union([type, syntax.keyword('undefined')]) : type
  }

  // degenerate index signature type (e.g. an empty anyOf): render it as-is
  if (memberASTs.length === 0) {
    return undefined
  }

  // nothing to widen: keep the memoized as-is rendering
  if (memberASTs.length === 1 && !needsUndefined) {
    return undefined
  }

  const isOfOpenUnion = isOpen(indexSignature.ast) && !isForApi(options)
  const seen = new Set<string>()
  const members: TypeText[] = []
  const differing = findDifferingDefaults(memberASTs, options)
  for (const memberAST of memberASTs) {
    const type = generateType(memberAST, options)
    // a named alias of a leaf type (e.g. `type Foo = string`) also covers its
    // underlying type, so dedupe against both renderings. Restricted to leaf types
    // because structurally rendering a compound type's body can re-enter an
    // in-flight render for self-referential schemas (memoization only caches
    // completed renders, so it cannot break such cycles). (generateRawType, not
    // generateType: the name-stripped copy is a fresh object, so memoization
    // can't help anyway.)
    const underlying =
      hasStandaloneName(memberAST) && LEAF_TYPES.has(memberAST.type)
        ? generateRawType(omitStandaloneName(memberAST), options)
        : type
    if (seen.has(type) || seen.has(underlying)) {
      continue
    }
    seen.add(type)
    seen.add(underlying)
    // a described object's comment has never been printed here; one a member renders below (an
    // anonymous set operation of one, an array of one) goes where the union puts member comments
    members.push(
      withDefaults(showsDefaults && !differing.has(type), () =>
        memberAST.type === 'INTERFACE'
          ? typeText(memberAST, options)
          : generateMember(memberAST, options, isOfOpenUnion),
      ),
    )
  }

  if (needsUndefined && !seen.has('undefined')) {
    members.push(syntax.keyword('undefined'))
  }
  return members.length === 1 ? members[0] : syntax.union(members)
}

/** The types that several of `asts` have which differ in their defaults: one stands for them all, so it can't say any */
function findDifferingDefaults(asts: AST[], options: Options): ReadonlySet<string> {
  const texts = new Map<string, string>()
  const differing = new Set<string>()
  if (showsDefaults) {
    for (const ast of asts) {
      const type = generateType(ast, options)
      const text = flatten(typeText(ast, options).doc)
      if ((texts.get(type) ?? text) !== text) {
        differing.add(type)
      }
      texts.set(type, text)
    }
  }
  return differing
}

/** (The others are in the AST for their types alone, which are declared by themselves) */
function isPrinted(param: TInterfaceParam): boolean {
  return !param.isPatternProperty && !param.isUnreachableDefinition
}

function generateInterface(ast: TInterface, options: Options, isDeclaration = false): TypeText {
  const params = ast.params.filter(isPrinted)
  const names = syntax.propertyNames(
    params.filter(_ => !_.isIndexSignature).map(_ => _.keyName),
    styleOf(options),
    ast.hasNumericKeys,
  )

  function propertyType(param: TInterfaceParam): TypeText {
    const type = typeText(param.ast, options)
    if (param.isIndexSignature) {
      const widened = generateIndexSignatureType(param, params, ast.superTypes, options)
      // the widened type handles strictIndexSignatures itself
      return widened ?? (options.strictIndexSignatures ? withUndefined(param.ast, type) : type)
    }
    return options.undefinedOptionalProperties && !param.isRequired ? orUndefined(param.ast, type) : type
  }

  const members = params.map((param): MemberText => {
    const defaultText = showsDefaults ? param.defaultText : undefined
    const {isRequired, isIndexSignature} = param
    const name = isIndexSignature ? syntax.indexSignature(param.keyTypes) : names.shift()!
    // (a named type has its comment where it is declared, and maybe more to say about this property)
    const commented =
      param.ast.standaloneName && !param.ast.isRepeatedItem
        ? {...param.ast, comment: param.comment, deprecated: param.deprecated}
        : withItemsComment(param.ast)
    return {
      comment:
        hasComment(commented) || defaultText !== undefined
          ? generateComment(commented.comment, commented.deprecated, defaultText)
          : undefined,
      head: [isReadonly(param.isReadOnly, options) ? 'readonly ' : '', name, isRequired ? '' : '?'],
      type: propertyType(param),
    }
  })
  // (Prettier never puts the body of an `interface` on one line)
  return syntax.object(members, styleOf(options), isDeclaration ? false : undefined)
}

/**
 * An inline (non-standalone) item schema is rendered mid-expression (`T[]`,
 * `[T, ...T[]]`), where no statement line can carry a JSDoc block of its own, so
 * its description is surfaced in the comment of the declaration the array type is
 * attached to - a standalone type alias or an interface property - under an
 * "Items:" label. This is the one place that decides where item descriptions go
 * (#660).
 */
function withItemsComment<A extends AST>(ast: A): A {
  const itemsComment = getItemsComment(ast)
  if (itemsComment === undefined) {
    return ast
  }
  return {...ast, comment: ast.comment ? addItemsComment(ast.comment, itemsComment) : itemsComment}
}

/** The tags that the normalizer ends the comment of an array with */
const LIMITS = /(^|\n\n)(@minItems \S+\n)?@(min|max)Items \S+$/

/** Before those tags: editors read what follows a tag as the text of that tag */
function addItemsComment(comment: string, itemsComment: string): string {
  const [limits] = LIMITS.exec(comment) ?? ['']
  const description = comment.slice(0, comment.length - limits.length)
  return [description, itemsComment, limits.trim()].filter(Boolean).join('\n\n')
}

function getItemsComment(ast: AST): string | undefined {
  let members: AST[]
  switch (ast.type) {
    case 'ARRAY':
      members = [ast.params]
      break
    case 'TUPLE':
      members = ast.spreadParam ? [...ast.params, ast.spreadParam] : ast.params
      break
    case 'INTERSECTION': {
      // (an array with an `allOf`, say)
      const [comment, ...others] = ast.params.filter(_ => !hasStandaloneName(_)).flatMap(_ => getItemsComment(_) ?? [])
      return others.length ? undefined : comment
    }
    default:
      return undefined
  }
  // Named item types are declared separately with their own comment. Nested array
  // types are skipped too: the normalizer appends `@minItems`/`@maxItems` block
  // tags to their descriptions, which would read as tags of this declaration.
  const comments = new Set(
    members.map(_ => (hasStandaloneName(_) || _.type === 'ARRAY' || _.type === 'TUPLE' ? undefined : _.comment)),
  )
  // Every member has to carry the same description (for a tuple: one `items` schema
  // that minItems/maxItems expanded). Distinct positional descriptions have no
  // agreed rendering and are left out, as before.
  const [comment] = comments
  // A tagged item description (e.g. `@deprecated`) would tag the array.
  if (comments.size !== 1 || !comment || hasTag(comment)) {
    return undefined
  }
  return 'Items: ' + comment
}

function generateComment(comment?: string | null, deprecated?: boolean | string, defaultText?: string): Doc {
  const description = quoteNames(comment ?? '', isTagOfAuthor)
  const lines = comment == null ? [] : commentLines(description)
  // A description that starts with the tag itself (`@deprecated Use b instead`) needs no second one
  if (deprecated && !/^@deprecated(\s|:|$)/.test(description)) {
    // Editors read what follows a tag as the text of that tag, so this one goes after the description. But a tag,
    // link or code sample in the description could swallow it there: then it goes first, where nothing can.
    // (The parser's own `@minItems 1` can't, and neither can `code` with no tag in it)
    const rest = lines.join('\n').replace(/^@(min|max)Items \d+$|`[^`@\n]*`/gm, '')
    const tag = typeof deprecated === 'string' ? commentLines(deprecation(deprecated)) : ['@deprecated']
    lines.splice(/[@`]/.test(rest) ? 0 : lines.length, 0, ...tag)
  }
  // (not if the description says so itself)
  if (defaultText !== undefined && !/(^|\s)@default(Value)?\b/.test(description)) {
    const isAfterTag = lines.length === 0 || /^\s*@\w/.test(lines[lines.length - 1])
    lines.push(...(isAfterTag ? [] : ['']), `@default ${defaultText}`)
  }
  return syntax.blockComment(lines)
}

/** The `@deprecated` tag with its text */
function deprecation(text: string): string {
  return `@deprecated ${quoteNames(text)}`
}

/**
 * Puts each name that starts with `@` in backticks, if it has none. TypeScript would end the text there (`Use @nx/js.`),
 * as if that was the next tag.
 */
function quoteNames(text: string, isTag: (name: string, before: string) => boolean = () => false): string {
  return text.replace(
    /`[^`]*`|(^|\s)(@\w(?:[\w./-]*\w)?)/g,
    (match, space: string | undefined, name: string | undefined, offset: number) =>
      name && !isTag(name, text.slice(0, offset) + space) ? `${space}\`${name}\`` : match,
  )
}

/** Whether a description has `name` as a tag: at the start of a line, or `@deprecated` and `@default` after a sentence */
function isTagOfAuthor(name: string, before: string): boolean {
  return (
    !name.includes('/') &&
    (/(^|[\r\n])\s*$/.test(before) || (/^@(deprecated|default(Value)?)$/.test(name) && /[.!?]\s+$/.test(before)))
  )
}

/**
 * The lines of a comment that hold `text`. A line break is a line break however the schema's
 * author's editor wrote it; and nothing in the text ends the comment (the parts a description is
 * put together from are not all escaped by the time they get here)
 */
function commentLines(text: string): string[] {
  return text.replace(/\*\//g, '* /').split(/\r\n|\r|\n/)
}

/** `declaration`, below the comment of `ast`, if it has one */
function withComment(ast: AST, declaration: Doc): Doc {
  return hasComment(ast) ? [generateComment(ast.comment, ast.deprecated), hardline, declaration] : declaration
}

function generateStandaloneEnum(ast: TEnum, options: Options): Doc {
  const style = styleOf(options)
  const names = syntax.propertyNames(
    ast.params.map(_ => _.keyName),
    style,
  )
  const members = ast.params.map(({ast}, i) => ({
    name: names[i],
    // The initializer is a value, not a type, so an object is printed as JSON (it is not valid
    // TypeScript either way, but it must not come out in the notation of types)
    value:
      ast.type === 'LITERAL' && isPlainObject(ast.params) ? JSON.stringify(ast.params) : typeText(ast, options).doc,
  }))
  return withComment(ast, syntax.enumDeclaration(ast.standaloneName, options.enableConstEnums, members, style))
}

/** (A base that is made of `ast` itself has nothing to add, and `type A = string | (A & {…})` does not compile) */
function intersectWithBases(ast: TInterface, body: TypeText, options: Options): TypeText {
  const bases = ast.superTypes.filter(
    _ =>
      !matchesAnything(_) &&
      !isMadeOf(_, ast, options) &&
      // (`never` for all other properties is to close the base, not what extends it)
      (hasStandaloneName(ast) || !(_.type === 'INTERFACE' && isClosedEmptyObject(_))),
  )
  if (!bases.length) {
    return body
  }
  // (`A & {}` is `A` if that is an object. If `A` may be `null`, the `{}` rules that out)
  const isBodyNeeded = ast.params.some(isPrinted) || !bases.some(_ => _.type === 'INTERFACE')
  const members = [...bases.map(_ => typeText(_, options)), ...(isBodyNeeded ? [body] : [])]
  return members.length === 1 ? members[0] : syntax.intersection(members)
}

/** Whether TypeScript has to know what `part` is to tell what `ast` is: it doesn't for the members of an interface */
function isMadeOf(ast: AST, part: AST, options: Options, seen = new Set<AST>()): boolean {
  if (ast === part) {
    return true
  }
  if (seen.has(ast)) {
    return false
  }
  seen.add(ast)
  switch (ast.type) {
    case 'INTERFACE':
      return !isDeclaredAsInterface(ast, options) && ast.superTypes.some(_ => isMadeOf(_, part, options, seen))
    case 'INTERSECTION':
    case 'UNION':
      return ast.params.some(_ => isMadeOf(_, part, options, seen))
    default:
      return false
  }
}

/**
 * `extends` means an instance also validates against each base schema: an intersection. It is
 * printed as an `interface … extends` clause when every base is something an interface may
 * extend, and as the intersection itself otherwise (or when type aliases were asked for)
 */
function isDeclaredAsInterface(ast: TInterface, options: Options): boolean {
  return (
    hasStandaloneName(ast) &&
    options.declarationStyle !== 'type' &&
    ast.superTypes.every(_ => isExtendable(_, options)) &&
    !contradictsBases(ast, options)
  )
}

/**
 * Whether TypeScript may not let it extend its bases, while an intersection just has a value be both:
 *
 * - because of an index signature for some keys, like ``[k: `x-${string}`]: number``: everything else in the interface
 *   that is for such keys then has to be a `number` too (TS2411, TS2413)
 * - because of a property that a base has as well, and requires or gives another type (TS2430)
 * - because of a property that two bases have, with types that accept the same but aren't identical (TS2320): `string` and
 *   `"a" | (string & {})`
 * - because they disagree on which values a property has, or on whether it is required (TS2320, TS2430)
 */
function findContradiction(ast: TInterface, options: Options): boolean {
  const membersOf = (_: TInterface) => _.params.filter(isPrinted)
  const membersOfBase = (base: TNamedInterface, all = new Set<TInterface>()): TInterfaceParam[] => {
    if (all.has(base) || base.type !== 'INTERFACE') {
      return []
    }
    all.add(base)
    return [...membersOf(base), ...base.superTypes.flatMap(_ => membersOfBase(_, all))]
  }
  const sources = [membersOf(ast), ...ast.superTypes.map(_ => membersOfBase(_))]
  const isForSomeKeys = (_: TInterfaceParam) => _.isIndexSignature && _.keyTypes !== undefined
  const [own, ...ofBases] = sources
  const inherited = ofBases.flat().filter(_ => !_.isIndexSignature)
  if (own.some(param => !param.isIndexSignature && inherited.some(_ => changesInherited(param, _)))) {
    return true
  }
  if (disagreeOnEnum(ast) || disagreeOnValues(ast, options)) {
    return true
  }
  return sources.some((members, i) =>
    members
      .filter(isForSomeKeys)
      .some(signature =>
        sources.some((others, j) => i !== j && others.some(_ => _ !== signature && contradicts(signature, _))),
      ),
  )
}

let contradictsBases = memoize(findContradiction)

/**
 * Whether two bases of `ast` each have their own type for a property that `ast` doesn't have itself, and one of these is
 * printed with `(string & {})`: TypeScript finds that different from `string`, though they accept the same.
 */
function disagreeOnEnum(ast: TInterface): boolean {
  if (ast.superTypes.length < 2) {
    return false
  }
  const own = ownPropertiesOf(ast)
  const found = new Map<string, AST>()
  return ast.superTypes.some(base =>
    [...propertiesOf(base)].some(([key, {ast: type}]) => {
      const other = found.get(key) ?? type
      found.set(key, other)
      return !own.has(key) && !isSameNode(type, other) && (hasOpenUnion(other) || hasOpenUnion(type))
    }),
  )
}

/**
 * Whether `ast` and its bases, or two of these, surely disagree on a property, in a way that an intersection settles: one
 * requires it, or allows only some of the values. This leaves alone what is hard to tell, or of no more use as an
 * intersection than as an `interface` with an error: one with a `tsType`, for example, or with no value left.
 */
function disagreeOnValues(ast: TInterface, options: Options): boolean {
  if (hasTypedRest(ast) || extendsItself(ast)) {
    return false
  }
  const own = ownPropertiesOf(ast)
  const found = new Map(own)
  const left = new Map<string, Set<string>>()
  let isDisagreement = false
  for (const base of ast.superTypes) {
    for (const [key, param] of propertiesOf(base)) {
      const other = found.get(key) ?? param
      found.set(key, other)
      if (param === other) {
        continue
      }
      if (
        isReadonly(param.isReadOnly, options) !== isReadonly(other.isReadOnly, options) ||
        // (`any & string` is `any`)
        isAny(param.ast) !== isAny(other.ast)
      ) {
        return false
      }
      const isSame = isSameValue(param.ast, other.ast)
      const [values, others] = [valuesOf(param.ast), valuesOf(other.ast)]
      if (values && others) {
        const common = inBoth(values, left.get(key) ?? others)
        if (!common.size) {
          return false
        }
        left.set(key, common)
      } else if (!isSame) {
        return false
      }
      isDisagreement ||= own.has(key)
        ? !isSame && !haveAll(values!, others!)
        : !isSame || param.isRequired !== other.isRequired
    }
  }
  return isDisagreement
}

function extendsItself(ast: TInterface): boolean {
  const bases = new Set<TInterface>(ast.superTypes)
  for (const base of bases) {
    if (base.type === 'INTERFACE') {
      base.superTypes.forEach(_ => bases.add(_))
    }
  }
  return bases.has(ast)
}

/** Whether `ast` or one of its bases has a type for all other properties */
function hasTypedRest(ast: TInterface, seen = new Set<AST>()): boolean {
  if (ast.type !== 'INTERFACE' || seen.has(ast)) {
    return false
  }
  seen.add(ast)
  return (
    ast.params.some(_ => isPrinted(_) && _.isIndexSignature && !isAny(_.ast) && !isUnknown(_.ast)) ||
    ast.superTypes.some(_ => hasTypedRest(_, seen))
  )
}

/** All values of `ast`, such as `string` and `null`, or `"a"` and `"b"`. Undefined if there is more to it than that */
function valuesOf(ast: AST): Set<string> | undefined {
  const values = new Set<string>()
  const members = new Set([ast])
  for (const member of members) {
    if (isAny(member) || isUnknown(member)) {
      values.add('unknown')
      continue
    }
    switch (member.type) {
      case 'BOOLEAN':
        values.add('true').add('false')
        break
      case 'LITERAL':
        if (typeof member.params === 'object' && member.params !== null) {
          return undefined
        }
        values.add(JSON.stringify(member.params))
        break
      case 'NULL':
      case 'NUMBER':
      case 'STRING':
        values.add(member.type.toLowerCase())
        break
      case 'UNION':
        member.params.forEach(_ => members.add(_))
        break
      default:
        return undefined
    }
  }
  return values
}

function has(values: Set<string>, value: string): boolean {
  return (
    values.has('unknown') ||
    values.has(value) ||
    (value.startsWith('"') && values.has('string')) ||
    (/^-?\d/.test(value) && values.has('number'))
  )
}

function haveAll(values: Set<string>, others: Set<string>): boolean {
  return [...others].every(_ => has(values, _))
}

function inBoth(values: Set<string>, others: Set<string>): Set<string> {
  return new Set([...[...values].filter(_ => has(others, _)), ...[...others].filter(_ => has(values, _))])
}

/** Whether both surely have the same values */
function isSameValue(a: AST, b: AST, seen = new Set<AST>()): boolean {
  const [values, others] = [valuesOf(a), valuesOf(b)]
  return (
    isSameNode(a, b) ||
    (values !== undefined && others !== undefined && haveAll(values, others) && haveAll(others, values)) ||
    (a.type === 'ARRAY' &&
      b.type === 'ARRAY' &&
      a.isReadOnly === b.isReadOnly &&
      !seen.has(a) &&
      isSameValue(a.params, b.params, seen.add(a)))
  )
}

/** (A `$ref` with a description of its own is another node, but the same type) */
function isSameNode(first: AST, second: AST): boolean {
  const [a, b] = [setOperationMember(first), setOperationMember(second)]
  return a === b || (hasStandaloneName(a) && a.standaloneName === b.standaloneName)
}

function ownPropertiesOf(ast: TInterface): Map<string, TInterfaceParam> {
  return new Map(ast.params.filter(isProperty).map(_ => [_.keyName, _] as const))
}

/** The properties of `ast`. Its own replace those of its bases */
function propertiesOf(
  ast: TInterface,
  found = new Map<string, TInterfaceParam>(),
  seen = new Set<AST>(),
): Map<string, TInterfaceParam> {
  if (ast.type === 'INTERFACE' && !seen.has(ast)) {
    seen.add(ast)
    ownPropertiesOf(ast).forEach((_, key) => found.has(key) || found.set(key, _))
    ast.superTypes
      .slice()
      .reverse()
      .forEach(_ => propertiesOf(_, found, seen))
  }
  return found
}

function isProperty(param: TInterfaceParam): boolean {
  return isPrinted(param) && !param.isIndexSignature
}

/** Whether a union that `isOpen` is a part of `ast` */
function hasOpenUnion(ast: AST): boolean {
  const parts = new Set([ast])
  for (const part of parts) {
    if (isOpen(part)) {
      return true
    }
    membersOf(part).forEach(_ => parts.add(_))
  }
  return false
}

/**
 * (A property in `properties` that has another type is left alone: it narrows the inherited one as a rule, which an
 * interface may do.)
 */
function changesInherited(param: TInterfaceParam, inherited: TInterfaceParam): boolean {
  if (param.keyName !== inherited.keyName) {
    return false
  }
  if (inherited.isRequired && !param.isRequired) {
    return true
  }
  const isSameType = param.ast === inherited.ast || (param.ast.type === inherited.ast.type && !('params' in param.ast))
  return !!param.isListed && !isSameType && !isAny(param.ast) && !isAny(inherited.ast) && !isUnknown(inherited.ast)
}

/** (`signature` is for some keys only) */
function contradicts(signature: TInterfaceParam, other: TInterfaceParam): boolean {
  const acceptsAnything = isAny(signature.ast) || isUnknown(signature.ast)
  if (!other.isIndexSignature) {
    return !acceptsAnything && signature.keyTypes!.some(_ => matchesKey(_, other.keyName))
  }
  if (!other.keyTypes) {
    return !isAny(other.ast) && !isUnknown(other.ast)
  }
  return !acceptsAnything && signature.keyTypes!.some(a => other.keyTypes!.some(b => mayOverlap(a, b)))
}

function generateStandaloneInterface(ast: TNamedInterface, options: Options): Doc {
  const name = ast.standaloneName
  const isInterface = isDeclaredAsInterface(ast, options)
  const body = generateInterface(ast, options, isInterface)
  const bases = ast.superTypes.map(superType => superType.standaloneName)
  return withComment(
    ast,
    isInterface
      ? syntax.interfaceDeclaration(name, bases, body)
      : syntax.typeAlias(name, intersectWithBases(ast, body, options), styleOf(options)),
  )
}

/**
 * A base an `interface` declaration may name in its `extends` clause: a named object type
 * (not `unknown`, a primitive, or a union: TS2312), not the closed empty object, whose
 * `never` index signature would reject every property the extending interface declares
 * (TS2411), and itself printed as an interface, i.e. its own bases pass the same test (`seen`
 * guards `extends` cycles). The parser casts `extends` schemas to TNamedInterface unchecked,
 * hence the checks.
 */
function isExtendable(superType: AST, options: Options, seen = new Set<AST>()): boolean {
  if (seen.has(superType)) {
    return true
  }
  seen.add(superType)
  return (
    superType.type === 'INTERFACE' &&
    hasStandaloneName(superType) &&
    !superType.isRepeatedItem &&
    !isClosedEmptyObject(superType) &&
    superType.superTypes.every(_ => isExtendable(_, options, seen)) &&
    !contradictsBases(superType, options)
  )
}

/** Its only rendered member is the `never` index signature (declared-only params may sit beside it) */
function isClosedEmptyObject(ast: TInterface): boolean {
  const rendered = ast.params.filter(isPrinted)
  return rendered.length === 1 && rendered[0].isIndexSignature && rendered[0].ast.type === 'NEVER'
}

function generateStandaloneType(ast: ASTWithStandaloneName, options: Options): Doc {
  const type = typeText(omitStandaloneName(ast), options)
  return withComment(withItemsComment(ast), syntax.typeAlias(ast.standaloneName, type, styleOf(options)))
}
