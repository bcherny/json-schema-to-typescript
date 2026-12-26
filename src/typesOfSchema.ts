import {DESCRIPTIVE_KEYWORDS, STRUCTURAL_KEYWORDS} from './keywords'
import {
  ExternalOrigin,
  Intersection,
  isCompound,
  JSONSchema,
  LinkedJSONSchema,
  SchemaType,
  Source,
  Types,
} from './types/JSONSchema'
import {isPlainObject} from './utils'

/**
 * Duck types a JSONSchema schema or property to determine which kind of AST node to parse it into.
 *
 * Due to what some might say is an oversight in the JSON-Schema spec, a given schema may
 * implicitly be an *intersection* of multiple JSON-Schema directives (ie. multiple TypeScript
 * types). The spec leaves it up to implementations to decide what to do with this
 * loosely-defined behavior.
 */
export function typesOfSchema(schema: JSONSchema): ReadonlySet<SchemaType> {
  // tsType is an escape hatch that supercedes all other directives
  if (schema.tsType) {
    return only('CUSTOM_TYPE')
  }

  if (allowsAnything(schema.not)) {
    return only('NEVER')
  }

  // Collect matched types
  const matchedTypes: SchemaType[] = []
  for (const [schemaType, f] of matcherEntries) {
    if (f(schema)) {
      matchedTypes.push(schemaType)
    }
  }

  // A schema no matcher recognizes is an object if one of its keywords still gives it a shape (a
  // `required` list), and otherwise -- only bounds on values (`pattern`, `maximum`), annotations,
  // applicators this tool doesn't implement (`not`, `if`), or keys it doesn't know -- says nothing
  // about which type a value is, like the empty schema
  if (!matchedTypes.length) {
    return only(isShapeless(schema) ? 'ANY' : 'UNNAMED_SCHEMA')
  }

  return matchedTypes.length === 1 ? only(matchedTypes[0]) : new Set(matchedTypes)
}

/** The set of just `type`: the same one each time, since nearly every schema needs one */
function only(type: SchemaType): ReadonlySet<SchemaType> {
  let types = singleTypes.get(type)
  if (!types) {
    types = new Set([type])
    singleTypes.set(type, types)
  }
  return types
}
const singleTypes = new Map<SchemaType, ReadonlySet<SchemaType>>()

/** `true`, or a schema that has no keyword (at most, a `description` or the like) */
export function allowsAnything(schema: unknown): boolean {
  return (
    schema === true || (isPlainObject(schema) && Object.keys(schema as object).every(_ => DESCRIPTIVE_KEYWORDS.has(_)))
  )
}

/**
 * Whether any matcher recognizes the schema. One that none does has no way to be
 * typed on its own: it only gets the default at the bottom of `typesOfSchema`.
 */
export function hasOwnType(schema: JSONSchema): boolean {
  return Boolean(schema.tsType) || matcherEntries.some(([, f]) => f(schema))
}

/**
 * No keyword of the schema gives it a shape (see `STRUCTURAL_KEYWORDS`): `additionalProperties: true`
 * doesn't either, as it allows what is allowed anyway. A `$ref` the resolver
 * could not resolve is still there and still stands for a type: the parser reports it.
 */
export function isShapeless(schema: JSONSchema): boolean {
  return (
    !('$ref' in schema) &&
    !allowsAnything(schema.not) &&
    Object.keys(schema).every(
      key => !STRUCTURAL_KEYWORDS.has(key) || (key === 'additionalProperties' && schema[key] === true),
    )
  )
}

/**
 * The schema says what an object's members are -- it declares `properties` or
 * `patternProperties`, or types the rest with an `additionalProperties` schema -- and its `type`
 * lets that apply: it is `object` or absent (object keywords alone read as an object, by this
 * tool's convention). Under any other `type` those keywords constrain nothing -- JSON Schema
 * applies them only to values that are objects -- so they give the schema no object shape; that
 * includes an array `type`, whose `UNION` case in `parser.ts` re-parses the schema once per
 * member type. `additionalProperties` counts only when it types something: `true` or `{}` is
 * the open object any schema without these keywords already is, and `false` may be nothing
 * but the `additionalProperties` option's default.
 */
function hasObjectShape(schema: JSONSchema): boolean {
  return (
    (schema.type === undefined || schema.type === 'object') &&
    ('patternProperties' in schema ||
      'properties' in schema ||
      (isPlainObject(schema.additionalProperties) && !isShapeless(schema.additionalProperties as JSONSchema)))
  )
}

/**
 * Works out the schema's types (see `typesOfSchema`) once, ahead of parsing, and records them
 * on it as `[Types]`. A schema that is several types at once is emitted as their intersection:
 * it gets a companion `ALL_OF` schema, `[Intersection]`, that takes over its `allOf` (if any)
 * and its `$id`, `title`, `description` and `name`, so that the name and comment land on the
 * intersection rather than on each member; the parser adds one member per type to it. It is
 * built here rather than in the parser because the parser caches ASTs by schema object, so the
 * intersection has to be one object, not a new one per visit.
 *
 * Mutates `schema`.
 */
