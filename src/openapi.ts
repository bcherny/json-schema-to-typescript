import {ANNOTATION_KEYWORDS, JSON_DATA_KEYWORDS, NAME_MAPS} from './keywords'
import {decodeSegment} from './pointer'
import type {Links, PointerOf} from './references'
import {quote} from './syntax'
import type {Style} from './layout'
import {Api, ApiMark, JSONSchema} from './types/JSONSchema'
import {hasOwn, isPlainObject, setOwn} from './utils'

/*
 * OpenAPI documents: https://spec.openapis.org/oas/v3.2.0.html, and the same for v3.0.4 and v3.1.1.
 *
 * `describeApi` makes one schema of a document, whose types say what each path, operation and component is. So all the
 * other phases need to know next to nothing about OpenAPI. The types have the shape that openapi-typescript 7 gives
 * them, since openapi-fetch and other libraries read that:
 *
 *   paths["/pets/{id}"]["get"]               what the operation takes and returns
 *   operations["getPet"]                     the same, by its operationId
 *   components["schemas"]["Pet"]             a schema, which is also exported as `Pet`
 */

/** Something in an OpenAPI document that isn't a schema */
type Node = Record<string, unknown>

export function isOpenAPI(document: unknown): boolean {
  if (!isPlainObject(document)) {
    return false
  }
  const {openapi, info} = document as Node
  // (an unquoted `openapi: 3.0` is the number 3 in YAML)
  return (
    /^3(\.\d|$)/.test(['string', 'number'].includes(typeof openapi) ? String(openapi) : '') &&
    isPlainObject(info) &&
    ['paths', 'components', 'webhooks'].some(_ => isPlainObject((document as Node)[_])) &&
    // (somebody who adds these wants the types of those: our docs once said to)
    !['$defs', '$ref', 'definitions', 'properties', 'type'].some(_ => hasOwn(document as object, _))
  )
}

////////////////////////////////////////////     where the schemas are

/** What there can be in a document, by the name that the specification has for it */
export type ApiKind = `openapi:${string}`

/** What is in each kind, by key; `*` is for all other keys. What isn't listed holds no schemas */
const KINDS: Record<ApiKind, Record<string, ApiKind | 'map' | 'schema'>> = {
  'openapi:document': {
    components: 'openapi:components',
    paths: 'openapi:pathItems',
    webhooks: 'openapi:pathItems',
  },
  'openapi:components': {
    callbacks: 'openapi:callbacks',
    headers: 'openapi:parameters',
    mediaTypes: 'openapi:content', // 3.2
    parameters: 'openapi:parameters',
    pathItems: 'openapi:pathItems', // 3.1
    requestBodies: 'openapi:bodies',
    responses: 'openapi:bodies',
    schemas: 'map',
  },
  'openapi:pathItems': {'*': 'openapi:pathItem'},
  'openapi:pathItem': {
    additionalOperations: 'openapi:operations', // 3.2
    parameters: 'openapi:parameters',
    servers: 'openapi:data',
    '*': 'openapi:operation',
  },
  'openapi:operations': {'*': 'openapi:operation'},
  'openapi:operation': {
    callbacks: 'openapi:callbacks',
    parameters: 'openapi:parameters',
    requestBody: 'openapi:body',
    responses: 'openapi:bodies',
  },
  'openapi:callbacks': {'*': 'openapi:pathItems'},
  /** (a list of parameters is one of these, as is a map of them) */
  'openapi:parameters': {'*': 'openapi:parameter'},
  /** Or a header, which has the same in it */
  'openapi:parameter': {content: 'openapi:content', schema: 'schema'},
  'openapi:bodies': {'*': 'openapi:body'},
  /** A request body or a response */
  'openapi:body': {content: 'openapi:content', headers: 'openapi:parameters'},
  'openapi:content': {'*': 'openapi:media'},
  'openapi:media': {itemSchema: 'schema', schema: 'schema'},
  'openapi:data': {},
}

export function isApiKind(kind: string | undefined): kind is ApiKind {
  return kind !== undefined && kind.startsWith('openapi:')
}

/** What the value of `key` is, in something of this kind. Undefined for what has no schemas in it, such as an example */
export function kindIn(kind: ApiKind, key: string): ApiKind | 'map' | 'schema' | undefined {
  const kinds = KINDS[kind]
  if (hasOwn(kinds, key) && key !== '*') {
    return kinds[key]
  }
  // (a component can have any name)
  return key.startsWith('x-') && ['openapi:pathItem', 'openapi:pathItems'].includes(kind) ? undefined : kinds['*']
}

////////////////////////////////////////////     what the schemas say

/**
 * The name of a schema in an OpenAPI document is its key in `components.schemas`, whatever its `title` or `$id`. Many
 * tools write a title for every property, such as `Pet Name`, which is no name for a type.
 */
export function useTitlesAsComments(schema: JSONSchema, key: string | undefined): void {
  delete schema.$id // (references to it are linked)
  if (typeof schema.id === 'string') {
    delete schema.id
  }
  const {title, description} = schema
  if (title === undefined) {
    return
  }
  delete schema.title
  const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()
  if (typeof title !== 'string' || !title.trim() || lettersOf(title) === lettersOf(key ?? '')) {
    return
  }
  if (description === undefined) {
    schema.description = title
  } else if (typeof description === 'string' && !lettersOf(description).startsWith(lettersOf(title))) {
    schema.description = `${title}\n\n${description}`
  }
}

/**
 * Many tools write `{type: 'object', properties: {}}` for an object that they know no properties of. That means the same
 * as `{type: 'object'}`, but a list of properties, also an empty one, would close the object to all others.
 */
