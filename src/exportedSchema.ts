import {JSON_DATA_KEYWORDS, KEYWORDS} from './keywords'
import {isPlainObject} from './objects'
import {decodePercent, decodeSegment, splitRef} from './pointer'
import {canStandAlone, Document, HOLDS, Kind, Linked, looksLikeSchema, Reference, Target} from './references'
import {hasOwn, isOpaque, setOwn, stripSchemaExtension, UserError} from './utils'

/*
 * What the `exportSchema` option exports: the schema as it was written, for a validator such as Ajv. Two things are
 * different:
 *
 * - `tsType` and `tsEnumNames` are left out. They are for us alone, and validators reject keywords that they don't know.
 * - If a validator could not follow all of the `$ref`s, since they lead to other files or are of a kind that only we
 *   allow, then what they lead to is put into the schema's definitions, and all `$ref`s become paths to there. Then the
 *   `$id`s and anchors in it have no use, and would change what the paths are relative to.
 */

type Node = Record<string, unknown>

/** What is to be where a value is. An `unknownMap` is one of schemas, and an `unknownList` any, under an unknown keyword */
type Place = Kind | 'unknownMap' | 'unknownList'

const OWN_KEYWORDS = new Set(['tsEnumNames', 'tsType'])
const LISTS = new Set(['allOf', 'anyOf', 'items', 'oneOf'])
const NAMES = new Set(['$anchor', '$dynamicAnchor', '$id', '$recursiveAnchor', '$schema', 'id'])

/**
 * @param written the schema as it was written
 * @param linked what `linkReferences` made of (a copy of) it
 */
export function exportSchema(written: unknown, linked: Linked): unknown {
  const bundler = new Bundler(linked)
  const bundled = bundler.bundle()
  return bundler.isNeeded ? bundled : withoutOwnKeywords(written, linked)
}

/** `written`, with `linked` to tell what is a schema in it */
function withoutOwnKeywords(written: unknown, linkedAll: Linked): unknown {
  const tellKind = kindTeller(linkedAll, targetsOf(linkedAll))
  const copy = (value: unknown, linked: unknown, place: Place): unknown => {
    if (Array.isArray(value)) {
      return value.map((_, i) => copy(_, (linked as unknown[] | undefined)?.[i], place))
    }
    if (!isNode(value)) {
      return value
    }
    const kind = tellKind(linked, place)
    const entries = Object.entries(value).filter(([key]) => !isOwnKeyword(key, value, kind))
    return Object.fromEntries(
      entries.map(([key, _]) => [key, copy(_, (linked as Node)?.[key], kindUnder(key, kind, _))]),
    )
  }
  return copy(written, linkedAll.documents[0].root, 'schema')
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isOpaque(value)
}

/** What the `$ref`s that a validator looks at lead to, from the main schema on */
function targetsOf({documents, dynamicRefOf, kindOf, links}: Linked): Map<Node, Target> {
  const targets = new Map<Node, Target>()
  const visited = new Set<unknown>()
  const follow = (target: Target | undefined, kind: Kind) => {
    if (isNode(target?.node)) {
      targets.set(target.node, target)
    }
    visit(target?.node, kind)
  }
  const visit = (value: unknown, place: Place): void => {
    if (typeof value !== 'object' || value === null || isOpaque(value) || visited.has(value)) {
      return
    }
    const kind = kindOf(value) ?? place
    if (!isLookedAt(place) || !isLookedAt(kind)) {
      return
    }
    visited.add(value)
    if (Array.isArray(value)) {
      return value.forEach(_ => visit(_, kind))
    }
    const node = value as Node
    const reference = typeof node.$ref === 'string' ? links.get(node.$ref) : undefined
    if (reference && isLookedAt(reference.kind)) {
      follow(reference.target, reference.kind)
    }
    if (kind === 'schema' && typeof (node.$dynamicRef ?? node.$recursiveRef) === 'string') {
      follow(dynamicRefOf(node)?.target, 'schema')
    }
    Object.entries(node).forEach(([key, held]) => visit(held, kindUnder(key, kind, held)))
  }
  visit(documents[0].root, 'schema')
  return targets
}

