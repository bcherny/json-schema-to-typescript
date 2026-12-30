import {carryDefaults, noteDropped} from './defaults'
import {isAddress, nameOf, rootNameFromFile, typeName} from './names'
import {
  copyExternalOrigin,
  copyMember,
  copyNameForId,
  DefinitionKey,
  NamedByKey,
  Origin,
  Referenced,
  ExternalOrigin,
  isBoolean,
  isCompound,
  isPrimitive,
  JSONSchemaTypeName,
  LinkedJSONSchema,
  markShared,
  NormalizedJSONSchema,
  Shared,
} from './types/JSONSchema'
import {
  allowedNames,
  formatTypeOf,
  hasDefault,
  hasType,
  isPlainObject,
  isSchemaLike,
  justName,
  leadsToDefinition,
  log,
  narrowType,
  toSafeString,
  traverse,
  unwrapType,
  withParts,
} from './utils'
import {SCHEMA_HOLDING_KEYWORDS, STRUCTURAL_KEYWORDS, VALUE_BOUND_KEYWORDS} from './keywords'
import {memoize} from './memoize'
import {normalizeNullable} from './prenormalizer'
import {MAX_DEPENDENCIES, readConditions} from './conditions'
import {readExclusions} from './exclusive'
import {closeMembers, collectSchemas} from './members'
import {applyNots} from './not'
import {Options} from './'
import {applySchemaTyping, hasOwnType, isShapeless} from './typesOfSchema'
import {DereferencedPaths} from './resolver'
import {
  anyOfTypes,
  arrayHolderOf,
  impliedTypes,
  namedTypes,
  orOtherTypes,
  partsOfOtherTypes,
  saidTypes,
  typeOfValue,
  without,
} from './saidTypes'

type Rule = (
  schema: LinkedJSONSchema,
  fileName: string,
  options: Options,
  key: string | null,
  parent: LinkedJSONSchema | null,
  dereferencedPaths: DereferencedPaths,
  rootSchema: LinkedJSONSchema,
) => void

// Rules run in the order they are set: each rule sees a schema only after every rule before it
// has run on that schema and on the schemas above it. That is all most rules need, so
// consecutive rules share one walk over the schema (walking a large dereferenced schema costs
// far more than any rule does). A rule gets a walk of its own -- `startNewPass()` above it --
// when sharing one would be observable: it reads or compares schemas other than the one it is
// given and its ancestors (so the rules before it must have finished everywhere), it adds
// schemas that the rules before it never saw, or it removes or moves a key that `traverse`
// descends through (`traverse` follows every key not on its blacklist, `const` and `extends`
// included, and visits an `allOf` moved into the intersection last), which would change what
// the rules sharing its walk visit and in which order.
//
// A pass whose rules are all about a few keywords says so (`isNeeded`), and is left out for a schema that has none
// of them. The first pass finds out: see `Found`.
interface Pass {
  rules: Rule[]
  isNeeded(found: Found, options: Options): boolean
}
const passes: Pass[] = [{rules: [], isNeeded: () => true}]
const rules = {
  set(_name: string, rule: Rule) {
    passes[passes.length - 1].rules.push(rule)
  },
}
function startNewPass(isNeeded: Pass['isNeeded'] = () => true) {
  passes.push({rules: [], isNeeded})
}

/** Which keywords any schema in the document has. (No rule adds one of these) */
interface Found {
  extends: boolean
  itemLimits: boolean
  nullable: boolean
}

function lookFor(found: Found, schema: LinkedJSONSchema): void {
  if (typeof schema !== 'object' || schema === null) {
    return
  }
  found.extends ||= 'extends' in schema
  found.itemLimits ||= schema.minItems !== undefined || schema.maxItems !== undefined
  found.nullable ||= schema.nullable !== undefined
}

function isObjectType(schema: LinkedJSONSchema) {
  return schema.properties !== undefined || hasType(schema, 'object') || hasType(schema, 'any')
}
function isArrayType(schema: LinkedJSONSchema) {
  return schema.items !== undefined || hasType(schema, 'array') || hasType(schema, 'any')
}

// What `minItems` and `maxItems` said, for each array schema that has them, before any rule drops or defaults them
const itemLimits = new WeakMap<LinkedJSONSchema, Pick<LinkedJSONSchema, 'minItems' | 'maxItems'>>()

rules.set('Remove `type=["null"]` if `enum=[null]`', schema => {
  if (
    Array.isArray(schema.enum) &&
    schema.enum.some(e => e === null) &&
    Array.isArray(schema.type) &&
    schema.type.includes('null')
  ) {
    schema.type = schema.type.filter(type => type !== 'null')
  }
})

rules.set('Destructure unary types', schema => {
  if (Array.isArray(schema.type) && schema.type.length === 1) {
    schema.type = unwrapType(schema.type)
    if (schema.type === undefined) {
      delete schema.type
    }
  }
})

// `properties` without a `type` are read as "this is an object", and `items` as "this is an array". But the schema may name
// other types in its `anyOf`, `enum`…, or in a schema next to it in an `allOf` (as a `$ref` with siblings becomes), and
// for a value of one of those, `properties` mean nothing (see `saidTypes`).
const OBJECT_AND_ARRAY_KEYWORDS = [
  'properties',
  'patternProperties',
  'additionalProperties',
  'required',
  'items',
  'prefixItems',
] as const
/** The members of an `allOf` on `holder`, which is for `types`, so that those which are only read as others allow them */
function withOtherTypes(members: LinkedJSONSchema[], types: readonly JSONSchemaTypeName[], holder: LinkedJSONSchema) {
  const rest: LinkedJSONSchema[] = []
  // `(A & B) | string`, not `(A | string) & (B | string)`: TypeScript works out every combination of those
  const groups = new Map<string, {members: LinkedJSONSchema[]; others: JSONSchemaTypeName[]}>()
  for (const member of members) {
    const said = saidTypes(member)
    const others = said?.isImplied ? without(types, said.types) : []
    const key = others.join()
    if (!others.length) {
      rest.push(member)
    } else if (groups.has(key)) {
      groups.get(key)!.members.push(member)
    } else {
      groups.set(key, {members: [member], others})
    }
  }
  if (!groups.size) {
    return members
  }
  const grouped = [...groups.values()].map(({members, others}) =>
    orOtherTypes(members.length === 1 ? members[0] : ({allOf: members} as LinkedJSONSchema), others, holder),
  )
  return [...rest, ...grouped]
}