export function dropEmptyProperties(schema: JSONSchema): void {
  if (!isPlainObject(schema.properties) || Object.keys(schema.properties!).length) {
    return
  }
  if (schema.type !== undefined || ['$ref', 'allOf', 'anyOf', 'oneOf'].some(_ => hasOwn(schema, _))) {
    delete schema.properties
  } else if (Object.keys(schema).every(_ => _ === 'properties' || (_ !== 'default' && isDescribing(_)))) {
    // (the empty list says that it is for objects. A `type` would rule out the text or the list that an `allOf` adds it to)
    schema.additionalProperties = true
  }
}

/**
 * A `discriminator` names a property whose value says which of several schemas applies. So the property gets that value
 * in each of those schemas, which lets TypeScript narrow their union:
 * https://spec.openapis.org/oas/v3.2.0.html#discriminator-object
 *
 * @param nodeAt what a reference would lead to, if it were in `from`
 * @param keep is called with each schema before it is changed
 */
export function readDiscriminators(
  document: unknown,
  links: Links,
  nodeAt: ($ref: string, from: object) => unknown,
  keep: (schema: object) => void,
): void {
  const schemas = resolvedIn(componentsOf(document as Node, links), 'schemas', links)
  const names = new Map<unknown, string>()
  const linkOf = (node: unknown) => (isPlainObject(node) ? links.get((node as Node).$ref as string) : undefined)
  /** What it is another name for, whatever it says about that */
  const follow = (node: unknown): unknown => {
    for (let hops = 0; hops < 100 && linkOf(node)?.target; hops++) {
      if (!Object.keys(node as object).every(isDescribing)) {
        break
      }
      node = linkOf(node)!.target!.node
    }
    return node
  }
  /** The schema that a member of a list stands for, whatever it adds to that */
  const targetOf = (member: unknown): unknown => follow(linkOf(member)?.target ? linkOf(member)!.target!.node : member)
  // (a file is named after the one that refers to it, and not after another name for that)
  const direct = (_: string) =>
    (Object.keys(Object(schemas[_])).every(isDescribing) && linkOf(schemas[_])?.target?.node) || schemas[_]
  for (const nodeOf of [(_: string) => schemas[_], direct, (_: string) => follow(schemas[_])]) {
    Object.keys(schemas).forEach(_ => names.has(nodeOf(_)) || names.set(nodeOf(_), _))
  }

  /** The schemas that have each one in their `allOf` */
  const heirs = new Map<unknown, Set<Node>>()
  const unions: {node: Node; discriminator: Node}[] = []
  const seen = new Set<unknown>()
  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null || seen.has(node)) {
      return
    }
    seen.add(node)
    const {allOf, discriminator} = node as Node
    if (Array.isArray(allOf)) {
      for (const member of allOf) {
        const parent = targetOf(member)
        if (linkOf(member)?.target) {
          heirs.set(parent, (heirs.get(parent) ?? new Set()).add(node as Node))
        }
      }
    }
    // (since 3.1, one can also extend a schema with more beside a `$ref`)
    if (linkOf(node)?.target && follow(node) === node) {
      heirs.set(targetOf(node), (heirs.get(targetOf(node)) ?? new Set()).add(node as Node))
    }
    if (isPlainObject(discriminator) && typeof (discriminator as Node).propertyName === 'string') {
      unions.push({node: node as Node, discriminator: discriminator as Node})
    }
    Object.values(node).forEach(visit)
    visit(linkOf(node)?.target?.node)
  }
  visit(document)
  leaveOutHeirs(heirs, targetOf, keep)
  if (!unions.length) {
    return
  }

  interface Known {
    values: Set<string>
    isRequired: boolean
    /** Whether a `mapping` has it */
    isMapped: boolean
    /** The other schemas in the same unions */
    others: Set<unknown>
  }
  /** For each property, the schemas with the values that say that they apply */
  const values = new Map<string, Map<Node, Known>>()
  for (const {node, discriminator} of unions) {
    const property = discriminator.propertyName as string
    const ofProperty = values.get(property) ?? new Map<Node, Known>()
    values.set(property, ofProperty)
    const lists = [node.oneOf, node.anyOf].filter(Array.isArray)
    const members = lists.flat().filter(_ => linkOf(_)?.target) // (without the inline ones, which it isn't for)
    /** With the references to each */
    const targets = new Map<unknown, string[]>()
    members.forEach(_ => targets.set(targetOf(_), [...(targets.get(targetOf(_)) ?? []), linkOf(_)!.$ref]))
    const addHeirs = (parent: unknown) =>
      heirs.get(parent)?.forEach(_ => {
        if (!targets.has(_)) {
          targets.set(_, [])
          addHeirs(_)
        }
      })
    if (!lists.length) {
      addHeirs(node)
    }
    const meaningOf = (value: unknown) =>
      typeof value !== 'string'
        ? undefined
        : // (many documents that were split have what was right in the whole)
          follow(hasOwn(schemas, value) ? schemas[value] : (nodeAt(value, node) ?? nodeAt(value, document as object)))
    const mapping = Object.entries(nodeIn(discriminator, 'mapping')).map(([_, $ref]) => ({
      value: _,
      $ref,
      target: meaningOf($ref),
    }))
    // (one that leads to a file that nothing else does may be for any of them)
    const isAnyUnknown = mapping.some(_ => _.target === undefined && !String(_.$ref).startsWith('#'))
    const defaultTarget = meaningOf(discriminator.defaultMapping)
    for (const [target, $refs] of targets) {
      // (what is left for this one can have any value, or none)
      if (!isPlainObject(target) || target === defaultTarget) {
        continue
      }
      const inMapping = mapping.filter(_ => _.target === target).map(_ => _.value)
      // (documents converted from Azure's OpenAPI 2 have no `mapping`, but say the value in the schema that it is for:
      // https://github.com/Azure/autorest/blob/main/docs/extensions/readme.md#x-ms-discriminator-value)
      const said = (target as Node)['x-ms-discriminator-value']
      const mapped = inMapping.length || typeof said !== 'string' ? inMapping : [said]
      // (a schema can have several names, and then it is the one in the reference)
      const nameBy = ($ref: string) => {
        const [, key] = /#\/components\/schemas\/([^/]+)$/.exec($ref) ?? []
        return key === undefined ? (names.get(target) ?? nameIn($ref)) : decodeSegment(key)
      }
      const own = mapped.length
        ? mapped
        : isAnyUnknown
          ? []
          : ($refs.length ? $refs : ['']).flatMap(_ => nameBy(_) ?? [])
      if (own.length) {
        const known = ofProperty.get(target as Node) ?? {
          values: new Set(),
          isRequired: true,
          isMapped: false,
          others: new Set(),
        }
        own.forEach(_ => known.values.add(_))
        known.isMapped ||= mapped.length > 0
        targets.forEach((_, other) => known.others.add(other))
        known.isRequired &&= discriminator.defaultMapping === undefined
        ofProperty.set(target as Node, known)
      }
    }
  }
  for (const [property, ofProperty] of values) {
    const allOf = (node: Node, passed = new Set<Node>()): string[] => {
      if (passed.has(node)) {
        return []
      }
      passed.add(node)
      // (what extends it, with a value of its own, is one of it too)
      return [...(ofProperty.get(node)?.values ?? []), ...[...(heirs.get(node) ?? [])].flatMap(_ => allOf(_, passed))]
    }
    const all = [...ofProperty].map(([node, {isRequired, isMapped, others}]) => {
      const taken = new Set([...others].flatMap(_ => allOf(_ as Node)))
      return {node, values: [...new Set(allOf(node))], taken, isRequired, isMapped}
    })
    // (first those that have the property themselves, as others are made of them)
    const isOwn = ({node}: {node: Node}) => hasOwn(nodeIn(node, 'properties'), property)
    for (const {node, values, taken, isRequired, isMapped} of [...all.filter(isOwn), ...all.filter(_ => !isOwn(_))]) {
      keep(node)
      setDiscriminator(node, property, values, taken, isRequired, isMapped, follow)
    }
  }
}