export function applySchemaTyping(schema: LinkedJSONSchema): void {
  const all = typesOfSchema(schema)
  const types = all.size === 1 ? all : new Set([...all].filter(_ => _ !== 'ALL_OF'))
  Object.defineProperty(schema, Types, {enumerable: false, value: types, writable: false})
  if (all.size === 1) {
    return
  }

  const intersection = {
    // The intersection stands for the schema as a whole, so it is what other files import
    [Source]: schema[Source],
    [ExternalOrigin]: schema[ExternalOrigin],
    [Types]: only('ALL_OF'),
    $id: schema.$id,
    description: schema.description,
    name: schema.name,
    title: schema.title,
    allOf: schema.allOf ?? [],
    required: [],
    additionalProperties: false,
  }
  delete schema.allOf
  delete schema.$id
  delete schema.description
  delete schema.name
  delete schema.title
  Object.defineProperty(schema, Intersection, {enumerable: false, value: intersection, writable: false})
}

const matchers: Record<Exclude<SchemaType, 'CUSTOM_TYPE'>, (schema: JSONSchema) => boolean> = {
  ALL_OF(schema) {
    return 'allOf' in schema
  },
  ANY(schema) {
    return schema.type === 'any' // for the empty schema and its likes, see `typesOfSchema`
  },
  ANY_OF(schema) {
    // An array `type` makes the schema a `UNION`, whose case in `parser.ts` applies the
    // `anyOf` within each type: also matching here would intersect that union with the
    // `anyOf` parsed as if the schema had no `type`
    return 'anyOf' in schema && !Array.isArray(schema.type)
  },
  BOOLEAN(schema) {
    if ('enum' in schema) {
      return false
    }
    if (schema.type === 'boolean') {
      return true
    }
    // Only infer BOOLEAN from `default` when `type` isn't declared as
    // something else; an explicit `type` always takes precedence over the
    // type of `default` (see #434).
    if (schema.type === undefined && !isCompound(schema) && typeof schema.default === 'boolean') {
      return true
    }
    return false
  },
  NAMED_ENUM(schema) {
    return 'enum' in schema && 'tsEnumNames' in schema
  },
  NAMED_SCHEMA(schema) {
    // 8.2.1. The presence of "$id" in a subschema indicates that the subschema constitutes a distinct schema resource within a single schema document.
    return '$id' in schema && hasObjectShape(schema)
  },
  NEVER(schema: JSONSchema | boolean) {
    return schema === false
  },
  NULL(schema) {
    // `type: null` isn't valid JSON-Schema (`type` must be a string or an
    // array of strings), but it's an easy mistake to make (eg. an unquoted
    // `null` in YAML), and the most plausible intent is `type: "null"`.
    return schema.type === 'null' || schema.type === null
  },
  NUMBER(schema) {
    if ('enum' in schema) {
      return false
    }
    if (schema.type === 'integer' || schema.type === 'number') {
      return true
    }
    // Only infer NUMBER from `default` when `type` isn't declared as
    // something else; an explicit `type` always takes precedence over the
    // type of `default` (see #434).
    if (schema.type === undefined && !isCompound(schema) && typeof schema.default === 'number') {
      return true
    }
    return false
  },
  OBJECT(schema) {
    return (
      schema.type === 'object' &&
      !isPlainObject(schema.additionalProperties) &&
      !schema.allOf &&
      !schema.anyOf &&
      !schema.oneOf &&
      !schema.patternProperties &&
      !schema.properties &&
      !schema.required
    )
  },
  ONE_OF(schema) {
    return 'oneOf' in schema && !Array.isArray(schema.type) // as for ANY_OF
  },
  REFERENCE(schema) {
    return '$ref' in schema
  },
  STRING(schema) {
    if ('enum' in schema) {
      return false
    }
    if (schema.type === 'string') {
      return true
    }
    // Only infer STRING from `default` when `type` isn't declared as
    // something else; an explicit `type` always takes precedence over the
    // type of `default` (see #434).
    if (schema.type === undefined && !isCompound(schema) && typeof schema.default === 'string') {
      return true
    }
    return false
  },
  TYPED_ARRAY(schema) {
    if (schema.type && schema.type !== 'array') {
      return false
    }
    return 'items' in schema
  },
  UNION(schema) {
    return Array.isArray(schema.type)
  },
  UNNAMED_ENUM(schema) {
    if ('tsEnumNames' in schema) {
      return false
    }
    if (
      schema.type &&
      schema.type !== 'boolean' &&
      schema.type !== 'integer' &&
      schema.type !== 'number' &&
      schema.type !== 'string'
    ) {
      return false
    }
    return 'enum' in schema
  },
  UNNAMED_SCHEMA(schema) {
    // Mirrors NAMED_SCHEMA above: a schema's own `properties`/`patternProperties`
    // are a real type even without a `$id`, so they get intersected with any
    // sibling `allOf`/`anyOf`/`oneOf` instead of being silently dropped. Schemas that
    // don't otherwise match anything still fall through to the default case at
    // the bottom of `typesOfSchema`.
    return !('$id' in schema) && hasObjectShape(schema)
  },
  UNTYPED_ARRAY(schema) {
    return schema.type === 'array' && !('items' in schema)
  },
}

// (listed once: `typesOfSchema` runs on every node of a schema)
const matcherEntries = Object.entries(matchers) as Array<[SchemaType, (schema: JSONSchema) => boolean]>
