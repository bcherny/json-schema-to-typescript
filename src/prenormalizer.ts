import {DefinitionKeywords, JSONSchema, LinkedJSONSchema, ListsToJudge} from './types/JSONSchema'
import {followMoves, inDocumentPointerValue, markMoved, writtenPointerValue} from './pointer'
import {eachSchemaNode, hasType, isPlainObject, setOwn, traverse} from './utils'
import {
  EXTENDING_KEYWORDS,
  META_KEYWORDS,
  SCHEMA_LIST_KEYWORDS,
  STRUCTURAL_KEYWORDS,
  TYPE_RELEVANT_KEYWORDS,
  VALIDATION_KEYWORDS,
} from './keywords'

/**
 * Rewrites that have to happen on the raw document, before it goes to the ref-parser --
 * each rule below says why it cannot wait for the normalizer. Rules work on the plain JSON,
 * before dereferencing, and change the schema in place.
 */
type Rule = (schema: JSONSchema, document: JSONSchema) => void
const rules = new Map<string, Rule>()

/**
 * OpenAPI 3.0 `nullable: true` becomes `anyOf: [<schema>, {type: 'null'}]`, which the
 * parser already turns into `X | null` for every shape of schema (typed or untyped,
 * enum, const, allOf, array...). Keywords that describe the property or definition rather
 * than its values (or that host other schemas) stay on the outer schema. Schemas whose
 * `type` or `enum` already allow null, and schemas that constrain nothing (only such
 * keywords next to `nullable`), are left as they are. The schema is rewritten in place,
 * so every reference to it sees the union.
 *
 * `enumName` matters only to the normalizer's `nullable` rule, by which time `tsEnumNames`
 * have been inferred: a TypeScript enum (`enum` + `tsEnumNames`) cannot be an anonymous
 * union member, so it takes its `title` with it, or else is named after `enumName` (the
 * key or definition it sits under) - the name the parser would have given it in place.
 *
 * Returns the schema that moved into the `anyOf`, if any.
 */
export function normalizeNullable(schema: JSONSchema, enumName?: string): JSONSchema | undefined {
  if (schema.nullable !== true || Object.keys(schema).every(_ => _ === 'nullable' || META_KEYWORDS.has(_))) {
    return
  }
  delete schema.nullable
  if (hasType(schema, 'null') || (Array.isArray(schema.enum) && schema.enum.includes(null))) {
    return
  }
  const isNamedEnum = 'enum' in schema && 'tsEnumNames' in schema
  const inner: JSONSchema = {}
  for (const key of Object.keys(schema)) {
    if (!META_KEYWORDS.has(key) || (isNamedEnum && key === 'title')) {
      inner[key] = schema[key]
      delete schema[key]
    }
  }
  if (isNamedEnum && !inner.title && enumName) {
    inner.$id = enumName
  }
  // `readOnly` ends up in both places: it moved into the member with every other non-meta
  // keyword (where it makes an array or tuple value `readonly T[]`), and is put back on the
  // outer schema because it also describes the property (its `readonly` modifier)
  if (inner.readOnly === true) {
    schema.readOnly = true
  }
  // So do these two, which decide whether the property is optional
  if ('default' in inner) {
    schema.default = inner.default
  }
  if (typeof inner.required === 'boolean') {
    schema.required = inner.required
    delete inner.required
  }
  schema.anyOf = [inner, {type: 'null'}]
  return inner
}

/**
 * `nullable` next to a `$ref` has to be rewritten before dereferencing, while it still
 * visibly belongs to the referencing schema: the ref parser folds `$ref` siblings into a
 * copy of the target, where it would read as if the target itself were nullable (and
 * the copy would be emitted as a second, identical type). Everything else waits for the
 * normalizer's `nullable` rule, which also reaches schemas in other files, once
 * dereferencing has pulled them in.
 */
rules.set('Transform `nullable` next to a `$ref` to anyOf with null', schema => {
  if (schema.$ref) {
    makeNullable(schema)
  }
})

function makeNullable(schema: JSONSchema): void {
  const inner = normalizeNullable(schema)
  if (inner) {
    markMoved(schema, {keys: Object.keys(inner), to: 0, union: true})
  }
}