/**
 * A schema that lists what extends it would be an alias of what is an alias of it: `Pet` with `oneOf: [Cat]`, and `Cat`
 * with `allOf: [Pet, ...]`. What `Cat` has from it is the rest.
 *
 * @param heirs the schemas that have each one in their `allOf`
 */
function leaveOutHeirs(
  heirs: ReadonlyMap<unknown, Set<Node>>,
  targetOf: (member: unknown) => unknown,
  keep: (schema: object) => void,
): void {
  const isOrHasHeirIn = (node: Node, listed: ReadonlySet<unknown>, passed = new Set<Node>()): boolean => {
    if (passed.has(node)) {
      return false
    }
    passed.add(node)
    return listed.has(node) || [...(heirs.get(node) ?? [])].some(_ => isOrHasHeirIn(_, listed, passed))
  }
  const copies: {copy: Node; parent: Node}[] = []
  for (const [parent, children] of heirs) {
    if (!isPlainObject(parent)) {
      continue
    }
    const lists = ['oneOf', 'anyOf'].flatMap(key => {
      const list = (parent as Node)[key]
      return Array.isArray(list) ? [{key, listed: new Set(list.map(targetOf))}] : []
    })
    for (const child of lists.length ? children : []) {
      const left = lists.filter(({listed}) => isOrHasHeirIn(child, listed)).map(_ => _.key)
      if (!left.length) {
        continue
      }
      const isLeft = (key: string) =>
        key === 'discriminator' || (key !== '$ref' && isDescribing(key)) || left.includes(key)
      const copy = Object.fromEntries(Object.entries(parent as Node).filter(([_]) => !isLeft(_)))
      copies.push({copy, parent: parent as Node})
      keep(child)
      if (typeof child.$ref === 'string' && targetOf(child) === parent) {
        child.allOf = [{$ref: child.$ref}, ...(Array.isArray(child.allOf) ? child.allOf : [])]
        delete child.$ref
      }
      const hasMore = Object.keys(copy).some(_ => _ !== 'type')
      const members = (child.allOf as Node[]).flatMap(_ => {
        if (targetOf(_) !== parent) {
          return [_]
        }
        const beside = Object.fromEntries(Object.entries(_).filter(([_]) => !isDescribing(_)))
        return [...(hasMore ? [copy] : []), ...(Object.keys(beside).length ? [beside] : [])]
      })
      child.allOf = members.length ? members : [copy]
    }
  }
  // (a parent can have one of its own, whose list was left out since)
  copies.forEach(({copy, parent}) => hasOwn(copy, 'allOf') && (copy.allOf = parent.allOf))
}

/**
 * For `removeOptionalIfDefaultExists`: a `default` in what a property only refers to says nothing about whether the
 * property is there
 */
export function dropSharedDefaults(links: Links, pointerOf: PointerOf): void {
  for (const {kind, target} of links.values()) {
    // (what is a property itself keeps its own, see `markSharedDefaults`)
    if (
      kind === 'schema' &&
      isPlainObject(target?.node) &&
      pointerOf(target!.node as object)?.slice(-2)[0] !== 'properties'
    ) {
      delete (target!.node as Node).default
    }
  }
}

/** The same for what refers to another property, whose `default` is that one's own */
export function markSharedDefaults(schema: JSONSchema): void {
  const properties = nodeIn(schema as Node, 'properties')
  const shared = Object.keys(properties).filter(_ => {
    const property = properties[_]
    return isPlainObject(property) && hasOwn(property as Node, '$ref') && !hasOwn(property as Node, 'default')
  })
  if (shared.length) {
    setMark(schema, {...schema[Api], withoutDefault: new Set(shared)})
  }
}

/** The dialect of the schemas in a document: https://spec.openapis.org/oas/v3.2.0.html#schema-object */
export function dialectOf(document: unknown): string {
  const {jsonSchemaDialect} = document as Node
  return typeof jsonSchemaDialect === 'string' ? jsonSchemaDialect : 'https://spec.openapis.org/oas/3.1/dialect/base'
}