rules.set(
  'Keep the types that a schema names next to `properties` or `items`',
  (schema, _fileName, _options, _key, parent) => {
    if (!isSchemaLike(schema, parent) || schema.tsType !== undefined || schema.$ref !== undefined) {
      return
    }
    saidTypes(schema) // (before anything here or below changes it)
    const named = namedTypes(schema)
    if (Array.isArray(schema.allOf) && named?.length) {
      schema.allOf = withOtherTypes(schema.allOf, named, schema)
    }
    if (schema.type !== undefined || schema.extends !== undefined) {
      return
    }
    const own = impliedTypes(schema)
    const implied = own.length
      ? own
      : [schema.anyOf, schema.oneOf].flatMap(_ => (Array.isArray(_) ? _.flatMap(_ => saidTypes(_)?.types ?? []) : []))
    const isPrimitiveDefault = !isCompound(schema) && ['boolean', 'number', 'string'].includes(typeof schema.default)
    const types = named?.length ? named : isPrimitiveDefault ? [...own, typeOfValue(schema.default)] : own
    if (!implied.length || (!without(types, implied).length && own.length < 2)) {
      return
    }
    if (schema.enum || 'const' in schema) {
      // The values are all there is to say
      for (const key of OBJECT_AND_ARRAY_KEYWORDS) {
        if (key !== 'required' || Array.isArray(schema.required)) {
          delete schema[key] // (draft 3's `required: true` is for the schema that this is a property of)
        }
      }
    } else {
      schema.type = unwrapType([...types])
    }
  },
)

// `{type: 'object', anyOf: [{minProperties: 1}, {description: 'No keys'}]}` is just an object. With those members, which
// say nothing about the type, it would be a union of `unknown`s. If there are other members too, the rule below bounds
// them, and if there is more to say about the type, the parser leaves these out.
rules.set(
  'Drop an `anyOf`/`oneOf` that only bounds the objects of the `type` next to it',
  (schema, _, _o, _k, _p, dereferencedPaths) => {
    // (others are never `unknown`, and lose their name without the list)
    if (![schema.type].flat().includes('object')) {
      return
    }
    const others = Object.keys(schema).filter(_ => _ !== 'type' && STRUCTURAL_KEYWORDS.has(_))
    const onlyBounds = (key: string) =>
      (key === 'anyOf' || key === 'oneOf') &&
      Array.isArray(schema[key]) &&
      schema[key].length > 0 &&
      schema[key].every(
        // (a definition keeps its name)
        _ => isPlainObject(_) && !dereferencedPaths.has(_) && Object.keys(_).every(_ => VALUE_BOUND_KEYWORDS.has(_)),
      )
    if (others.every(onlyBounds)) {
      others.forEach(_ => delete schema[_])
    }
  },
)

// A member of an `anyOf`/`oneOf` only ever matches values that also match the schema around it,
// so the parent's `type` bounds every member. Left alone, an untyped member falls through to the
// generic `UNNAMED_SCHEMA` default (an open object) instead of picking up the `type` its parent
// already declared, and a typed member is parsed as if the parent had no `type`: `{type: 'object',
// oneOf: [{type: 'string'}, {...}]}` would admit strings. So an untyped member inherits the
// parent's `type`, a typed one is narrowed to the types both admit, and a member left with no
// type at all can never match and is dropped. Runs this early so that the rules below normalize
// an inherited `array` like a declared one.
//
// A definition can be a member of itself, as `B` is in `{type: ['object', 'null'], anyOf: [{$ref: '#/$defs/B'}, …]}`. A
// copy of it for objects holds it again. So all copies within a copy share a list of what is copied already: a member,
// and the type that it is for. (One list for the whole document would give unrelated unions a type in common)
const copiesWithin = new WeakMap<LinkedJSONSchema, Map<LinkedJSONSchema, Map<string, LinkedJSONSchema>>>()