/** Whether validators look at what is there */
function isLookedAt(place: Place): boolean {
  return place === 'schema' || place === 'map'
}

/** Tells what a value is, given where it is. (A list of values can have been taken for one of schemas) */
function kindTeller({kindOf}: Linked, targets: Map<Node, Target>): (value: unknown, place: Place) => Place {
  // Anything can hold schemas, if a `$ref` leads there
  return (value, place) => (isLookedAt(place) || targets.has(value as Node) ? (kindOf(value) ?? place) : place)
}

function isOwnKeyword(key: string, node: Node, kind: Place): boolean {
  // (what is under an unknown keyword can be anything, and `true` is a definition that is called so)
  const canBeSchema = (kind === 'unknown' || kind === 'unknownList') && typeof node[key] !== 'boolean'
  const isSchema = (kind === 'schema' && node[key] !== true) || (canBeSchema && looksLikeSchema(node))
  return isSchema && OWN_KEYWORDS.has(key) && !isPlainObject(node[key])
}

function kindUnder(key: string, kind: Place, held: unknown): Place {
  switch (kind) {
    case 'map':
      return 'schema'
    case 'schema':
      return holdsData(key) ? 'data' : (HOLDS.get(key) ?? (Array.isArray(held) ? 'unknownList' : 'unknown'))
    case 'unknownMap':
      return 'unknown'
    case 'unknown':
    case 'unknownList':
      if (holdsData(key)) {
        return 'data'
      }
      // As Ajv does, which looks for names under unknown keywords, but not in all lists
      if (Array.isArray(held) && !LISTS.has(key)) {
        return 'unknownList'
      }
      return HOLDS.get(key) === 'map' ? 'unknownMap' : kind
    default:
      return kind
  }
}

function holdsData(key: string): boolean {
  return (
    JSON_DATA_KEYWORDS.has(key) || (hasOwn(KEYWORDS, key) && KEYWORDS[key as keyof typeof KEYWORDS].holds === 'data')
  )
}

/** The draft that a schema says it is written for, with 8 for 2019-09 and 9 for 2020-12. Undefined if it doesn't say */
function draftOf(schema: unknown): number | undefined {
  const $schema = isNode(schema) ? schema.$schema : undefined
  const [, old, year] =
    /^https?:\/\/json-schema\.org\/(?:draft-0([3-7])|draft\/(2019-09|2020-12))\//.exec(String($schema)) ?? []
  return old ? Number(old) : year ? (year === '2019-09' ? 8 : 9) : undefined
}

/** The first draft that has a keyword. (Older ones allow anything there, and Ajv nothing) */
const NEW_KEYWORDS = new Map([
  ...['const', 'contains', 'propertyNames'].map(_ => [_, 6] as const),
  ...['if', 'then', 'else'].map(_ => [_, 7] as const),
  ...['dependentRequired', 'dependentSchemas', 'maxContains', 'minContains'].map(_ => [_, 8] as const),
  ...['unevaluatedItems', 'unevaluatedProperties'].map(_ => [_, 8] as const),
  ['prefixItems', 9],
])

/** Whether a keyword that is right in one draft isn't, or says something else, in another */
function isChanged(key: string, value: unknown, from: number, to: number): boolean {
  switch (key) {
    case 'exclusiveMaximum':
    case 'exclusiveMinimum':
      return typeof value === 'boolean' ? from < 6 && to >= 6 : from >= 6 && to < 6
    case 'items':
      return Array.isArray(value) && from < 9 && to === 9
    default: {
      const first = NEW_KEYWORDS.get(key)
      return first !== undefined && from >= first && to < first
    }
  }
}

/** The reference as it was before we resolved it */
function asWritten({$ref, written}: Reference): Node {
  return written ? {[written.keyword]: written.$ref} : {$ref}
}