/** Whether a schema with this and a `$ref` is still another name for what that leads to */
export function isDescribing(key: string): boolean {
  return key === '$ref' || key === 'nullable' || key.startsWith('x-') || isAnnotation(key)
}

/** `Cat` for `./schemas/Cat.yaml` and `pets.yaml#/Cat` */
function nameIn($ref: string): string | undefined {
  return /([^/#]+?)(?:\.(?:json|ya?ml))?$/i.exec($ref)?.[1]
}

/**
 * @param taken the values of all the schemas. What a schema itself says is left as it is, but for those of others
 * @param follow what a reference leads to
 */
function setDiscriminator(
  schema: Node,
  key: string,
  values: readonly string[],
  taken: ReadonlySet<unknown>,
  isRequired: boolean,
  isMapped: boolean,
  follow: (node: unknown) => unknown,
): void {
  const properties = nodeIn(schema, 'properties')
  if (hasOwn(properties, key)) {
    const property = isPlainObject(properties[key]) ? (properties[key] as Node) : {}
    const listed = valuesOf(property, follow)
    const mapped = isMapped && listed ? listed.filter(_ => values.includes(_ as string)) : []
    const left = listed ? listed.filter(_ => values.includes(_ as string) || !taken.has(_)) : values
    const both = mapped.length ? mapped : left
    if (canBeText(property, follow) && both.length && both.length !== listed?.length) {
      const texts = Object.entries(property).filter(([_]) => isAnnotation(_))
      schema.properties = {...properties}
      setOwn(schema.properties as object, key, {
        ...Object.fromEntries(texts),
        ...(both.every(_ => typeof _ === 'string') && {type: 'string'}),
        enum: both,
      })
    }
    if (isRequired) {
      const required = Array.isArray(schema.required) ? schema.required : []
      schema.required = [...new Set([...required, key])]
    }
  } else if (!Array.isArray(schema.oneOf) && !Array.isArray(schema.anyOf)) {
    const lists = listsFor(schema, key, follow)
    const both = values.filter(_ => lists.every(list => list.includes(_)))
    if (!isTextIn(schema, key, follow)) {
      // (as for a property of its own)
      if (isRequired && Array.isArray(schema.allOf)) {
        schema.allOf = [...schema.allOf, {type: 'object', required: [key]}]
      }
      return
    }
    if (!both.length || lists.some(list => list.length <= both.length)) {
      return // (what it extends says more than its name does)
    }
    const own = {type: 'object', properties: {}, ...(isRequired && {required: [key]})}
    setOwn(own.properties, key, {type: 'string', enum: both})
    if (Array.isArray(schema.allOf)) {
      schema.allOf = [...schema.allOf, own]
    } else if (isRequired && isPlainObject(schema.properties)) {
      schema.properties = {...(schema.properties as Node), ...own.properties}
      schema.required = [...(Array.isArray(schema.required) ? schema.required : []), key]
    }
  }
}

/** Whether a schema allows strings, also according to what it is made of */
function canBeText(
  schema: unknown,
  follow: (node: unknown) => unknown,
  passed: ReadonlySet<unknown> = new Set(),
): boolean {
  const node = followedIn(schema as Node, follow)
  if (passed.has(node)) {
    return true
  }
  const isText = (_: unknown) => canBeText(_, follow, new Set([...passed, node]))
  const {type, allOf, oneOf, anyOf} = node
  // (without anything else that says what it is, these make it an object or a list. Tools also write empty ones, which
  // say nothing)
  const others = ['$ref', 'allOf', 'oneOf', 'anyOf', 'enum', 'const']
  const shapes = ['properties', 'patternProperties', 'additionalProperties', 'items', 'prefixItems']
  const allowsText =
    type === undefined
      ? others.some(_ => hasOwn(node, _)) || !shapes.some(_ => Object.keys(node[_] ?? {}).length)
      : [type].flat().includes('string')
  return (
    allowsText &&
    [...(Array.isArray(allOf) ? allOf : []), ...targetsOf(node, follow)].every(isText) &&
    [oneOf, anyOf].every(_ => !Array.isArray(_) || !_.length || _.some(isText))
  )
}

/** Whether a property can be a string according to all that a schema extends */
function isTextIn(
  schema: Node,
  key: string,
  follow: (node: unknown) => unknown,
  passed: Set<Node> = new Set(),
): boolean {
  if (passed.has(schema)) {
    return true
  }
  passed.add(schema)
  const properties = nodeIn(schema, 'properties')
  const members = Array.isArray(schema.allOf) ? schema.allOf : []
  return (
    (!hasOwn(properties, key) || canBeText(properties[key], follow)) &&
    [...members, ...targetsOf(schema, follow)].every(_ => isTextIn(followedIn(_, follow), key, follow, passed))
  )
}

/** What the `$ref` of a schema that has more beside it leads to, if it leads anywhere */
function targetsOf({$ref}: Node, follow: (node: unknown) => unknown): Node[] {
  const link = {$ref}
  const target = typeof $ref === 'string' ? follow(link) : link
  return target !== link && isPlainObject(target) ? [target as Node] : []
}

function followedIn(node: Node, follow: (node: unknown) => unknown): Node {
  const target = follow(node)
  return isPlainObject(target) ? (target as Node) : {}
}

/** The values that a schema lists, if it does, also in what it is made of */
function valuesOf(
  schema: unknown,
  follow: (node: unknown) => unknown,
  passed: ReadonlySet<unknown> = new Set(),
): unknown[] | undefined {
  const node = followedIn(schema as Node, follow)
  if (passed.has(node)) {
    return undefined
  }
  const listsOf = (key: string) =>
    Array.isArray(node[key]) ? (node[key] as unknown[]).map(_ => valuesOf(_, follow, new Set([...passed, node]))) : []
  if (hasOwn(node, 'const') || Array.isArray(node.enum)) {
    return hasOwn(node, 'const') ? [node.const] : (node.enum as unknown[])
  }
  if (node.type === 'null') {
    return [null]
  }
  for (const lists of [listsOf('oneOf'), listsOf('anyOf')]) {
    if (lists.length && lists.every(_ => _ !== undefined)) {
      return [...new Set(lists.flat())]
    }
  }
  return (
    listsOf('allOf').find(_ => _ !== undefined) ??
    targetsOf(node, follow).map(_ => valuesOf(_, follow, new Set([...passed, node])))[0]
  )
}

/** The values that this schema and those that it is made of leave for a property, if they list any */
function listsFor(
  schema: Node,
  key: string,
  follow: (node: unknown) => unknown,
  passed = new Set<Node>(),
): unknown[][] {
  if (passed.has(schema)) {
    return []
  }
  passed.add(schema)
  const properties = nodeIn(schema, 'properties')
  const list = hasOwn(properties, key) ? valuesOf(properties[key], follow) : undefined
  const members = [...(Array.isArray(schema.allOf) ? schema.allOf : []), ...targetsOf(schema, follow)]
  // (one of several has a value of one of those)
  const unions = [schema.oneOf, schema.anyOf].filter(Array.isArray).flatMap(union => {
    const lists = union.map(_ => listsFor(followedIn(_, follow), key, follow, new Set(passed))[0])
    return lists.length && lists.every(_ => _ !== undefined) ? [lists.flat()] : []
  })
  return [
    ...(list ? [list] : []),
    ...unions,
    ...members.flatMap(_ => listsFor(followedIn(_, follow), key, follow, passed)),
  ]
}

////////////////////////////////////////////     what the types say

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']

/** Headers that the specification says to ignore as parameters, as something else in the document describes them */
const IGNORED_HEADERS = new Set(['accept', 'authorization', 'content-type'])

/** `application/json`, `application/problem+json; charset=utf-8`... */
const JSON_TYPE = /^application\/(?:[^;\s]+\+)?json\s*(?:;|$)/i

const NEVER: () => JSONSchema = () => ({tsType: 'never'})
const NOTHING: () => JSONSchema = () => ({type: 'object', additionalProperties: NEVER()})

/**
 * One schema for all of a document, whose references are linked. The schemas in it are those of the document, and not
 * copies, so the references in and to them stay right.
 */
export function describeApi(
  document: unknown,
  links: Links,
  style: Partial<Style>,
  /** Whether a property that has a `default` is always there, but for in what one sends */
  isDefaultRequired: boolean,
): JSONSchema {
  return new ApiReader(document as Node, links, style as Style, isDefaultRequired).describe()
}

/** A request or response body: which one it is, the schema for it, and the keys that lead to its type in `operations` */
export interface Body {
  name: string
  schema: unknown
  keys: string[]
}

/** The JSON bodies of the operations that have a type in `operations`, for the validators */
export function bodiesOf(document: unknown, links: Links): Body[] {
  return new ApiReader(document as Node, links, {} as Style, false).bodies()
}

class ApiReader {
  private readonly operations: Record<string, JSONSchema> = {}
  /** Those with their `operationId` */
  private readonly operationNodes = new Map<Node, string>()
  /** The operations that have a type in `operations`, by what they are in the document */
  private readonly operationNames = new Map<unknown, string>()
  /** How to refer to the types of what others refer to: `components["responses"]["Error"]` */
  private readonly names = new Map<unknown, string>()
  /** What each of those has from its path */
  private readonly sharedParameters = new Map<unknown, Map<string, Node>>()
  private readonly componentSchemas = new Set<unknown>()
  /** The copies that `asSent` made */
  private readonly sent = new Map<object, unknown>()
  /** What is being read, which may lead back to itself */
  private readonly reading = new Set<unknown>()

  constructor(
    private readonly document: Node,
    private readonly links: Links,
    private readonly style: Style,
    private readonly isDefaultRequired: boolean,
  ) {}

  describe(): JSONSchema {
    const {document} = this
    const components = componentsOf(document, this.links)
    for (const section of ['responses', 'parameters', 'requestBodies', 'headers', 'pathItems', 'callbacks']) {
      this.nameAll(this.in(components, section), `components${this.at(section)}`)
    }
    this.nameAll(withoutExtensions(this.in(document, 'paths')), 'paths')

    const schemas = this.in(components, 'schemas')
    Object.values(schemas).forEach(_ => this.componentSchemas.add(_))
    const sections: Record<string, JSONSchema> = {
      schemas: object(mapValues(schemas, _ => _ as JSONSchema)),
      responses: this.section(components.responses, _ => this.response(_)),
      parameters: this.section(components.parameters, _ => this.parameter(_)),
      requestBodies: this.section(components.requestBodies, _ => this.requestBody(_)),
      headers: this.section(components.headers, _ => this.parameter(_, false)),
      pathItems: this.section(components.pathItems, _ => this.pathItem(_)),
      ...(isPlainObject(components.callbacks) && {
        callbacks: this.section(components.callbacks, _ => this.callback(_)),
      }),
    }
    const isEmpty = (_: JSONSchema) => !Object.keys(_.properties ?? {}).length
    for (const key of Object.keys(sections)) {
      if (isEmpty(sections[key])) {
        sections[key] = NEVER()
      }
    }
    const paths = object(this.pathItems(document.paths))
    const webhooks = object(this.pathItems(document.webhooks))
    const wrappers = {
      webhooks,
      components: object(
        sections,
        Object.keys(sections).filter(_ => sections[_].tsType === undefined),
      ),
      $defs: object({}),
      operations: object(this.operations),
    }
    const definitions: Record<string, unknown> = {}
    // (no component can be called that)
    for (const [name, schema] of Object.entries(wrappers)) {
      definitions[`openapi:${name}`] = named(name, isEmpty(schema) ? NOTHING() : schema)
    }
    Object.keys(schemas).forEach(_ => setOwn(definitions, _, schemas[_]))
    return {definitions, ...named('paths', isEmpty(paths) ? NOTHING() : paths)} as JSONSchema
  }

  bodies(): Body[] {
    this.describe()
    return [...this.operationNodes].flatMap(([operation, id]) => {
      const {requestBody, responses} = operation
      const read = (body: unknown, name: string, keys: string[]): Body[] =>
        !isPlainObject(body)
          ? []
          : Object.entries(this.in(this.follow(body as Node).target, 'content')).flatMap(([type, media]) => {
              const {schema} = isPlainObject(media) ? this.follow(media as Node).target : ({} as Node)
              return JSON_TYPE.test(type) && isPresent(schema)
                ? [{name, schema, keys: [id, ...keys, 'content', type]}]
                : []
            })
      return [
        ...read(requestBody, `request body of ${id}`, ['requestBody']),
        ...Object.entries(withoutExtensions(resolved(responses, this.links))).flatMap(([status, _]) =>
          read(_, `${status} response of ${id}`, ['responses', status]),
        ),
      ]
    })
  }

  private nameAll(map: Node, prefix: string): void {
    for (const [key, value] of Object.entries(map)) {
      if (isPlainObject(value) && !this.isReference(value) && !this.names.has(value)) {
        this.names.set(value, prefix + this.at(key))
      }
    }
  }

  private in(node: Node, key: string): Node {
    return resolvedIn(node, key, this.links)
  }

  /** `["key"]`, in the project's quotes */
  private at(key: string): string {
    return `[${quote(key, this.style)}]`
  }

  private section(map: unknown, read: (_: Node) => JSONSchema): JSONSchema {
    return object(this.map(map, _ => this.read(_, read, true)))
  }

  /** (without what isn't an object, which would be a mistake) */
  private map(map: unknown, read: (value: Node, key: string) => JSONSchema): Record<string, JSONSchema> {
    map = resolved(map, this.links)
    const entries = Object.entries(isPlainObject(map) ? (map as Node) : {})
    const result: Record<string, JSONSchema> = {}
    for (const [key, value] of entries) {
      if (isPlainObject(value)) {
        setOwn(result, key, read(value as Node, key))
      }
    }
    return result
  }

  private isReference(node: unknown): boolean {
    return typeof (node as Node).$ref === 'string'
  }

  /** What a reference leads to, if `node` is one. In 3.1, a `summary` and `description` beside it replace those of its target */
  private follow(node: Node): {target: Node; beside: Node} {
    const beside: Node = {}
    const passed = new Set<unknown>()
    while (this.isReference(node)) {
      const link = this.links.get(node.$ref as string)
      if (link?.error) {
        throw link.error
      }
      const {$ref: _, ...rest} = node
      Object.keys(rest).forEach(_ => hasOwn(beside, _) || setOwn(beside, _, rest[_]))
      passed.add(node)
      node = link?.target?.node as Node
      if (!isPlainObject(node) || passed.has(node)) {
        return {target: {}, beside}
      }
    }
    return {target: node, beside}
  }

  /** What is there, with `read`, or the name of what a reference leads to. `isDeclaration` if this is where it has that name */
  private read(node: Node, read: (_: Node) => JSONSchema, isDeclaration = false): JSONSchema {
    const {target, beside} = this.follow(node)
    const name = isDeclaration && target === node ? undefined : this.names.get(target)
    if (name !== undefined) {
      return describe(typeCalled(name), {...target, ...beside})
    }
    if (this.reading.has(target)) {
      return {} // (in circles, and with no name to refer to)
    }
    this.reading.add(target)
    const schema = describe(read(target), {...target, ...beside})
    this.reading.delete(target)
    return schema
  }

  private pathItems(map: unknown): Record<string, JSONSchema> {
    return this.map(withoutExtensions(resolved(map, this.links)), _ => {
      const {target, beside} = this.follow(_)
      // A path item can have more beside a `$ref`
      return Object.keys(beside).some(_ => kindIn('openapi:pathItem', _) !== 'openapi:data' && !DESCRIPTIVE.has(_))
        ? this.pathItem({...target, ...beside})
        : withoutDescription(this.read(_, _ => this.pathItem(_), true))
    })
  }

  private pathItem(item: Node): JSONSchema {
    const parameters = this.parametersIn(item)
    const properties: Record<string, JSONSchema> = {parameters: this.parameters(parameters)}
    const required = ['parameters']
    const add = (method: string, value: unknown) => {
      if (isPlainObject(value)) {
        setOwn(properties, method, this.operation(this.follow(value as Node).target, parameters))
        required.push(method)
      }
    }
    for (const method of METHODS) {
      properties[method] = NEVER()
      add(method, item[method])
    }
    // Both new in 3.2: https://spec.openapis.org/oas/v3.2.0.html#path-item-object
    add('query', item.query)
    Object.entries(this.in(item, 'additionalOperations')).forEach(([method, value]) => add(method, value))
    return object(properties, required)
  }

  private operation(operation: Node, shared: Map<string, Node>): JSONSchema {
    const {operationId} = operation
    const known = this.operationNames.get(operation)
    // (paths can share an operation, with a `$ref` or in YAML, and have other parameters)
    if (known !== undefined && isSameMap(shared, this.sharedParameters.get(operation)!)) {
      return describe(typeCalled(known), operation)
    }
    // (two that share an id are a mistake, but one that many documents have)
    if (typeof operationId !== 'string' || hasOwn(this.operations, operationId)) {
      if (this.reading.has(operation)) {
        return {}
      }
      this.reading.add(operation)
      const schema = describe(this.describeOperation(operation, shared), operation)
      this.reading.delete(operation)
      return schema
    }
    const name = `operations${this.at(operationId)}`
    this.operationNames.set(operation, name)
    this.operationNodes.set(operation, operationId)
    this.sharedParameters.set(operation, shared)
    setOwn(this.operations, operationId, {}) // (its place in the list)
    setOwn(this.operations, operationId, this.describeOperation(operation, shared))
    return describe(typeCalled(name), operation)
  }

  private describeOperation(operation: Node, shared: Map<string, Node>): JSONSchema {
    const parameters = this.parametersIn(operation, shared)
    const {requestBody} = operation
    const hasBody = isPlainObject(requestBody)
    const responses = this.map(withoutExtensions(resolved(operation.responses, this.links)), _ =>
      this.read(_, _ => this.response(_)),
    )
    const required = ['parameters', 'responses']
    const properties: Record<string, JSONSchema> = {
      parameters: this.parameters(parameters),
      requestBody: hasBody ? this.read(requestBody as Node, _ => this.requestBody(_)) : NEVER(),
      responses: object(responses, undefined, {hasNumericKeys: true}),
    }
    if (hasBody && this.follow(requestBody as Node).target.required === true) {
      required.push('requestBody')
    }
    if (isPlainObject(operation.callbacks)) {
      properties.callbacks = object(this.map(operation.callbacks, _ => this.read(_, _ => this.callback(_))))
      required.push('callbacks')
    }
    return object(properties, required)
  }

  private callback(callback: Node): JSONSchema {
    return object(this.pathItems(callback))
  }

  /** Those of an operation replace those of its path that have the same place and name */
  private parametersIn(node: Node, shared?: Map<string, Node>): Map<string, Node> {
    const parameters = resolved(node.parameters, this.links)
    const all = new Map(shared)
    for (const parameter of Array.isArray(parameters) ? parameters : []) {
      if (isPlainObject(parameter)) {
        const {target} = this.follow(parameter as Node)
        all.set(JSON.stringify([target.in, target.name]), parameter as Node)
      }
    }
    return all
  }

  private parameters(parameters: Map<string, Node>): JSONSchema {
    const properties: Record<string, JSONSchema> = {}
    const required: string[] = []
    for (const place of ['query', 'header', 'path', 'cookie']) {
      const inPlace: Record<string, JSONSchema> = {}
      const requiredInPlace: string[] = []
      for (const parameter of parameters.values()) {
        const {target} = this.follow(parameter)
        const name = String(target.name)
        if (target.in !== place || target.name === undefined) {
          continue
        }
        setOwn(
          inPlace,
          name,
          this.read(parameter, _ => this.parameter(_)),
        )
        const isIgnored = place === 'header' && IGNORED_HEADERS.has(name.toLowerCase())
        if (place === 'path' || (target.required === true && !isIgnored)) {
          requiredInPlace.push(name)
        }
      }
      properties[place] = Object.keys(inPlace).length
        ? object(inPlace, requiredInPlace, {isDefaultOptional: true})
        : NEVER()
      if (requiredInPlace.length) {
        required.push(place)
      }
    }
    // One for the whole of it, instead of any `query`: https://spec.openapis.org/oas/v3.2.0.html#parameter-locations
    for (const parameter of parameters.values()) {
      const {target} = this.follow(parameter)
      if (target.in !== 'querystring') {
        continue
      }
      // (a form is the same as a `query` with those names, which is where clients look for it)
      const place = hasOwn(this.in(target, 'content'), 'application/x-www-form-urlencoded') ? 'query' : 'querystring'
      properties[place] = this.read(parameter, _ => this.parameter(_))
      if (target.required === true) {
        required.push(place)
      }
    }
    return object(properties, required)
  }

  /** The type of a parameter or a header */
  private parameter(parameter: Node, isSent = true): JSONSchema {
    const {schema} = parameter
    if (schema !== undefined) {
      return this.media({schema}, isSent)
    }
    const [media] = Object.values(this.in(parameter, 'content'))
    return isPlainObject(media) ? this.media(this.follow(media as Node).target, isSent) : {}
  }

  private requestBody({content}: Node): JSONSchema {
    return object({content: this.content(content, true)})
  }

  private response(response: Node): JSONSchema {
    const headers = this.in(response, 'headers')
    const content = this.in(response, 'content')
    const known = this.map(headers, _ => this.read(_, _ => this.parameter(_, false)))
    const required = Object.entries(headers)
      .filter(([, _]) => isPlainObject(_) && this.follow(_ as Node).target.required === true)
      .map(([_]) => _)
    const hasContent = Object.keys(content).length > 0
    return object(
      {
        headers: {...object(known, required), additionalProperties: {tsType: 'unknown'}},
        content: hasContent ? this.content(content, false) : NEVER(),
      },
      hasContent ? undefined : ['headers'],
    )
  }

  private content(content: unknown, isSent: boolean): JSONSchema {
    return object(this.map(content, _ => this.media(this.follow(_).target, isSent)))
  }

  private media(media: Node, isSent: boolean): JSONSchema {
    const [schema, itemSchema] = [media.schema, media.itemSchema].map(_ => (isSent ? this.asSent(_) : _))
    if (itemSchema === undefined) {
      return (schema as JSONSchema) ?? {}
    }
    // A stream is like a list: https://spec.openapis.org/oas/v3.2.0.html#sequential-media-types
    const items = {type: 'array', items: itemSchema} as JSONSchema
    return isPresent(schema) ? {allOf: [schema as JSONSchema, items]} : items
  }

  /**
   * What one sends can lack a property that has a `default`, also in the objects within, but for those of components.
   * This is a copy, as a response can have the same object, with a `$ref` or in YAML.
   */
  private asSent(value: unknown, isMap = false): unknown {
    if (!this.isDefaultRequired || typeof value !== 'object' || value === null || this.componentSchemas.has(value)) {
      return value
    }
    const known = this.sent.get(value)
    if (known) {
      return known
    }
    const copy = (Array.isArray(value) ? [] : {...value}) as Node
    this.sent.set(value, copy)
    for (const [key, held] of Object.entries(value)) {
      const isData = !isMap && JSON_DATA_KEYWORDS.has(key)
      setOwn(copy, key, isData ? held : this.asSent(held, !isMap && NAME_MAPS.has(key)))
    }
    if (!isMap && isPlainObject(copy.properties)) {
      setMark(copy, {...(copy as JSONSchema)[Api], isDefaultOptional: true})
    }
    // (one that leads back to a schema that this is in leads to its copy)
    const link = isMap ? undefined : this.links.get(copy.$ref as string)
    const target = link?.target && this.sent.get(link.target.node as object)
    if (target) {
      const $ref = `${copy.$ref}:sent`
      this.links.set($ref, {...link!, target: {...link!.target!, node: target}})
      copy.$ref = $ref
    }
    return copy
  }
}

/** (as YAML has `null` for what is left empty) */
function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null
}

function isAnnotation(key: string): boolean {
  return key === 'title' || key === 'default' || key === 'example' || ANNOTATION_KEYWORDS.has(key)
}

function isSameMap(a: Map<string, Node>, b: Map<string, Node>): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value)
}

