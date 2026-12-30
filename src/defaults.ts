import {AST, hasStandaloneName, membersOf, TInterface, TInterfaceParam} from './types/AST'
import type {JSONSchema} from './types/JSONSchema'
import {isDeepEqual, isPlainObject} from './objects'

/** A longer `default` says more than fits in a comment */
const MAX_DEFAULT_LENGTH = 100

/** As text. `null` for one that can't be printed or isn't clear, and `undefined` if there is none */
type Default = string | null | undefined

/** For the `properties` of a schema: the default of each one that a `$ref` or an `allOf` may have a say in */
const written = new WeakMap<object, Map<string, Default>>()

/**
 * Finds the default of each property while its schema is as it was written: once a `$ref` is replaced and the schema is
 * normalized, it can't be told anymore whose default is whose.
 *
 * @param targetOf what the `$ref` of a schema leads to
 */
export function readDefaults(roots: unknown[], targetOf: (schema: object) => unknown): void {
  const seen = new Set<unknown>()
  const pending = [...roots]
  while (pending.length) {
    const next = pending.pop()
    if (typeof next !== 'object' || next === null || seen.has(next)) {
      continue
    }
    seen.add(next)
    let {properties} = next as JSONSchema
    // (that may be a `$ref` too, unless it is a property with that name)
    for (let hops = 0; hops < 10 && typeof properties?.$ref === 'string'; hops++) {
      properties = targetOf(properties) as JSONSchema['properties']
    }
    if (isPlainObject(properties)) {
      const found = new Map<string, Default>()
      for (const [key, value] of Object.entries(properties!)) {
        if (isPlainObject(value) && ('$ref' in value || 'allOf' in value || 'anyOf' in value)) {
          found.set(key, findDefault(value, targetOf))
        }
      }
      if (found.size) {
        written.set(properties!, found)
      }
    }
    for (const key of Object.keys(next)) {
      const held = (next as Record<string, unknown>)[key]
      if (typeof held === 'object') {
        pending.push(held)
      }
    }
  }
}

/** For a map of properties made from others: each has the default that the first one of `from` that has any says */
export function carryDefaults(to: object, ...from: object[]): void {
  const found = new Map<string, Default>()
  for (const key of Object.keys(to)) {
    const having = from.filter(_ => Object.prototype.hasOwnProperty.call(_, key))
    if (having.some(_ => written.get(_)?.has(key))) {
      const texts = having.map(_ => defaultOf(_ as Record<string, unknown>, key))
      found.set(
        key,
        texts.find(_ => _ !== undefined),
      )
    }
  }
  if (found.size) {
    written.set(to, found)
  }
}

/** For an `allOf` that members were dropped from (or a schema that lost all of it): what those say, as `{default: 2}` */
const dropped = new WeakMap<object, unknown[]>()

export function noteDropped(holder: object, members: unknown[]): void {
  const withDefault = members.filter(_ => isPlainObject(_) && 'default' in (_ as JSONSchema))
  if (withDefault.length) {
    dropped.set(holder, [...(dropped.get(holder) ?? []), ...withDefault])
  }
}

/** The default of a property, as text for its comment */
export function defaultTextOf(properties: Record<string, unknown>, key: string): string | undefined {
  return defaultOf(properties, key) ?? undefined
}

function defaultOf(properties: Record<string, unknown>, key: string): Default {
  if (!isPlainObject(properties[key])) {
    return undefined // (`false` for one that can't be there)
  }
  const found = written.get(properties)
  return found?.has(key) ? found.get(key) : findDefault(properties[key])
}

/**
 * The default that `schema` says itself, also in an `allOf` or beside `null`, or else the one of what its `$ref`s lead to.
 * None if there are several.
 */