/**
 * `{type: ["string", "null"], $ref: "#/…"}`, as in Heroku's schema, where the target is a string: says
 * the same as `nullable: true`, so it becomes `Foo | null` too, rather than a copy of `Foo` with another
 * `type`. (By the specification the `null` adds nothing, because `$ref` asserts the target alongside its
 * siblings, but whoever writes it means that the value can be null.) Not next to an `enum` or a `const`,
 * which say themselves whether it can.
 */
rules.set('Transform a `type` that adds null to that of a `$ref` to anyOf with null', (schema, document) => {
  if (
    typeof schema.$ref !== 'string' ||
    schema === document ||
    !Array.isArray(schema.type) ||
    !schema.type.includes('null') ||
    ['enum', 'const', 'tsType', 'tsEnumNames'].some(_ => _ in schema)
  ) {
    return
  }
  const type = schema.type.filter(_ => _ !== 'null')
  if (!type.length || !isTypeOf(type, schema.$ref, document)) {
    return
  }
  schema.type = type
  const {description} = referencedSchema(schema.$ref, document) as JSONSchema
  if (schema.description === undefined && description !== undefined) {
    schema.description = description // (which a union with the target wouldn't print)
  }
  schema.nullable = true
  makeNullable(schema)
})

/** Draft 3's `required: true` flags the property, like an annotation; draft 4's list shapes the type */
function isRequiredFlag(schema: JSONSchema, key: string): boolean {
  return key === 'required' && typeof schema.required === 'boolean'
}

function asksForOwnType(schema: JSONSchema, key: string): boolean {
  return TYPE_RELEVANT_KEYWORDS.has(key) && !isRequiredFlag(schema, key)
}

/**
 * The ref parser replaces a `$ref` that has sibling keywords with a shallow copy of its target,
 * the siblings merged in, and a keyword both have keeps the sibling's value: `properties` next
 * to a `$ref` shadow every property of the target, `required` its required list, `oneOf` its
 * alternatives -- and the copy takes the target's `title`, for a second, different type of the
 * same name. Since draft 2019-09 `$ref` is an applicator like any other and its siblings apply
 * alongside it: `{$ref: A, properties: P}` is `{allOf: [{$ref: A}, {properties: P}]}`, the way
 * schemars, the OpenAPI 3.1 meta-schema and hand-written 2020-12 schemas spell "an A, plus
 * these" (the drafts before said to ignore such siblings, which this tool never did).
 *
 * So when a sibling adds members to the type (`EXTENDING_KEYWORDS`, or a schema for
 * the `additionalProperties` of an object, which gives it an index signature), the reference and what the
 * schema asserts beside it (`VALIDATION_KEYWORDS`: the `type: 'object'` that goes with the
 * `properties`, `unevaluatedProperties`...) become two members of an `allOf`, emitted as
 * `A & {...}`, and the target keeps its one name; a sibling `allOf` joins it rather than nest.
 * What speaks about the schema's position rather than its values -- `title` (which then names
 * the composite), `description`, `default`, `readOnly`, definitions, keys this tool does not
 * know -- stays where it is, as in the annotation-only case below. The document root is
 * included: `resolveRootRef` merges the same way. With `tsType`/`tsEnumNames`, which dictate
 * the emitted type whatever else the schema says, there is nothing to compose: the copy stays.
 * It also stays for siblings that only restate or adjust what the target says (`type` alone,
 * `enum`, `const`, `additionalProperties: false`, `minItems`, `format`...): `"a" | "b"`, a closed
 * `Foo` or a tuple reads better than an intersection saying the same. An empty `properties`,
 * `patternProperties` or `required` extends nothing (and `required: []`, merged into the copy,
 * made every property of the target optional): those are dropped.
 *
 * This and the two rules after it have to run before dereferencing, while a `$ref` can still be
 * told from its siblings.
 */
rules.set('Compose a `$ref` with the siblings that extend its target', (schema, document) => {
  if (typeof schema.$ref !== 'string' || 'tsType' in schema || 'tsEnumNames' in schema) {
    return
  }
  for (const key of ['properties', 'patternProperties', 'required'] as const) {
    const value = schema[key]
    if ((isPlainObject(value) || Array.isArray(value)) && Object.keys(value as object).length === 0) {
      delete schema[key]
    }
  }
  const siblings = Object.keys(schema).filter(key => key !== '$ref' && !isRequiredFlag(schema, key))
  if (!siblings.some(key => EXTENDING_KEYWORDS.has(key)) && !addsIndexSignature(schema, document)) {
    return
  }
  const members: JSONSchema[] = [{$ref: schema.$ref}]
  const assertions: JSONSchema = {}
  const ownMembers = Array.isArray(schema.allOf) ? schema.allOf.length : undefined
  for (const key of siblings) {
    if (key === 'allOf' && Array.isArray(schema.allOf)) {
      members.push(...schema.allOf)
      delete schema.allOf
    } else if (VALIDATION_KEYWORDS.has(key)) {
      assertions[key] = schema[key]
      delete schema[key]
    }
  }
  if (Object.keys(assertions).length) {
    members.push(assertions)
  }
  delete schema.$ref
  schema.allOf = members
  markMoved(schema, {keys: Object.keys(assertions), to: members.length - 1, ownMembers})
})