/**
 * What a reference leads to, also one in place of a map or a list: `paths: {$ref: paths.yaml}`. A map can have more
 * beside it.
 */
function resolved(value: unknown, links: Links): unknown {
  const passed = new Set<unknown>()
  let beside: Node = {}
  while (isPlainObject(value) && typeof (value as Node).$ref === 'string' && !passed.has(value)) {
    passed.add(value)
    const others = Object.entries(value as Node).filter(([, _]) => typeof _ !== 'string')
    beside = {...Object.fromEntries(others), ...beside}
    const link = links.get((value as Node).$ref as string)
    if (link?.error) {
      throw link.error
    }
    value = link?.target?.node
  }
  return Object.keys(beside).length && isPlainObject(value) ? {...(value as Node), ...beside} : value
}

function resolvedIn(node: Node, key: string, links: Links): Node {
  return nodeIn({value: hasOwn(node, key) ? resolved(node[key], links) : undefined}, 'value')
}

/** With what is beside a `$ref`, in each of its sections */
function componentsOf(document: Node, links: Links): Node {
  const {$ref, ...beside} = nodeIn(document, 'components')
  if (typeof $ref !== 'string') {
    return beside
  }
  const target = resolved({$ref}, links) as Node
  const sections = Object.keys(beside).map(_ => [_, {...resolvedIn(target, _, links), ...resolvedIn(beside, _, links)}])
  return {...target, ...Object.fromEntries(sections)}
}