function findDefault(schema: unknown, targetOf?: (schema: object) => unknown): Default {
  const seen = new Set<unknown>()
  let level = [schema]
  while (level.length) {
    const texts = new Set<Default>()
    const targets: unknown[] = []
    // (`level` grows meanwhile)
    for (const next of level) {
      if (!isPlainObject(next) || seen.has(next)) {
        continue // (the parser reports what is no schema)
      }
      seen.add(next)
      const {allOf, anyOf} = next as JSONSchema
      if ('default' in (next as JSONSchema)) {
        texts.add(textOfDefault((next as JSONSchema).default) ?? null)
        continue
      }
      // (what only says a default is there to replace that of the others)
      const said = dropped.get(next as object) ?? (allOf && dropped.get(allOf))
      if (said) {
        level.push(...said)
        continue
      }
      if (Array.isArray(allOf)) {
        allOf.forEach(_ => level.push(_))
      }
      if (Array.isArray(anyOf) && anyOf.length === 2 && isNull(anyOf[1])) {
        level.push(anyOf[0])
      }
      if (targetOf && '$ref' in (next as JSONSchema)) {
        let target = targetOf(next as JSONSchema)
        // (one that is only another name leads on)
        const passed = new Set<unknown>()
        while (isPlainObject(target) && Object.keys(target as object).join() === '$ref' && !passed.has(target)) {
          passed.add(target)
          target = targetOf(target as JSONSchema)
        }
        targets.push(target)
      }
    }
    if (texts.size) {
      return texts.size === 1 ? [...texts][0] : null
    }
    level = targets
  }
  return undefined
}

function isNull(schema: unknown): boolean {
  return isPlainObject(schema) && isDeepEqual({...(schema as object)}, {type: 'null'})
}

/**
 * `value` as JSON, for a comment: it neither ends the comment nor starts another tag or a link. The escapes mean the same
 * in JSON.
 */