class Bundler {
  /** Whether there is a `$ref` that a validator can't follow */
  isNeeded = false
  private readonly main: Document
  /** The key among the definitions, of what is put there */
  private readonly names = new Map<unknown, string>()
  private readonly definitions: [name: string, schema: unknown][] = []
  private readonly taken: Set<string>
  private readonly tellKind: ReturnType<typeof kindTeller>
  /** What the paths of `$ref`s to the main schema lead through */
  private readonly passed = new Set<unknown>()
  /** Which keyword of the schema has its definitions */
  private readonly keyword: '$defs' | 'definitions'
  /** A dynamic reference that depends on what the schema is used in */
  private unfollowed: string | undefined
  /** What is being converted, to find a circle */
  private parents = new Set<unknown>()
  /** Whether what is converted is where it was written */
  private isInMain = true
  /** The file that it is from, if not */
  private document: Document

  constructor(private readonly linked: Linked) {
    this.main = this.document = linked.documents[0]
    const targets = targetsOf(linked)
    this.tellKind = kindTeller(linked, targets)
    const root = isNode(this.main.root) ? this.main.root : {}
    const isNewDraft = /^https?:\/\/json-schema\.org\/draft\/20/.test(String(root.$schema))
    this.keyword = isNode(root.$defs) || (isNewDraft && !isNode(root.definitions)) ? '$defs' : 'definitions'
    this.taken = new Set(Object.keys(root[this.keyword] ?? {}))
    targets.forEach(({path}, target) => {
      let node: unknown = root
      for (const key of (this.isOfMain(path) && linked.pointerOf(target)) || []) {
        this.passed.add(node)
        node = (node as Node | undefined)?.[key]
      }
    })
  }

  bundle(): unknown {
    const {root} = this.main
    const schema = this.convert(root, 'schema')
    if (this.isNeeded && this.unfollowed !== undefined) {
      throw new UserError(
        `Unable to export the schema: what "${this.unfollowed}" leads to depends on the schema that it is used in, so other files can't be put into this one.`,
      )
    }
    if (!isNode(schema) || !this.definitions.length) {
      return schema
    }
    const definitions = {...(schema[this.keyword] as object | undefined)}
    this.definitions.forEach(([name, _]) => setOwn(definitions, name, _))
    return {...schema, [this.keyword]: definitions}
  }

  private convert(value: unknown, place: Place): unknown {
    if (typeof value !== 'object' || value === null || isOpaque(value)) {
      return value
    }
    return this.inside(value, () => this.convertObject(value, this.tellKind(value, place)))
  }

  private inside<T>(value: object, convert: () => T): T {
    if (this.parents.has(value)) {
      throw new UserError(
        'Unable to export a schema that contains itself: as an object in code, or by a $ref to a list or a map that it is in. Use a $ref to a schema instead.',
      )
    }
    this.parents.add(value)
    try {
      return convert()
    } finally {
      this.parents.delete(value)
    }
  }

  private convertObject(value: object, kind: Place): unknown {
    if (Array.isArray(value)) {
      return value.map(_ => this.convert(_, kind))
    }
    const node = value as Node
    const isRoot = node === this.main.root
    if (kind === 'schema' && !this.isInMain) {
      this.assertSameMeaning(node)
    }
    const copy: Node = {}
    let target: unknown
    const reference = this.referenceOf(node)
    if (reference && !isLookedAt(kind)) {
      Object.assign(copy, asWritten(reference))
    } else if (reference) {
      const {$ref, inlined} = this.convertReference(reference)
      if (inlined !== undefined && !isPlainObject(inlined)) {
        return inlined
      }
      target = inlined
      if ($ref !== undefined) {
        copy.$ref = $ref
      }
    }
    for (const [key, held] of Object.entries(node)) {
      if ((key === '$ref' && reference) || isOwnKeyword(key, node, kind) || (!isRoot && this.isName(key, node, kind))) {
        continue
      }
      // (what is used of those is put into the definitions of the whole)
      if (kind === 'schema' && !this.isInMain && (key === '$defs' || key === 'definitions')) {
        continue
      }
      setOwn(
        copy,
        key,
        kind === 'schema' && holdsData(key) ? this.dataOf(key, held) : this.convert(held, kindUnder(key, kind, held)),
      )
    }
    const converted = isPlainObject(target) ? {...(target as object), ...copy} : copy
    return kind === 'schema' ? this.withoutDynamicRef(node, converted) : converted
  }