/** The types that describe a whole document. No other type is called that, as the others start with a capital */
export const API_TYPES: ReadonlySet<string> = new Set(['paths', 'webhooks', 'components', '$defs', 'operations'])

/** Those that say something about what they are in, in every kind */
const DESCRIPTIVE = new Set(['description', 'summary'])

function withoutDescription(schema: JSONSchema): JSONSchema {
  const {description: _, ...rest} = schema
  return copyMark(schema, rest)
}

/** The same schema, with what the document says about the place that it is in */
function describe(schema: JSONSchema, {summary, description, deprecated}: Node): JSONSchema {
  const texts = [summary, description].filter((_): _ is string => typeof _ === 'string' && _.trim() !== '')
  if (!isPlainObject(schema) || (!texts.length && deprecated !== true)) {
    return schema
  }
  const described = {...schema}
  if (texts.length) {
    described.description = [...new Set(texts.map(_ => _.trim()))].join('\n\n')
  }
  if (deprecated === true) {
    described.deprecated = true
  }
  return copyMark(schema, described)
}

/** An object with these properties and no others. All of them are required if it isn't said which */
function object(properties: Record<string, unknown>, required = Object.keys(properties), mark?: ApiMark): JSONSchema {
  const schema = {type: 'object', properties, required, additionalProperties: false} as JSONSchema
  return mark ? setMark(schema, mark) : schema
}