/** Whether a schema for `additionalProperties` next to a `$ref` applies: it says nothing about a string or an array */
function addsIndexSignature({$ref, additionalProperties, type}: JSONSchema, document: JSONSchema): boolean {
  return (
    isPlainObject(additionalProperties) &&
    (type === undefined || type === 'object') &&
    isTypeOf('object', $ref!, document)
  )
}

/**
 * A `type` next to a `$ref` that repeats the target's: `{type: "object", $ref: "#"}`, as Renovate's schema
 * spells every setting of its own type. Left there, it would ask for a copy of the target, under a name of
 * its own, for each such reference. Dropped, it leaves annotations at most, for the next rule. Any other
 * `type` stays, and so does that of a `readOnly` array, which can be another type (`readonly T[]`).
 *
 * Only for a target in this document: the others aren't read yet.
 */
rules.set('Drop a `type` next to a `$ref` that repeats the type of its target', (schema, document) => {
  if (
    typeof schema.$ref === 'string' &&
    schema !== document &&
    schema.type !== undefined &&
    !(schema.readOnly === true && schema.type === 'array') &&
    isTypeOf(schema.type, schema.$ref, document)
  ) {
    delete schema.type
  }
})

/** Whether `type` is the type of what `$ref` leads to, as far as that is in this document and says so */
function isTypeOf(type: NonNullable<JSONSchema['type']>, $ref: string, document: JSONSchema): boolean {
  const types = typesOf(referencedSchema($ref, document), document)
  const wanted = new Set<unknown>([type].flat())
  return types?.size === wanted.size && [...types].every(_ => wanted.has(_))
}

const OBJECT_KEYWORDS = new Set(['properties', 'patternProperties', 'additionalProperties', 'required'])

/**
 * The values that `type` would list for a schema; undefined if it doesn't say, or if that takes more than a
 * look at its `$ref`, its `allOf` and a union with null -- which is as far as the rules here rewrite schemas,
 * so the answer is the same before they get to this one and after.
 */
function typesOf(target: unknown, document: JSONSchema, visited = new Set<unknown>()): Set<unknown> | undefined {
  if (!isPlainObject(target) || visited.has(target)) {
    return undefined
  }
  visited.add(target)
  const schema = target as JSONSchema
  let types: Set<unknown> | undefined
  if (schema.type !== undefined) {
    types = new Set([schema.type].flat())
  } else if (typeof schema.$ref === 'string') {
    types = typesOf(referencedSchema(schema.$ref, document), document, visited)
  } else if (Array.isArray(schema.allOf)) {
    for (const member of schema.allOf) {
      const memberTypes = typesOf(member, document, visited)
      types = types && memberTypes ? new Set([...types].filter(_ => memberTypes.has(_))) : (types ?? memberTypes)
    }
  } else if (Array.isArray(schema.anyOf) && schema.anyOf.length === 2 && schema.anyOf[1]?.type === 'null') {
    types = typesOf(schema.anyOf[0], document, visited)
    types &&= new Set([...types, 'null'])
  } else if (
    schema.properties &&
    Object.keys(schema).every(_ => OBJECT_KEYWORDS.has(_) || !STRUCTURAL_KEYWORDS.has(_))
  ) {
    types = new Set(['object']) // here, if not in the specification: see `typesOfSchema`
  }
  return types && schema.nullable === true ? new Set([...types, 'null']) : types
}

/** What a `$ref` into this document leads to; undefined for one to another, or to a named anchor */
function referencedSchema($ref: string, document: JSONSchema): unknown {
  return $ref === '#' ? document : $ref.startsWith('#/') ? writtenPointerValue(document, $ref) : undefined
}