  /** Validators read all of a schema by the rules of one draft */
  private assertSameMeaning(node: Node): void {
    const from = draftOf(this.document.root)
    const to = draftOf(this.main.root)
    const key = from !== undefined && to !== undefined && Object.keys(node).find(_ => isChanged(_, node[_], from, to))
    if (key) {
      throw new UserError(
        `Unable to export the schema: "${this.document.location}", which a $ref leads to, is written for another draft of JSON Schema, where "${key}" can be something else. Use the same "$schema" in both files.`,
      )
    }
  }

  /** Whether that names the schema `node`, which then has no use. Where there are no schemas, `id` is most likely data */
  private isName(key: string, node: Node, kind: Place): boolean {
    const isPassed = this.passed.has(node)
    if (typeof node[key] !== (key === '$recursiveAnchor' ? 'boolean' : 'string')) {
      return false
    }
    if (kind === 'schema' || (kind === 'unknown' && isPassed)) {
      return NAMES.has(key)
    }
    // (Ajv also looks for those under keywords that it doesn't know, and for an `$id` wherever a path leads through)
    return (key === '$id' && isPassed) || (kind === 'unknown' && /^\$(id|anchor|dynamicAnchor)$/.test(key))
  }

  /** The value of a keyword that holds data. No validator allows a `$ref` in place of `required`, say, or in what it holds */
  private dataOf(key: string, held: unknown): unknown {
    const end = this.endOf(held)
    const value = this.parents.has(end) ? held : end // (by mistake, a `$ref` to the schema that it is in)
    if (key === 'dependentRequired' && isNode(value) && !this.referenceOf(value)) {
      const entries = Object.entries(value).map(([name, _]) => {
        const list = this.endOf(_)
        return [name, Array.isArray(list) ? list : _] as const
      })
      this.isNeeded ||= value !== held || entries.some(([name, _]) => value[name] !== _)
      return Object.fromEntries(entries.map(([name, _]) => [name, this.copyData(_)]))
    }
    if (value === held) {
      return this.convert(held, 'data')
    }
    this.isNeeded = true
    return this.copyData(value)
  }

  /** What a `$ref` leads to, and the one there, and so on */
  private endOf(node: unknown): unknown {
    const passed = new Set<unknown>()
    for (let next: Target | undefined; (next = this.referenceOf(node)?.target) && !passed.has(node); node = next.node) {
      passed.add(node)
    }
    return node
  }

  private copyData(value: unknown): unknown {
    if (Array.isArray(value)) {
      return this.inside(value, () => value.map(_ => this.copyData(_)))
    }
    if (!isNode(value)) {
      return value
    }
    const reference = this.referenceOf(value)
    const held = Object.entries(value).filter(([key]) => key !== '$ref' || !reference)
    const entries = this.inside(value, () => held.map(([key, _]) => [key, this.copyData(_)]))
    return {...(reference && asWritten(reference)), ...Object.fromEntries(entries)}
  }

  private referenceOf(node: unknown): Reference | undefined {
    return isNode(node) && typeof node.$ref === 'string' ? this.linked.links.get(node.$ref) : undefined
  }

