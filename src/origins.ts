import {KEYWORDS, SCHEMA_HOLDING_KEYWORDS} from './keywords'
import {JSONSchema, Origin, SchemaOrigin, WrittenIn} from './types/JSONSchema'
import {isPlainObject} from './utils'

const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(SCHEMA_HOLDING_KEYWORDS.map(([keyword]) => keyword))

/** What holds a schema, by which key. The key of a definition is a name for it. */
interface Holder {
  map: Record<string, unknown>
  key: string
  isDefinition: boolean
  groups: string[]
  /** The closest one around it */
  outer?: Holder
}

/** The keys of the properties and definitions around `holder`, outermost first */
function keysAround({outer}: Holder): string[] {
  const keys: string[] = []
  for (let at = outer; at; at = at.outer) {
    keys.unshift(at.key)
  }
  return keys
}

/**
 * Calls `visit` once with each schema in `document`, and what holds it if it is a property or definition itself.
 * Definitions are what is in `definitions` and `$defs`, and in keywords that aren't JSON Schema's, such as `components: {schemas: …}`
 * (`groups` is `['components', 'schemas']` then).
 */
function eachSchema(document: unknown, visit: (schema: JSONSchema, holder?: Holder) => void): void {
  const seen = new Set<unknown>()
  const schemas = new Map<object, boolean>()
  const go = (schema: unknown, outer?: Holder, holder?: Holder): void => {
    if (!isPlainObject(schema) || seen.has(schema)) {
      return
    }
    seen.add(schema)
    visit(schema as JSONSchema, holder)
    const inside = holder ?? outer
    for (const keyword of Object.keys(schema as JSONSchema)) {
      const value = (schema as JSONSchema)[keyword]
      if (typeof value !== 'object') {
        continue
      }
      if (!Object.prototype.hasOwnProperty.call(KEYWORDS, keyword)) {
        goUnknown({map: schema as Holder['map'], key: keyword, isDefinition: true, groups: [], outer: inside}, 2)
      } else if (MAPS.has(keyword)) {
        const isDefinition = keyword === 'definitions' || keyword === '$defs'
        const groups = isDefinition ? [keyword] : []
        if (isPlainObject(value)) {
          const map = value as Holder['map']
          Object.keys(map).forEach(key => go(map[key], inside, {map, key, isDefinition, groups, outer: inside}))
        }
      } else if (SCHEMA_KEYWORDS.has(keyword)) {
        if (Array.isArray(value)) {
          value.forEach(_ => go(_, inside))
        } else {
          go(value, inside)
        }
      }
    }
  }
  /** What `holder` has there is a schema, or has some in it, `depth` levels down at most */
  const goUnknown = (holder: Holder, depth: number): void => {
    const value = holder.map[holder.key]
    if (!isPlainObject(value)) {
      return
    }
    if (looksLikeSchema(value as object, schemas)) {
      go(value, holder.outer, holder)
    } else if (depth > 0) {
      const map = value as Holder['map']
      const groups = [...holder.groups, holder.key]
      Object.keys(map).forEach(key => goUnknown({map, key, isDefinition: true, groups, outer: holder.outer}, depth - 1))
    }
  }
  go(document)
}

const MAPS: ReadonlySet<string> = new Set(['definitions', '$defs', 'properties', 'patternProperties'])

/** Whether `value` is a schema, rather than a map of schemas, some of which may be called like a keyword. `known` is for what it found. */
function looksLikeSchema(value: object, known: Map<object, boolean>): boolean {
  const before = known.get(value)
  if (before !== undefined) {
    return before
  }
  known.set(value, false) // for when it is in itself
  const entries = Object.entries(value)
  const isKeyword = (key: string) => key === '$ref' || Object.prototype.hasOwnProperty.call(KEYWORDS, key)
  const isMap =
    entries.some(([key]) => !isKeyword(key)) &&
    entries.every(([, _]) => isPlainObject(_) && looksLikeSchema(_ as object, known))
  const isSchema =
    !isMap &&
    entries.some(([key, _]) =>
      key === '$ref'
        ? typeof _ === 'string'
        : isKeyword(key) && (SCHEMA_KEYWORDS.has(key) ? typeof _ === 'object' : !isPlainObject(_)),
    )
  known.set(value, isSchema)
  return isSchema
}

/** Marks what is there to be referred to with its `Origin`, and properties with where they are */
export class Origins {
  private readonly definitions: [Holder, SchemaOrigin][] = []

  /** Marks the definitions in `document`, and itself if it is another `file` than the one being compiled */
  mark(document: unknown, file?: string): void {
    eachSchema(document, (schema, holder) => {
      if (holder?.isDefinition) {
        const origin = {file, key: holder.key, within: keysAround(holder), groups: holder.groups}
        setOrigin(schema, origin)
        this.definitions.push([holder, origin])
      } else if (holder) {
        const value = {properties: holder.map, key: holder.key}
        Object.defineProperty(schema, WrittenIn, {configurable: true, enumerable: false, value})
      } else if (schema === document && file !== undefined) {
        setOrigin(schema, {file, within: []})
      }
    })
  }

  /** Marks the definitions that dereferencing made new objects of: a `$ref` with more beside it */
  settle(): void {
    for (const [{map, key}, origin] of this.definitions) {
      const schema = map[key]
      if (isPlainObject(schema) && !(Origin in (schema as object))) {
        setOrigin(schema as object, origin)
      }
    }
  }
}

function setOrigin(schema: object, origin: SchemaOrigin): void {
  Object.defineProperty(schema, Origin, {configurable: true, enumerable: false, value: origin})
}

/**
 * `files` relative to the folder that all of them are in, so that no name depends on where that is. Those of a
 * website have a folder of their own, called like the site if there are others.
 */
export function withoutCommonFolder(files: string[]): string[] {
  const hostOf = (file: string) => /^\w+:\/\/[^/]*/.exec(file)?.[0]
  const common = new Map<string | undefined, string[]>()
  for (const file of files) {
    const folders = file.split('/').slice(0, -1)
    const others = common.get(hostOf(file)) ?? folders
    const end = folders.findIndex((_, i) => _ !== others[i])
    common.set(hostOf(file), end === -1 ? folders : folders.slice(0, end))
  }
  return files.map(file => {
    const host = hostOf(file)
    const path = file.split('/').slice(common.get(host)!.length)
    return (host !== undefined && common.size > 1 ? [host.replace(/^.*\//, ''), ...path] : path).join('/')
  })
}