function textOfDefault(value: unknown): string | undefined {
  if (!isShortJSON(value)) {
    return undefined
  }
  const text = JSON.stringify(value)
  return text.length > MAX_DEFAULT_LENGTH
    ? undefined
    : text
        .replace(/\*\//g, '*\\/')
        .replace(/([\s\u0085\u200b{])@/g, '$1\\u0040')
        .replace(/[\u2028\u2029]/g, _ => `\\u${_.charCodeAt(0).toString(16)}`)
}

/**
 * Whether JSON can say what `value` is, in text that may be short enough. Not so for a date in YAML, for `.inf`, or for an
 * integer so large that it was rounded when the file was read.
 */
function isShortJSON(value: unknown): boolean {
  const values = [value]
  // (each takes a character or more, and there may be no end to them)
  for (let i = 0; i < values.length; i++) {
    const next = values[i]
    if (i > MAX_DEFAULT_LENGTH) {
      return false
    } else if (Array.isArray(next) || isPlainObject(next)) {
      const own = Object.values(next as object)
      if (own.length > MAX_DEFAULT_LENGTH) {
        return false
      }
      values.push(...own)
    } else if (typeof next === 'number') {
      if (!(Number.isInteger(next) ? Number.isSafeInteger(next) : Number.isFinite(next))) {
        return false
      }
    } else if (next !== null && typeof next !== 'string' && typeof next !== 'boolean') {
      return false
    }
  }
  return true
}

/**
 * Types of which one is to stand for the others, as they are the same except for their defaults. That one can't have a
 * default which the others don't have in the same place.
 */
export class SameTypes {
  private readonly compared = new Map<AST, Set<AST>>()
  /** Which properties are the same one */
  private readonly pairs: [TInterfaceParam, TInterfaceParam][] = []

  /** @param links the declarations of types that are copies of one in another file */
  constructor(private readonly links: ReadonlyMap<AST, AST> = new Map()) {}

  /** Tells that one of `one` and `other` stands for both */
  add(one: AST, other: AST): void {
    const pending: [AST | undefined, AST | undefined][] = [[one, other]]
    const addAll = (ones: AST[], others: AST[]) => {
      if (ones.length === others.length) {
        ones.forEach((_, i) => pending.push([_, others[i]]))
      } else {
        ;[...ones, ...others].forEach(_ => pending.push([_, undefined]))
      }
    }
    while (pending.length) {
      const [first, second] = pending.pop()!
      const a = first && withoutWrapper(first)
      // (each file has copies of all types that it leads to, so there are many pairs of those)
      const b = second && withoutWrapper(this.links.get(second) ?? second)
      if (a === b) {
        continue
      }
      if (!a || !b || a.type !== b.type) {
        // (places that aren't found in the other one)
        ;[a, b].forEach(_ => _ && !hasStandaloneName(_) && leaveOutDefaults(_))
        continue
      }
      const others = this.compared.get(a) ?? new Set()
      this.compared.set(a, others)
      if (others.has(b)) {
        continue
      }
      others.add(b)
      if (a.type === 'INTERFACE' && b.type === 'INTERFACE') {
        const [params, otherParams] = [paramsByKey(a), paramsByKey(b)]
        for (const key of new Set([...params.keys(), ...otherParams.keys()])) {
          const [param, same] = [params.get(key), otherParams.get(key)]
          if (param && same) {
            if (param.defaultText !== undefined || same.defaultText !== undefined) {
              this.pairs.push([param, same])
            }
          } else {
            delete (param ?? same)!.defaultText
          }
          pending.push([param?.ast, same?.ast])
        }
        addAll(a.superTypes, b.superTypes)
      } else if (a.type === 'TUPLE' && b.type === 'TUPLE') {
        // (one may list the items that the other has as its rest)
        for (let i = 0; i < Math.max(a.params.length, b.params.length); i++) {
          pending.push([a.params[i] ?? a.spreadParam, b.params[i] ?? b.spreadParam])
        }
        if (a.spreadParam && b.spreadParam) {
          pending.push([a.spreadParam, b.spreadParam])
        }
      } else if (a.type === 'UNION' || a.type === 'INTERSECTION') {
        addAll(a.params, (b as typeof a).params)
      } else {
        addAll(membersOf(a), membersOf(b))
      }
    }
  }

  /**
   * Leaves out the defaults on which types that are the same disagree. Those may be the same as others, and so on
   *
   * @param areAllOf whether a value has all of the types, so that what just one says holds
   */
  leaveOutOthers(areAllOf = false): void {
    for (let before = -1, count = 0; count > before;) {
      before = count
      for (const pair of this.pairs) {
        const [one, other] = pair.map(_ => _.defaultText)
        if (one !== other && !(areAllOf && (one ?? other) === (other ?? one))) {
          pair.forEach(_ => delete _.defaultText)
          count++
        }
      }
    }
  }
}

/** Leaves out the defaults on which these types disagree, which are the same otherwise */
export function keepSharedDefaults(one: AST, other: AST, areAllOf = false): void {
  const types = new SameTypes()
  types.add(one, other)
  types.leaveOutOthers(areAllOf)
}

function leaveOutDefaults(ast: AST): void {
  const seen = new Set<AST>()
  const pending = [ast]
  while (pending.length) {
    const next = pending.pop()!
    if (seen.has(next)) {
      continue
    }
    seen.add(next)
    if (next.type === 'INTERFACE') {
      paramsByKey(next).forEach(_ => delete _.defaultText)
    }
    pending.push(...membersOf(next).filter(_ => !hasStandaloneName(_)))
  }
}

function paramsByKey(ast: TInterface): Map<string, TInterfaceParam> {
  return new Map(
    ast.params
      .filter(_ => !_.isUnreachableDefinition)
      // (a pattern is no property with that name, and isn't printed)
      .filter(_ => !_.isPatternProperty)
      .map(_ => [_.isIndexSignature ? `[${JSON.stringify(_.keyTypes)}]` : `.${_.keyName}`, _]),
  )
}

/** A set operation with one member is the same as that member, and `type A = B` as `B` */
function withoutWrapper(ast: AST): AST {
  const seen = new Set<AST>()
  while ((ast.type === 'UNION' || ast.type === 'INTERSECTION') && ast.params.length === 1 && !seen.has(ast)) {
    seen.add(ast)
    ast = ast.params[0]
  }
  return ast
}