  /** `copy` with a `$ref` in place of the dynamic reference that `node` still has, if any: the exported schema is the outermost */
  private withoutDynamicRef(node: Node, copy: Node): Node {
    const dynamic = node.$dynamicRef ?? node.$recursiveRef
    if (typeof dynamic !== 'string') {
      return copy
    }
    const {canStandAlone, target} = this.linked.dynamicRefOf(node) ?? {}
    this.isNeeded ||= !canStandAlone
    if (!target) {
      this.unfollowed = dynamic
      return copy
    }
    const {$dynamicRef: _, $recursiveRef: __, ...rest} = copy
    const $ref = this.pathTo(target, dynamic)
    return rest.$ref === undefined
      ? {$ref, ...rest}
      : {...rest, allOf: [...(Array.isArray(rest.allOf) ? (rest.allOf as unknown[]) : []), {$ref}]}
  }

  private convertReference(reference: Reference): {$ref?: string; inlined?: unknown} {
    const {$ref, kind, target} = reference
    if (kind === 'unknown' || !target) {
      return {$ref} // nobody looks at it, or it leads nowhere, which is only an error if it is used
    }
    const isKept = canStandAlone(reference, this.main)
    this.isNeeded ||= !isKept
    const {node, path} = target
    const end = this.endOf(node)
    if (Array.isArray(end) || kind === 'map') {
      this.isNeeded = true
      return {inlined: this.elsewhere(path, () => this.convert(kind === 'map' ? node : end, kind))}
    }
    if (typeof node !== 'boolean' && !isNode(node)) {
      return {$ref} // (not a schema: there will be an error)
    }
    if (isKept && !reference.written && $ref.startsWith('#/') && reference.resource.node === this.main.root) {
      return {$ref}
    }
    return {$ref: this.pathTo(target, $ref)}
  }

  /** @param $ref the reference that leads there, as it was written */
  private pathTo(target: Target, $ref: string): string {
    const {node, path} = target
    const keys = isNode(node) && this.isOfMain(path) ? this.linked.pointerOf(node) : undefined
    return `#${encodePointer(keys ?? [this.keyword, this.define(target, $ref)])}`
  }

  private isOfMain(path: string): boolean {
    return path.startsWith('#') // (as `Target` has it)
  }

  private elsewhere<T>(path: string, convert: () => T): T {
    const {document, isInMain} = this
    this.isInMain = this.isOfMain(path)
    const [location] = splitRef(path)
    this.document = (!this.isInMain && this.linked.documents.find(_ => _.location === location)) || this.main
    try {
      return convert()
    } finally {
      this.document = document
      this.isInMain = isInMain
    }
  }

  /** Puts a schema into the definitions, if it isn't there yet. Returns its name */
  private define({node, path}: Target, $ref: string): string {
    const known = this.names.get(node)
    if (known !== undefined) {
      return known
    }
    const keys = (typeof node === 'object' && this.linked.pointerOf(node!)) || []
    const [file, fragment] = splitRef($ref)
    // (where a boolean is written isn't known)
    const key = keys[keys.length - 1] ?? decodeSegment(fragment.split('/').pop()!)
    const wanted = key || fileName(file || path)
    let name = wanted
    for (let i = 1; this.taken.has(name); i++) {
      name = `${wanted}${i}`
    }
    this.taken.add(name)
    this.names.set(node, name)
    const definition: [string, unknown] = [name, undefined]
    this.definitions.push(definition) // (first, as what it refers to comes after it)
    const {parents} = this
    this.parents = new Set()
    definition[1] = this.elsewhere(path, () => this.convert(node, 'schema'))
    this.parents = parents
    return name
  }
}

/** `address` for `../common/address.json` */
function fileName(location: string): string {
  const name = splitRef(location)[0].split('?')[0].split('/').filter(Boolean).pop() ?? ''
  return stripSchemaExtension(decodePercent(name)) || 'schema'
}

/** A pointer for a `$ref`, with only what can't be in a URL encoded: `/$defs/a%20b` */
function encodePointer(keys: string[]): string {
  return keys.map(_ => `/${encodeKey(_.replace(/~/g, '~0').replace(/\//g, '~1'))}`).join('')
}

function encodeKey(key: string): string {
  try {
    return encodeURI(key).replace(/#/g, '%23')
  } catch {
    return key // (half a surrogate pair)
  }
}