rules.set('Constrain `anyOf`/`oneOf` members to the parent `type`', (schema, _, _o, _k, _p, dereferencedPaths) => {
  const {type} = schema
  if ((typeof type !== 'string' && !Array.isArray(type)) || !(schema.anyOf || schema.oneOf)) {
    return
  }
  // The copies and lists this rule makes. Whatever one of them ends up holding that was not made
  // here, the original holds too: `settle` marks that `[Shared]` once the node is in place.
  const made = new Set<object>()
  const copyOf = (
    member: LinkedJSONSchema,
    holder: LinkedJSONSchema,
    change?: Pick<LinkedJSONSchema, 'type'>,
  ): LinkedJSONSchema => {
    const copy = copyMember(member, {...member, ...change})
    copyNameForId(member, copy)
    if (schema[ExternalOrigin] !== undefined) {
      copyExternalOrigin(member, copy) // (narrowed by its own file, not by this one)
    }
    made.add(copy)
    copiesWithin.set(copy, copiesWithin.get(holder) ?? new Map())
    const limits = itemLimits.get(member)
    if (limits) {
      itemLimits.set(copy, limits)
    }
    return copy
  }
  /** The copy of `member` for the given `type` that is in the same copy as `holder` */
  const knownCopy = (member: LinkedJSONSchema, holder: LinkedJSONSchema, type: LinkedJSONSchema['type']) => {
    const copy = copiesWithin.get(holder)?.get(member)?.get(String(type))
    if (copy) {
      markShared(copy)
    }
    return copy
  }
  const noteCopy = (copy: LinkedJSONSchema, member: LinkedJSONSchema, type: LinkedJSONSchema['type']) => {
    const copies = copiesWithin.get(copy)!
    copies.set(member, (copies.get(member) ?? new Map<string, LinkedJSONSchema>()).set(String(type), copy))
    return copy
  }
  /** `member` with another `type` */
  const retype = (member: LinkedJSONSchema, holder: LinkedJSONSchema, type: LinkedJSONSchema['type']) =>
    knownCopy(member, holder, type) ?? noteCopy(copyOf(member, holder, {type}), member, type)
  const settle = (node: object) =>
    Object.values(node).forEach(held => {
      if ((Array.isArray(held) || isPlainObject(held)) && !made.has(held)) {
        markShared(held)
      }
    })
  // Narrows `owner[key]` to what a value of the parent `type` can match; says whether it changed.
  // The list is edited in place only when it is the owner's alone: a `$ref` with sibling keywords
  // is dereferenced into a shallow COPY of its target, list and all, and a copy made here shares
  // its lists with the original. Otherwise the owner gets a narrowed list of its own and the
  // other holder keeps the one it had. `seen` stops a member that contains itself.
  const constrain = (owner: LinkedJSONSchema, key: 'anyOf' | 'oneOf', seen: Set<LinkedJSONSchema>) => {
    const members: SharedMembers | undefined = owner[key]
    if (!members) {
      return false
    }
    const owned = !made.has(owner) && !members[Shared]
    let changed = false
    const constrained = members.flatMap((member): LinkedJSONSchema[] => {
      // `anyOf`/`oneOf` members are typed as `LinkedJSONSchema`, but a boolean
      // schema (`true`/`false`) can still show up here at runtime.
      if (typeof member !== 'object' || !member || seen.has(member)) {
        return [member]
      }
      // A member that was a `$ref` is now the shared definition object itself: leave it
      // alone so the definition keeps its name and type. Any other member is replaced by a
      // typed COPY rather than written to, so an object shared by other means (YAML
      // anchors, programmatic callers) is not retyped everywhere else it appears.
      const dereferenced = dereferencedPaths.has(member)
      if (member.type === undefined) {
        // An untyped member already parses as an open object, so an `object` parent has
        // nothing to add (and its required-only members are the parser's to narrow).
        if (typeof type === 'string' && type !== 'object' && !hasOwnType(member) && !dereferenced) {
          changed = true
          return [retype(member, owner, type)]
        }
        if (dereferenced || !(member.anyOf || member.oneOf)) {
          return [member]
        }
        // The bound carries through a member that leaves the typing to an `anyOf`/`oneOf` of
        // its own: on the member itself when it is ours alone, on a copy when not
        const known = knownCopy(member, owner, type)
        if (known) {
          changed = true
          return [known]
        }
        const target = owned && !member[Shared] ? member : copyOf(member, owner)
        seen.add(member)
        const narrowedAny = constrain(target, 'anyOf', seen)
        const narrowedOne = constrain(target, 'oneOf', seen)
        seen.delete(member)
        if (target.anyOf?.length === 0 || target.oneOf?.length === 0) {
          changed = true
          return []
        }
        if (target === member || !(narrowedAny || narrowedOne)) {
          return [member]
        }
        changed = true
        return [noteCopy(target, member, type)]
      }
      const narrowed = narrowType(member, type)
      if (narrowed === false) {
        changed = true
        return []
      }
      if (narrowed === undefined || dereferenced) {
        return [member]
      }
      changed = true
      return [retype(member, owner, narrowed)]
    })
    if (!changed) {
      return false
    }
    if (owned) {
      members.splice(0, members.length, ...constrained)
    } else {
      made.add(constrained)
      owner[key] = constrained
      settle(constrained)
    }
    constrained.forEach(member => made.has(member) && settle(member))
    if (!constrained.length) {
      log('yellow', 'normalizer', `No ${key} member is compatible with the parent type (${type}): emits never`, owner)
    }
    return true
  }
  const seen = new Set([schema])
  constrain(schema, 'anyOf', seen)
  constrain(schema, 'oneOf', seen)
})

/** An `anyOf`/`oneOf` list, knowing whether another schema holds it too (see `markSharedNodes`, resolver.ts) */
type SharedMembers = LinkedJSONSchema[] & {readonly [Shared]?: true}

// `{additionalProperties: true}` says nothing about a value, not even that it is an object (see `isShapeless`). But one of
// the schemas for a value that others say more about has it for a reason: to allow the keys that they don't list.
rules.set('Read `{additionalProperties: true}` as an object among other schemas', schema => {
  if (schema.type !== undefined && schema.type !== 'object') {
    return
  }
  for (const key of [...INTERSECTED_APPLICATORS, 'extends'] as const) {
    for (const member of [schema[key] ?? []].flat() as (LinkedJSONSchema | boolean)[]) {
      if (
        typeof member === 'object' &&
        (member.additionalProperties === true || member.unevaluatedProperties === true) &&
        member.type === undefined &&
        isShapeless(member)
      ) {
        member.type = 'object'
      }
    }
  }
})

rules.set('Add empty `required` property if none is defined', schema => {
  if (isObjectType(schema) && !('required' in schema)) {
    schema.required = []
  }
})

rules.set('Transform `required`=false to `required`=[]', schema => {
  if (schema.required === false) {
    schema.required = []
  }
})