/**
 * The same copy is made when the siblings are only annotations -- a new object per reference;
 * and downstream, a schema's identity is its type's identity (hence a `Foo1` per documented
 * reference to `Foo`).
 *
 * So when no sibling has a say in the type (see `TYPE_RELEVANT_KEYWORDS`; that leaves
 * `description`, `examples`, `default`, `deprecated`, `readOnly`, validation keywords with no
 * TypeScript rendering, editor and vendor extensions...), the siblings stay where they are and
 * the reference moves into a one-member `allOf` -- the way draft 2019-09 reads a `$ref` with
 * siblings. The `$ref` then resolves to the target itself, the property is typed with the one
 * named type, and its `description`/`deprecated` print where the parser prints a property
 * schema's own. A `title` there labels the property: it is dropped rather than left to name a
 * one-member intersection (`type Label = Foo`), which `{title, allOf: [{$ref}]}` still does
 * for whoever wants the alias. The document root is left alone: its keywords describe the
 * type the document stands for (see `resolveRootRef`).
 */
rules.set('Keep `$ref` siblings that have no say in the type on the referencing schema', (schema, document) => {
  if (typeof schema.$ref !== 'string' || schema === document) {
    return
  }
  const siblings = Object.keys(schema).filter(key => key !== '$ref')
  if (!siblings.length || siblings.some(key => asksForOwnType(schema, key))) {
    return
  }
  delete schema.title
  if (siblings.some(key => key !== 'title')) {
    schema.allOf = [{$ref: schema.$ref}]
    delete schema.$ref
    markMoved(schema, {keys: [], to: 0})
  }
})

/**
 * `unevaluatedProperties` next to a `$ref` that no sibling extends (the composing rule above
 * took the other case, keyword and all) would be merged into a copy of the target and, through
 * the normalizer's fold into `additionalProperties`, close that copy: a second declaration of
 * the target's type under the target's name, differing in its index signature. Drop it instead,
 * while the `$ref` is still visible, so the reference resolves to the target itself and the
 * object stays open, as it was before the keyword was supported.
 */
rules.set('Drop `unevaluatedProperties` next to a `$ref`', schema => {
  if (schema.$ref) {
    delete schema.unevaluatedProperties
  }
})

/**
 * A `$ref` may stand in for a whole `allOf`, `anyOf`, `oneOf` or `prefixItems` list
 * (`allOf: {$ref: "mixins.json"}`), and a mistake may put `true`, `null` or a string there.
 * Only once dereferencing is done can what it leads to be judged (the resolver's
 * `rejectNonSchemaLists`); the document is marked so that the walk that judges it runs for the
 * documents that need it and no other. A schema object without a `$ref` is not marked: it is
 * what a property named `allOf` looks like from the `properties` map holding it (the second walk
 * visits such maps as nodes, and real schemas have such properties), and where it really sits in
 * a list's place the parser reports it, as before.
 */
rules.set('Mark a document in which a `$ref` or a non-schema stands in for a list of schemas', (schema, document) => {
  // (property reads, nothing more: this runs on every node of every document)
  for (const keyword of LIST_KEYWORDS) {
    const held = schema[keyword]
    if (held !== undefined && !Array.isArray(held) && (!isPlainObject(held) || typeof held.$ref === 'string')) {
      Object.defineProperty(document, ListsToJudge, {value: true, configurable: true})
      return
    }
  }
})
const LIST_KEYWORDS = [...SCHEMA_LIST_KEYWORDS]

rules.set('Note which of `definitions` and `$defs` a document has', (schema, document) => {
  for (const keyword of ['definitions', '$defs'] as const) {
    if (schema[keyword] !== undefined && !document[DefinitionKeywords]?.has(keyword)) {
      const value = new Set([...(document[DefinitionKeywords] ?? []), keyword])
      Object.defineProperty(document, DefinitionKeywords, {value, configurable: true})
    }
  }
})