/** (its text is ours, whatever is in the names in it) */
function typeCalled(name: string): JSONSchema {
  return setMark({tsType: name}, {isOurType: true})
}

function named(name: string, schema: JSONSchema): JSONSchema {
  return setMark(schema, {...schema[Api], name})
}

/** (enumerable, so that a copy has it too) */
function setMark(schema: JSONSchema, mark: ApiMark): JSONSchema {
  schema[Api] = mark
  return schema
}

/** For a schema that is made of `own` and what that adds to, `base` */
export function mergeMarks(schema: JSONSchema, own: JSONSchema, base: JSONSchema): void {
  if (own[Api] || base[Api]) {
    const properties = nodeIn(own as Node, 'properties')
    const inherited = [...(base[Api]?.withoutDefault ?? [])].filter(_ => !hasOwn(Object(properties[_]), 'default'))
    const withoutDefault = new Set([...inherited, ...(own[Api]?.withoutDefault ?? [])])
    setMark(schema, {...base[Api], ...own[Api], withoutDefault})
  }
}

function copyMark(from: JSONSchema, to: JSONSchema): JSONSchema {
  return from[Api] ? setMark(to, from[Api]) : to
}

function nodeIn(node: Node, key: string): Node {
  return hasOwn(node, key) && isPlainObject(node[key]) ? (node[key] as Node) : {}
}

function mapValues<T, U>(map: Record<string, T>, change: (value: T) => U): Record<string, U> {
  const result: Record<string, U> = {}
  Object.keys(map).forEach(_ => setOwn(result, _, change(map[_])))
  return result
}

function withoutExtensions(map: unknown): Node {
  return Object.fromEntries(
    Object.entries(isPlainObject(map) ? (map as Node) : {}).filter(([_]) => !_.startsWith('x-')),
  )
}