// `unevaluatedProperties` (draft 2019-09+) constrains the keys no keyword accounted for,
// counting the keys evaluated by in-place applicators. Where the emitted type covers every
// key those applicators contribute, that is the same set `additionalProperties` covers, so
// fold it into the handling we already have rather than teaching the parser a second way to
// say the same thing. Where it does not (`emitsWhatItEvaluates`), closing the object would
// reject instances the spec accepts, so the keyword is dropped and the object stays open, as
// it was before the keyword was supported. A `$ref` with siblings is the prenormalizer's
// case: by now it is either an `allOf` member (and this keyword sits on the member holding
// the sibling `properties`) or merged away. An explicit `additionalProperties` is the
// narrower constraint, so it wins.
rules.set('Treat `unevaluatedProperties` as `additionalProperties`', schema => {
  // `traverse` also visits boolean schemas, where `in` would throw.
  if (typeof schema !== 'object' || schema === null || schema.unevaluatedProperties === undefined) {
    return
  }
  // A schema (rather than a boolean) becomes a typed index signature on the object's own
  // interface, and an intersection holds the `allOf`/`anyOf`/`oneOf` members' keys to it too
  // (`{[k: string]: string} & {x: number}` rejects {"x": 1}), so that form folds only where
  // there is nothing to intersect with.
  const folds =
    emitsWhatItEvaluates(schema) &&
    (isBoolean(schema.unevaluatedProperties) || !INTERSECTED_APPLICATORS.some(key => schema[key]))
  if (schema.additionalProperties === undefined && folds) {
    schema.additionalProperties = schema.unevaluatedProperties
  }
  delete schema.unevaluatedProperties
})

// Draft 2020-12 renamed the tuple form of `items` to `prefixItems`, and `additionalItems` to
// `items`. No earlier draft has `prefixItems`, so its presence alone says which meaning a
// sibling `items` carries (2020-12 core, section 10.3.1.2: "When "prefixItems" is present, the
// behavior of "items" is identical to the former "additionalItems" keyword"). Runs before any
// rule that asks `isArrayType`, which looks for `items`. An array-form `items` next to
// `prefixItems` mixes two drafts: that schema is left as it is.
rules.set('Treat `prefixItems` as the tuple form of `items`', schema => {
  if (!Array.isArray(schema.prefixItems) || Array.isArray(schema.items)) {
    return
  }
  if (schema.items !== undefined) {
    schema.additionalItems = schema.items
  }
  schema.items = schema.prefixItems
  delete schema.prefixItems
})

// In-place applicators that evaluate keys the emitted type never reflects (`then`/`else` only
// ever apply through an `if`; `not` contributes nothing). Not KEYWORDS rows: half of them have
// none, and a row changes what `traverse` visits.
const UNEMITTED_APPLICATORS = ['if', 'dependentSchemas', '$dynamicRef', '$recursiveRef'] as const
// In-place applicators emitted as an intersection with the object's own interface: a member's
// keys satisfy that intersection whether or not the interface is closed, as long as the member
// itself emits what it evaluates (one made of `if`/`then` alone parses as `{}` and is dropped).
const INTERSECTED_APPLICATORS = ['allOf', 'anyOf', 'oneOf'] as const

function emitsWhatItEvaluates(schema: LinkedJSONSchema | boolean, seen = new Set<LinkedJSONSchema>()): boolean {
  // a boolean schema evaluates no keys; a schema met again is a dereferenced cycle or already passed
  if (isBoolean(schema) || seen.has(schema)) {
    return true
  }
  seen.add(schema)
  return (
    !UNEMITTED_APPLICATORS.some(key => key in schema) &&
    INTERSECTED_APPLICATORS.every(
      key => !schema[key] || schema[key].every(member => emitsWhatItEvaluates(member, seen)),
    )
  )
}

/** The schemas that are in use only as the one that another `extends` (not as one in a list of them) */
const onlyBases = memoize((rootSchema: LinkedJSONSchema): ReadonlySet<unknown> => {
  const bases = new Set<unknown>()
  const others = new Set<unknown>([rootSchema])
  traverse(rootSchema, schema => {
    for (const [keyword, holds] of SCHEMA_HOLDING_KEYWORDS) {
      const held: unknown = schema[keyword]
      if (keyword === 'extends' && !Array.isArray(held)) {
        bases.add(held)
      } else {
        const schemas = Array.isArray(held) || holds === 'schemaMap' ? Object.values(held ?? {}) : [held]
        schemas.forEach(_ => others.add(_))
      }
    }
  })
  others.forEach(_ => bases.delete(_))
  return bases
})

/**
 * Keywords that say something about certain keys, or hold schemas or values that can. The option `additionalProperties:
 * false` closes an object that has one of them. A plain `{type: 'object'}` is typed as without the option: closed, it would
 * reject all values but `{}`, and with it every property that another member of an `allOf` has.
 */