/**
 * $RefParser can't correctly dereference a schema whose root is itself a
 * `$ref`: it leaves `$ref: "#"` behind on the root instead of resolving it,
 * which trips the parser's "Refs should have been resolved by the resolver!"
 * invariant downstream. This holds regardless of what the `$ref` ultimately
 * points at -- a plain schema (#132) or another `$ref` (#740) -- so resolve
 * the root's own `$ref` chain ourselves first, via plain in-document JSON
 * Pointer lookups, before handing the schema off to $RefParser to resolve
 * everything else (which it does correctly once the root itself isn't a
 * `$ref`). The same goes for a file loaded through a `$ref`: $RefParser copes
 * with one hop at its root, but not with a chain, nor with a JSON Pointer into a
 * file whose root is a `$ref` -- so every document gets this, not only the one
 * being compiled. Only *internal* pointers (`#/...`) are handled here, since those
 * are the only ones affected; a root `$ref` to an external file/URL is left
 * for $RefParser to resolve, as before. A boolean schema at the end of the
 * chain joins the root's `allOf` ($RefParser 11 put the boolean in the whole
 * document's place, 16 reports a missing pointer).
 */
function resolveRootRef(schema: JSONSchema): void {
  if (!isPlainObject(schema) || typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#/')) {
    return
  }

  // Pointer lookups always walk this pristine snapshot of the original top level,
  // never the live `schema` we're mutating below -- otherwise a target merged in by
  // an earlier hop could shadow a same-named container (e.g. its own nested
  // `definitions`) and cause a later hop to resolve against the wrong one.
  const documentRoot: JSONSchema = {...schema}
  // A key wins over any same-named key pulled in from a hop further down the chain,
  // starting with the root's own keys and then growing as each hop's keys are
  // claimed -- so the closest schema to the root always wins ties, matching how
  // $RefParser itself merges a `$ref` with sibling keywords everywhere else.
  const claimedKeys = new Set(Object.keys(schema).filter(key => key !== '$ref'))

  const seenPointers = new Set<string>()
  while (isPlainObject(schema) && typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    const pointer = schema.$ref
    if (seenPointers.has(pointer)) {
      break // circular root $ref; fall through to the same crash this had before this fix
    }
    seenPointers.add(pointer)

    const target = inDocumentPointerValue(documentRoot, pointer)

    if (typeof target === 'boolean') {
      joinBooleanTarget(schema, target)
      break
    }
    if (!isPlainObject(target)) {
      break // missing, or not a schema: `dereference` reports the latter, $RefParser the former
    }

    delete schema.$ref
    for (const [key, value] of Object.entries(target as Record<string, unknown>)) {
      if (key === '$ref') {
        setOwn(schema, key, value)
      } else if (!claimedKeys.has(key)) {
        setOwn(schema, key, value)
        claimedKeys.add(key)
      }
    }
  }
}

/**
 * A root cannot become the boolean schema its `$ref` leads to: keeps that as one more member of the
 * root's `allOf` instead, as a `$ref` below the root would be kept (`never` or `unknown`)
 */
export function joinBooleanTarget(root: JSONSchema, target: boolean): void {
  delete root.$ref
  setOwn(root, 'allOf', [...(Array.isArray(root.allOf) ? root.allOf : []), target])
}

/**
 * Runs the rules over one document, then resolves its root `$ref` (anything else a parser may
 * produce passes through) -- for the schema being compiled and for every file loaded for it.
 */
export function prenormalizeDocument<T>(document: T): T {
  // A document that is an array is a list of schemas, for an `allOf: {$ref: "list.json"}`, or of plain
  // values, which have nothing to rewrite
  if (isPlainObject(document) || Array.isArray(document)) {
    // Every rule per node, wherever the ref parser will look for a `$ref`: `traverse` knows where
    // subschemas live (a raw document is fine despite its parameter type) but not positions this
    // tool has no keyword for, such as OpenAPI's `components/schemas/Pet/properties/owner`;
    // `eachSchemaNode` reaches those, and skips only what sits under an instance-data keyword --
    // or a property that happens to be named like one, hence both walks. The rules are
    // idempotent, and see the subschemas they create.
    const apply = (schema: JSONSchema) => rules.forEach(rule => rule(schema, document as JSONSchema))
    for (const schema of Array.isArray(document) ? document.filter(isPlainObject) : [document]) {
      // (`null` counts as seen: one can be in data that only looks like a schema, such as an `enum`'s
      // values in a file of their own. In an actual schema it's an error, which later phases raise.)
      traverse(schema as LinkedJSONSchema, apply, new Set([null as unknown as LinkedJSONSchema]), null, null, true)
    }
    eachSchemaNode(document, apply)
    followMoves([{root: document}])
    resolveRootRef(document as JSONSchema)
  }
  return document
}

/** The entry point for the schema being compiled: the same rewrites as a loaded file gets */
export function prenormalize(schema: JSONSchema): void {
  prenormalizeDocument(schema)
}