const KEY_NAMING_KEYWORDS = [
  ...['properties', 'unevaluatedProperties', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else'],
  ...['dependencies', 'dependentRequired', 'dependentSchemas', '$ref', '$dynamicRef', '$recursiveRef', 'const', 'enum'],
] as const

rules.set('Default additionalProperties', (schema, _, options, _key, _parent, _paths, rootSchema) => {
  if (!isObjectType(schema) || 'additionalProperties' in schema || schema.patternProperties !== undefined) {
    return
  }
  // Closed, a base without properties would be `{[k: string]: never}`, which rejects every property that
  // another schema adds to it. So one that is only a base stays open.
  const isEmptyObject = [schema.properties, schema.required, schema.extends].every(
    _ => Object.keys(_ ?? {}).length === 0,
  )
  if (options.additionalProperties === false && isEmptyObject && onlyBases(rootSchema).has(schema)) {
    delete schema.required // (without it, `{type: 'object'}` is `object`)
    return
  }
  const namesKeys =
    !isEmptyObject ||
    schema.maxProperties === 0 ||
    allowedNames(schema) !== undefined ||
    KEY_NAMING_KEYWORDS.some(_ => _ in schema)
  if (options.additionalProperties === false && !namesKeys) {
    schema.additionalProperties = true
    return
  }
  // (`propertyNames` may have closed it already, to all but some names)
  schema.additionalProperties = options.additionalProperties || allowedNames(schema) !== undefined
})

// Drafts 4 through 2019-09: an absent `additionalItems` is the empty schema, so a tuple (the
// array form of `items`) allows further items of any type. Next to a single `items` schema the
// keyword means nothing; `Normalize schema.items` sets it itself on the tuples it builds.
// `unevaluatedItems` (draft 2019-09+) is for the items that no keyword accounted for. In a tuple these are the additional
// ones, unless there is a keyword beside it that can account for some of them too: then the tuple stays open.
// https://json-schema.org/draft/2020-12/json-schema-core#section-11.2
rules.set('Treat `unevaluatedItems` as `additionalItems`', schema => {
  if (
    Array.isArray(schema.items) &&
    schema.additionalItems === undefined &&
    (isBoolean(schema.unevaluatedItems) || isPlainObject(schema.unevaluatedItems)) &&
    !ITEM_EVALUATING_KEYWORDS.some(_ => _ in schema)
  ) {
    schema.additionalItems = schema.unevaluatedItems
  }
})

const ITEM_EVALUATING_KEYWORDS = [
  ...['$dynamicRef', '$recursiveRef', 'allOf', 'anyOf', 'oneOf'],
  ...['if', 'dependentSchemas', 'contains'],
]

rules.set('Default additionalItems', schema => {
  if (Array.isArray(schema.items) && schema.additionalItems === undefined) {
    schema.additionalItems = true
  }
})

/** The properties that others need, by which ones: `[['card', ['address']]]` */
function requiredDependencies(schema: LinkedJSONSchema): [string, string[]][] {
  if (!hasType(schema, 'object') && !(schema.type === undefined && isPlainObject(schema.properties))) {
    return []
  }
  const {dependencies, dependentRequired} = schema as {dependencies?: object; dependentRequired?: object}
  return [dependencies, dependentRequired]
    .flatMap(_ => Object.entries(_ ?? {}))
    .filter((_): _ is [string, string[]] => Array.isArray(_[1]) && _[1].every(_ => typeof _ === 'string'))
}

/** The schemas that together, through `allOf` or `extends`, have too many */
const withTooManyDependencies = memoize((rootSchema: LinkedJSONSchema): ReadonlySet<unknown> => {
  const tooMany = new Set<unknown>()
  traverse(rootSchema, schema => {
    const together = new Set([schema])
    for (const one of together) {
      const {allOf, extends: bases} = one
      ;[allOf, bases, partsOfOtherTypes(one)?.member]
        .flat()
        .forEach(_ => isPlainObject(_) && together.add(_ as LinkedJSONSchema))
    }
    if ([...together].flatMap(requiredDependencies).length > MAX_DEPENDENCIES) {
      together.forEach(_ => tooMany.add(_))
    }
  })
  return tooMany
})

// `{dependentRequired: {card: ['address']}}`: an object with a `card` has an `address`. In TypeScript, it has no `card`, or
// it has an `address`. Up to draft 7 the keyword is `dependencies`.
// https://json-schema.org/draft/2020-12/json-schema-validation#section-6.5.4
rules.set('Turn required dependencies into unions', (schema, _, options, _key, _parent, _paths, rootSchema) => {
  const lists = requiredDependencies(schema)
  if (!lists.length) {
    return
  }
  // What a required property needs is required too (and `required` grows as this goes over it)
  const given = Array.isArray(schema.required) ? schema.required : []
  const required = new Set<string>(given)
  for (const key of required) {
    lists.filter(_ => _[0] === key).forEach(_ => _[1].forEach(_ => required.add(_)))
  }
  if (required.size > given.length) {
    schema.required = [...required]
  }
  if (withTooManyDependencies(rootSchema).has(schema)) {
    return
  }
  const unions: LinkedJSONSchema[] = []
  const otherTypes = Array.isArray(schema.type) ? without(schema.type, ['object']) : []
  for (const [key, needed] of lists) {
    const others = needed.filter(_ => _ !== key && !required.has(_))
    // (with several types, an undeclared one would be `unknown`, though something else may say what it is)
    const isKnown =
      !otherTypes.length || others.every(_ => Object.prototype.hasOwnProperty.call(schema.properties ?? {}, _))
    // (nor is there an object without a `card` if its `default` makes it required)
    const isPresent = options.removeOptionalIfDefaultExists && hasDefault(schema, key)
    if (others.length && isKnown && !isPresent) {
      // (whether other properties are allowed is for the schema itself to say)
      const either = {properties: {[key]: false}, additionalProperties: false, required: []}
      const or = {
        ...(otherTypes.length && {properties: pick(schema.properties!, others)}),
        additionalProperties: false,
        required: others,
      }
      const orOther = otherTypes.length ? [anyOfTypes(otherTypes, schema)] : []
      unions.push({anyOf: [either, or, ...orOther]} as unknown as LinkedJSONSchema)
    }
  }
  if (unions.length) {
    // Without any `properties`, only the `allOf` would count. But if the object is closed, `{}` would be for one without
    // any, while the others can be in the `allOf`, `anyOf` or `oneOf`.
    const isInParts =
      schema.additionalProperties === false &&
      !schema.extends &&
      withParts(schema).some(_ => _.properties ?? _.patternProperties)
    if (!isInParts) {
      schema.properties ??= {}
    }
    schema.allOf = [...(schema.allOf ?? []), ...unions]
  }
})

rules.set('Mark every property required when `minProperties` covers them all', schema => {
  const {minProperties, properties} = schema
  if (
    typeof minProperties !== 'number' ||
    // Anything that lets the object carry keys beyond `properties` breaks the
    // counting argument below, since `minProperties` could be satisfied by those.
    schema.additionalProperties !== false ||
    schema.patternProperties !== undefined ||
    properties === undefined
  ) {
    return
  }
  const propertyNames = Object.keys(properties).filter(_ => (properties[_] as unknown) !== false)
  if (propertyNames.length === 0 || minProperties < propertyNames.length) {
    return
  }
  // No other key can appear, so the object holds at most these properties. Needing
  // at least this many of them means every one of them has to be present.
  schema.required = propertyNames
})

// With both, `$id` names the schema, as the current keyword, and `id` stays where it is: the walk also reaches
// maps of properties and the values of a `const`, where the two are just keys
rules.set('Transform id to $id', (schema, _fileName, _options, _key, parent) => {
  if (isSchemaLike(schema, parent) && schema.id && (!schema.$id || schema.id === schema.$id)) {
    schema.$id = schema.id
    delete schema.id
  }
})

rules.set('Add an $id to anything that needs it', (schema, fileName, _o, _k, parent, dereferencedPaths, rootSchema) => {
  if (!isSchemaLike(schema, parent)) {
    return
  }

  // Top-level schema. A name with no usable identifier characters (stdin, or a file
  // called `2024.json`) gets the same placeholder a definition does, rather than an
  // empty `$id` -- which would leave the root type undeclared and the output empty.
  if (!schema.$id && schema === rootSchema) {
    schema.$id = rootNameFromFile(fileName)
    return
  }

  // Sub-schemas with references
  const dereferencedName = dereferencedPaths.get(schema)
  if (dereferencedName === undefined) {
    return
  }
  // `tsType` (see typesOfSchema.ts) supersedes the schema's own shape, so naming this
  // schema after the $ref path it was dereferenced from is misleading here: when `$ref`
  // has sibling keywords, the ref-resolution library merges the referenced schema into a
  // new object (not the definitions entry it looks like it came from) before this rule
  // runs, so the derived $id collides with -- or stands in for -- the real definition's
  // own name instead of being treated as the opaque, unnamed override `tsType` calls for.
  const isNameable = isArrayType(schema) || isObjectType(schema)
  const isId = isNameable && !schema.$id && !typeName(schema.title) && !schema.tsType
  const isDefinition = leadsToDefinition(dereferencedName)
  Object.defineProperty(schema, Referenced, {configurable: true, enumerable: false, value: {isId, isDefinition}})

  // We'll infer from $id and title downstream
  // TODO: Normalize upstream
  if (isId) {
    schema.$id = toSafeString(justName(dereferencedName))
  }
  if (isNameable) {
    dereferencedPaths.delete(schema)
  }
})

rules.set('Note minItems and maxItems', schema => {
  if (isArrayType(schema) && ('minItems' in schema || 'maxItems' in schema) && !itemLimits.has(schema)) {
    const {minItems, maxItems} = schema
    itemLimits.set(schema, {minItems, maxItems})
  }
})

rules.set('Optionally remove maxItems and minItems', (schema, _fileName, options) => {
  if (!isArrayType(schema)) {
    return
  }
  if ('minItems' in schema && options.ignoreMinAndMaxItems) {
    // The option is there to keep bounds from turning arrays into tuples. A schema that is a tuple
    // already keeps its lower bound, up to its own length: it says which items are always there.
    if (Array.isArray(schema.items) && typeof schema.minItems === 'number') {
      schema.minItems = Math.min(schema.minItems, schema.items.length)
    } else {
      delete schema.minItems
    }
  }
  if ('maxItems' in schema && (options.ignoreMinAndMaxItems || options.maxItems === -1)) {
    delete schema.maxItems
  }
})

rules.set('Normalize schema.minItems', (schema, _fileName, options) => {
  // A tuple needs a number even with `ignoreMinAndMaxItems`: without one, all its items are required
  if (options.ignoreMinAndMaxItems && !Array.isArray(schema.items)) {
    return
  }
  // make sure we only add the props onto array types
  if (!isArrayType(schema)) {
    return
  }
  const {minItems} = schema
  schema.minItems = typeof minItems === 'number' ? minItems : 0
  // cannot normalize maxItems because maxItems = 0 has an actual meaning
})

// What an array schema's `items` get multiplied by (below): noted when the walk reaches the
// array, read when it reaches the `items`
const itemsMultipliers = new WeakMap<LinkedJSONSchema, number>()

rules.set('Remove maxItems if it is big enough to likely cause OOMs', (schema, _fileName, options, _key, parent) => {
  if (options.ignoreMinAndMaxItems || options.maxItems === -1) {
    return
  }
  if (!isArrayType(schema)) {
    return
  }
  // A tuple isn't expanded in isolation: it's expanded once for every combination of
  // its enclosing bounded arrays, so nested bounded arrays multiply together (an array
  // of N arrays of M items can emit up to N*M item combinations). Fold in that
  // multiplier so we don't only catch schemas that are too big on their own while
  // missing ones that are only too big once nested. The array around this one is
  // already normalized by the time we get here, since rules traverse parent-first.
  // A named `items` type is printed once, however many arrays hold it: it counts alone.
  let multiplier = 1
  if (parent !== null && parent.items === schema && isArrayType(parent) && !schema.$id && !schema.title) {
    // (a copy of the array without its length may be the first to lead here)
    const array = arrayHolderOf(parent)
    const {maxItems, minItems} = array
    multiplier =
      (itemsMultipliers.get(array) ?? 1) * (typeof maxItems === 'number' ? maxItems : (minItems as number) || 1)
  }
  itemsMultipliers.set(schema, multiplier)
  const {maxItems, minItems} = schema
  // minItems is guaranteed to be a number after the previous rule runs
  if (maxItems !== undefined && (maxItems - (minItems as number)) * multiplier > options.maxItems) {
    delete schema.maxItems
  }
})

// The rule above compares the `items` of the array around each schema with it, so it has to
// have run everywhere before this one rewrites any `items` into a tuple
startNewPass(found => found.itemLimits || found.extends)

rules.set('Normalize schema.items', (schema, _fileName, options) => {
  if (options.ignoreMinAndMaxItems) {
    return
  }
  const {maxItems, minItems} = schema
  const hasMaxItems = typeof maxItems === 'number' && maxItems >= 0
  const hasMinItems = typeof minItems === 'number' && minItems > 0

  if (schema.items && !Array.isArray(schema.items) && (hasMaxItems || hasMinItems)) {
    const items = schema.items
    // create a tuple of length N
    schema.items = Array(maxItems || minItems || 0).fill(items)
    // if there is no maximum, then add a spread item to collect the rest
    schema.additionalItems = hasMaxItems ? false : items
  }

  if (Array.isArray(schema.items) && hasMaxItems && maxItems! < schema.items.length) {
    // it's perfectly valid to provide 5 item defs but require maxItems 1
    // obviously we shouldn't emit a type for items that aren't expected
    schema.items = schema.items.slice(0, maxItems)
  }

  return schema
})

rules.set('Add JSDoc comments for the minItems and maxItems that the type leaves out', schema => {
  const limits = itemLimits.get(schema)
  if (!limits) {
    return
  }
  itemLimits.delete(schema)
  const {items, minItems, maxItems, additionalItems} = schema
  // A tuple (or a union of them) shows both, once the rules above are done, bar a `minItems` beyond its own items
  const isArray =
    !('tsType' in schema || hasType(schema, 'any')) && (schema.type === undefined || hasType(schema, 'array'))
  const showsMax = isArray && typeof maxItems === 'number'
  const showsMin =
    isArray &&
    minItems !== undefined &&
    minItems === limits.minItems && // (a malformed one became 0)
    (!Array.isArray(items) || minItems <= items.length || (showsMax && additionalItems !== false))
  const tags = [
    limits.minItems === undefined || showsMin ? '' : `@minItems ${limits.minItems}`,
    limits.maxItems === undefined || showsMax ? '' : `@maxItems ${limits.maxItems}`,
  ].filter(Boolean)
  // (the parser reports a description that is no text, if it is used)
  if (tags.length && typeof (schema.description ?? '') === 'string') {
    schema.description = [schema.description, tags.join('\n')].filter(Boolean).join('\n\n')
  }
})

rules.set('Remove extends, if it is empty', schema => {
  if (!schema.hasOwnProperty('extends')) {
    return
  }
  if (schema.extends == null || (Array.isArray(schema.extends) && schema.extends.length === 0)) {
    delete schema.extends
  }
})

// Wrapping `extends` in an array makes the walk descend into the wrapped schema, which the
// rules above never visited on its own
startNewPass()

rules.set('Make extends always an array, if it is defined', schema => {
  if (schema.extends == null) {
    return
  }
  if (!Array.isArray(schema.extends)) {
    schema.extends = [schema.extends]
  }
})

rules.set('Remove the schema itself from its `allOf`', schema => {
  // A schema listed in its own `allOf` (`{$ref: '#'}` at the root, a definition that
  // `$ref`s itself, ...) asks that whatever this schema accepts also be accepted by this
  // schema, which is no constraint at all. After dereferencing the member *is* this
  // object, so drop it by identity. Kept, it would come out as the type being declared
  // (`type A = A & {...}`), an alias TypeScript rejects as circular (TS2456).
  if (Array.isArray(schema.allOf) && schema.allOf.includes(schema)) {
    schema.allOf = schema.allOf.filter(_ => _ !== schema)
  }
})

// A schema has only one of the two by now (see `mergeDefinitions`). Whatever else has both is a map of
// properties or a piece of data, which the walk also reaches.
rules.set('Transform definitions to $defs', schema => {
  if (schema.definitions && !schema.$defs) {
    schema.$defs = schema.definitions
    delete schema.definitions
  }
})

// Schemas that were rewritten by the rule below, so that the `tsEnumNames`
// inference rule can tell them apart from hand-written enums.
const schemasNormalizedFromConst = new WeakSet<LinkedJSONSchema>()

rules.set('Transform const to singleton enum', schema => {
  if (schema.const !== undefined) {
    schema.enum = [schema.const]
    schemasNormalizedFromConst.add(schema)
    delete schema.const
  }
})

rules.set('Add tsEnumNames to enum types', (schema, _, options) => {
  if (
    options.inferStringEnumKeysFromValues &&
    schema.type === 'string' &&
    schema.tsEnumNames === undefined &&
    // A TypeScript enum member's value must be a string or a number, so only
    // string values can be turned into enum members. Mixed enums (`["a", null]`)
    // stay unions instead of becoming `null = null`, which does not compile.
    Array.isArray(schema.enum) && // (the parser reports an `enum` that is not, if it is used)
    schema.enum.every(value => typeof value === 'string') &&
    !schemasNormalizedFromConst.has(schema)
  ) {
    // A value listed twice is one member, not two with the same name (TS2300)
    const distinct = new Set(schema.enum)
    if (distinct.size < schema.enum.length) {
      schema.enum = Array.from(distinct)
    }
    schema.tsEnumNames = schema.enum.map(String)
  }
})

// Runs this late so that the schema has already been named from its `$ref` path, had
// its object defaults filled in, its `const` turned into an `enum` and its `tsEnumNames`
// inferred (all of which look at keywords that move into the `anyOf`), and before types
// are pre-calculated. It adds the `anyOf` members to the tree, which only this rule and the
// ones after it get to see.
startNewPass((found, {formatTypes}) => found.nullable || found.extends || Object.keys(formatTypes).length > 0)

rules.set('Transform `nullable` to anyOf with null', (schema, _, _options, key, _p, dereferencedPaths, rootSchema) => {
  // The name a TypeScript enum gets in this position: the definition it was dereferenced
  // from, else the key it sits under (unless that is just an index into anyOf/items)
  const dereferencedName = dereferencedPaths.get(schema)
  const enumName = dereferencedName ? justName(dereferencedName) : key && isNaN(+key) ? key : undefined
  // (the key `config.json` is no address)
  const inner = normalizeNullable(schema, isAddress(enumName) ? typeName(enumName) : enumName)
  if (!inner) {
    return
  }
  // An address names the `enum`, not `Size | null`, which would take the name from it
  if ('tsEnumNames' in inner && schema !== rootSchema && isAddress(schema.$id)) {
    if (!typeName(inner.title)) {
      inner.$id = schema.$id
      copyNameForId(schema, inner)
    }
    delete schema.$id
  } else if (inner.$id !== undefined && dereferencedName === undefined) {
    Object.defineProperty(inner, NamedByKey, {enumerable: false, value: true})
  }
  // A nullable enum that is itself a definition keeps the definition's name (and so its
  // `enum` declaration); references to it become `Name | null`
  if ('tsEnumNames' in inner) {
    // The name goes with the enum: `Size | null` is not what another file it is from calls `Size`
    copyExternalOrigin(schema, inner)
    delete schema[ExternalOrigin]
    if (schema[Origin] !== undefined) {
      Object.defineProperty(inner, Origin, {configurable: true, enumerable: false, value: schema[Origin]})
    }
    const $defs = rootSchema.$defs ?? {}
    for (const name of Object.keys($defs)) {
      if ($defs[name] === schema) {
        $defs[name] = inner as LinkedJSONSchema
      }
    }
  }
})

rules.set(
  'With `formatTypes`, a schema that only bounds values is a string if its `format` is mapped',
  (schema, _, options) => {
    // `format` alone doesn't make a schema a string (it constrains strings and lets everything
    // else through), but mapping it to a type says which type the caller wants such values read as
    if (schema.type === undefined && formatTypeOf(schema, options) !== undefined && isShapeless(schema)) {
      schema.type = 'string'
    }
  },
)

// Precalculation of the schema types is necessary because the ALL_OF type
// is implemented in a way that mutates the schema object. Detection of the
// NAMED_SCHEMA type relies on the presence of the $id property, which is
// hoisted to a parent schema object during the ALL_OF type implementation,
// and becomes unavailable if the same schema is used in multiple places.
//
// Precalculation of the `ALL_OF` intersection schema is necessary because
// the intersection schema needs to participate in the schema cache during
// the parsing step, so it cannot be re-calculated every time the schema
// is encountered.
//
// `applySchemaTyping` moves a typed schema's `allOf` into its intersection, which `traverse`
// visits after everything else rather than first; in a shared walk that would change the order
// in which the rule above reaches a schema used in two places, and so the `key` it names it by.
startNewPass()

rules.set(
  'Drop `allOf` members that say nothing about the type',
  (schema, _, options, _key, _p, _paths, rootSchema) => {
    // A member with no keyword that gives it a shape (`isShapeless`: one that holds only a `not`,
    // an `if`/`then`, a `pattern`, a description...) is the empty schema as far as the emitted type
    // goes, and intersecting with the empty schema is no constraint: leave it out, so that it
    // neither clutters the intersection nor hides that what is left (say, a `required` list and
    // nothing else) is an object. A member the parser declares under a name of its own (`nameOf`: a
    // definition, a `title`...) stays and is referenced by that name, as everywhere else; the
    // optimizer drops it where other members constrain the type. Runs this late so that the rules
    // above have typed the members they can (`nullable`, a mapped `format`). The list is edited in
    // place: a list shared by several holders (a `$ref` with siblings is dereferenced into a copy
    // that shares its target's lists) gets the same members dropped wherever it is held, which is
    // what this rule would do to each holder anyway. An `allOf` written empty is left alone.
    const members = schema.allOf
    if (!Array.isArray(members)) {
      return
    }
    const $defs = rootSchema.$defs ?? {}
    const definitionKeyOf = (member: LinkedJSONSchema) =>
      Object.keys($defs).find(key => $defs[key] === member) ?? member[DefinitionKey]
    const kept = members.filter(
      member => isPrimitive(member) || !isShapeless(member) || nameOf(member, definitionKeyOf(member), options),
    )
    if (kept.length === members.length) {
      return
    }
    noteDropped(
      kept.length === 0 ? schema : members,
      members.filter(_ => !kept.includes(_)),
    )
    if (kept.length === 0) {
      delete schema.allOf
    } else {
      members.splice(0, members.length, ...kept)
    }
  },
)

rules.set('Pre-calculate schema types and intersections', schema => {
  if (schema !== null && typeof schema === 'object') {
    applySchemaTyping(schema)
  }
})

export function normalize(
  rootSchema: LinkedJSONSchema,
  dereferencedPaths: DereferencedPaths,
  filename: string,
  options: Options,
): NormalizedJSONSchema {
  if (options.additionalProperties === false && !isBoolean(rootSchema)) {
    onlyBases(rootSchema) // (before any rule drops or moves a schema)
  }
  const schemas = collectSchemas(rootSchema)
  const close = closeMembers(rootSchema, schemas, dereferencedPaths, options)
  const applyConditions = readConditions(rootSchema, schemas, options)
  const applyExclusions = readExclusions(schemas, options)
  applyNots(rootSchema, schemas, options)
  close.before?.()
  applyConditions?.()
  applyExclusions.forEach(_ => _())
  const found: Found = {extends: false, itemLimits: false, nullable: false}
  passes.forEach(({rules, isNeeded}, i) => {
    if (!isNeeded(found, options)) {
      return
    }
    if (i === passes.length - 1) {
      close.after?.() // (the last rule splits schemas in two)
    }
    traverse(rootSchema, (schema, key, parent) => {
      if (i === 0) {
        lookFor(found, schema)
      }
      for (const rule of rules) {
        rule(schema, filename, options, key, parent, dereferencedPaths, rootSchema)
      }
    })
  })
  // Last, now that the root's definitions are final: record on each one the (first) key it is
  // held under -- the name the parser declares it by. A key here takes precedence over one the
  // resolver recorded from the separate file the schema came from (#143).
  const $defs = rootSchema.$defs ?? {}
  const named = new Set<LinkedJSONSchema>()
  for (const key of Object.keys($defs)) {
    const definition = $defs[key]
    if (!isPrimitive(definition) && !named.has(definition)) {
      Object.defineProperty(definition, DefinitionKey, {configurable: true, enumerable: false, value: key})
      // (this file defines it, even as a `$ref` to another one)
      Object.defineProperty(definition, Origin, {configurable: true, enumerable: false, value: {key, within: []}})
      named.add(definition)
    }
  }
  return rootSchema as NormalizedJSONSchema
}

function pick<T extends object>(properties: T, keys: string[]): T {
  const picked = Object.fromEntries(keys.map(_ => [_, properties[_ as keyof T]])) as T
  carryDefaults(picked, properties)
  return picked
}
