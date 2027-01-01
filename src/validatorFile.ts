import type {Style} from './layout'
import type {DereferencedDocuments} from './resolver'
import type {AST, ASTWithStandaloneName} from './types/AST'
import {namesIn} from './items'
import {ANNOTATION_KEYWORDS} from './keywords'
import {isDeepEqual} from './objects'
import {LeftOut} from './optionValidator'
import {API_TYPES, bodiesOf, type Body, dialectOf, isOpenAPI} from './openapi'
import {findMisfits} from './schemaTargets'
import {hasOwn, isPlainObject, UserError} from './utils'
import {
  areReadAlike,
  findMistakes,
  GLOBALS,
  isFormatChecked,
  generateValidators,
  isInternalName,
  Linked,
} from './validators'

/*
 * With the `validators` option, a file has a value next to each type, with the same name:
 *
 *   import {Person} from './person.js'
 *   const person = Person.parse(data)
 *
 * It needs nothing at run time, and has only those helpers that its schemas need.
 */

/** `Issue` and `Validator` stand for names that no type in the file has */
const INTERFACES = `interface Issue {
  /** Such as "must be a string" or "is required" */
  message: string
  /** The keys that lead to what is wrong */
  path: (string | number)[]
}

interface Validator<T> {
  /** Whether a value is valid */
  is(value: unknown): value is T
  /** Returns a valid value as it is. Otherwise throws an error that says all that is wrong, also in its \`issues\` */
  parse(value: unknown): T
  /** All that is wrong with a value: nothing, if it is valid */
  errors(value: unknown): Issue[]
  /** For libraries that take any validator: https://standardschema.dev */
  "~standard": {
    version: 1
    vendor: string
    validate(value: unknown): {value: T; issues?: undefined} | {issues: Issue[]}
    types?: {input: T; output: T}
  }
  /* shared */
  /** For the validators in the other generated files */
  "~check"(v: any, e?: any, p?: any): boolean
  /* end */
}`

// (also in src/cli.ts, which knows our output by the `vendor`)
const VALIDATOR = `function validator<T>(name: string, run: (v: any, e?: any, p?: any) => boolean): Validator<T> {
  // (the stack is full if a value from a stranger has very many lists in lists, or with some patterns for a very long text)
  const assertFull = (error: unknown): void => {
    if (!(error instanceof RangeError)) throw error
  }
  const check = (value: unknown): boolean => {
    try {
      return run(value)
    } catch (error) {
      assertFull(error)
      return false
    }
  }
  const errors = (value: unknown): Issue[] => {
    const found: any[] = []
    try {
      if (run(value)) return []
      run(value, found, [])
    } catch (error) {
      assertFull(error)
      return [{message: "is too long or nested too deeply to check", path: []}]
    }
    return found.map(({message, path}) => ({message, path}))
  }
  const show = ({message, path}: Issue): string =>
    path.reduce<string>(
      (at, key) => at + (/^[A-Za-z_$][\\w$]*$/.test(key + "") ? (at && ".") + key : "[" + JSON.stringify(key) + "]"),
      ""
    ) + (path.length ? " " : "The value ") + message
  return {
    is: (value): value is T => check(value),
    errors,
    parse(value) {
      if (check(value)) return value as T
      const issues = errors(value)
      const shown = issues.slice(0, 20).map(show)
      if (issues.length > 20) shown.push("and " + (issues.length - 20) + " more")
      const message = "Not a valid " + name + ":" + (shown.length > 1 ? "\\n- " : " ") + shown.join("\\n- ")
      throw Object.assign(new Error(message), {name: "ValidationError", issues})
    },
    /* shared */
    "~check": run,
    /* end */
    "~standard": {
      version: 1,
      vendor: "json-schema-to-typescript",
      validate: value => (check(value) ? {value: value as T} : {issues: errors(value)})
    }
  }
}`

/** With `exportSchema`, the validator of the schema can also hand that over: https://standardschema.dev/json-schema */
const CONVERTIBLE_INTERFACE = `interface ConvertibleValidator<T> extends Validator<T> {
  "~standard": Validator<T>["~standard"] & {
    /** The JSON Schema, for libraries that need one, such as for the tools of an AI model */
    jsonSchema: {
      input(options: {target: string}): {[keyword: string]: unknown}
      output(options: {target: string}): {[keyword: string]: unknown}
    }
  }
}`

// (a copy each time, as the AI SDK changes what it gets)
const CONVERTIBLE = `function convertible<T>(name: string, base: Validator<T>, schema: () => unknown, misfits: {[target: string]: string}): ConvertibleValidator<T> {
  const convert = ({target}: {target: string}): {[keyword: string]: unknown} => {
    const $schema =
      target === "draft-07" ? "http://json-schema.org/draft-07/schema#" :
      target === "draft-2020-12" ? "https://json-schema.org/draft/2020-12/schema" : ""
    const start = "The JSON Schema of " + name + " isn't available as " + JSON.stringify(target)
    if (!$schema) throw new Error(start + ", only as \\"draft-07\\" or \\"draft-2020-12\\"")
    if (misfits[target]) throw new Error(start + ": that draft lacks " + JSON.stringify(misfits[target]) + ", or reads it in another way")
    const copy = Object.assign({$schema}, JSON.parse(JSON.stringify(schema())), {$schema})
    delete copy.id // (the $id of draft 4, which some validators refuse)
    return copy
  }
  return {...base, "~standard": {...base["~standard"], jsonSchema: {input: convert, output: convert}}}
}`

/** The value to go with a type: a validator for `schema`, or why there is none */
export interface Entry {
  name: string
  schema: unknown
  /** The document that the schema is in */
  root: unknown
  /** Whether it is for the type of a whole file. If it doesn't say, it is if that is the `schema` */
  isRoot?: boolean
  /** The name of the constant that holds the exported schema, and that schema */
  exported?: {name: string; schema: unknown}
  /** Which file to name in an error, if there are several */
  file?: string
}

interface FileOptions {
  bannerComment?: string
  style: Partial<Style>
  validateFormats?: boolean | null
}

const INTERFACE_NAMES = ['Issue', 'Validator', 'ConvertibleValidator']

/** Whether the code may use a name, or declare it. The interfaces can get a number */
export function isReserved(name: string): boolean {
  return isInternalName(name) || [...GLOBALS, 'convertible', 'globalThis'].includes(name) || isOfInterface(name)
}

function isOfInterface(name: string): boolean {
  return INTERFACE_NAMES.includes(name.replace(/\d+$/, ''))
}

/** What to call the validator of another file, close to its own name */
export function nameForImport(name: string, taken: ReadonlySet<string>): string {
  const base = isOfInterface(name) ? `${name}Validator` : name
  let free = base
  for (let i = 1; taken.has(free) || isReserved(free); i++) {
    free = `${base}${i}`
  }
  return free
}

/** Finds the validators of other files */
export interface Importer {
  /** What to call the one for a schema in this file, if there is one */
  nameOf(schema: unknown): string | undefined
  /** All names that `nameOf` may give, and those of the types that the file imports */
  names: Iterable<string>
}

/** What to declare for the types of one file */
export function entriesOf(
  types: ASTWithStandaloneName[],
  documents: DereferencedDocuments,
  root: AST,
  exported?: Entry['exported'],
): Entry[] {
  const typed = isOpenAPI(documents.root) ? types.filter(_ => !API_TYPES.has(_.standaloneName)) : types
  return [...typed.filter(_ => _ === root), ...typed.filter(_ => _ !== root)].map(type => ({
    name: type.standaloneName,
    schema: schemaFor(type, documents, type === root),
    root: documents.root,
    exported: type === root ? exported : undefined,
  }))
}

/** The declarations to add to the output for a schema */
export function printValidators(
  types: ASTWithStandaloneName[],
  documents: DereferencedDocuments,
  root: AST,
  options: FileOptions,
  /** What else is in the file */
  text: string,
  exported?: Entry['exported'],
  /** Those of the types that the file imports */
  importedNames: string[] = [],
): string[] {
  const isApi = isOpenAPI(documents.root)
  const $schema = isApi ? dialectOf(documents.root) : (documents.root as {$schema?: unknown} | undefined)?.$schema
  const linked = {...documents.linked, validateFormats: options.validateFormats, draftFor: () => $schema}
  return printEntries(
    entriesOf(types, {...documents, linked}, root, exported),
    linked,
    options,
    text,
    [...types.map(_ => _.standaloneName), ...importedNames],
    {bodies: isApi ? bodiesOf(documents.root, linked.links) : [], root: documents.root},
  )
}

/**
 * The declarations to add to a file
 *
 * @param linked the documents of all schemas, with `validateFormats` and `draftFor`
 * @param text what else is in the file
 * @param typeNames of the types that the file has
 */
export function printEntries(
  entries: Entry[],
  linked: Linked,
  {bannerComment, style: {semi = true}, [LeftOut]: leftOut}: FileOptions & {[LeftOut]?: unknown},
  text: string,
  typeNames: string[],
  {bodies, root}: {bodies: Body[]; root?: unknown} = {bodies: []},
  importer?: Importer,
): string[] {
  const roots = entries.filter(_ => !(_.schema instanceof Error))
  const why = (name: string, {message}: Error) => `// No validator for ${name}: ${message}`
  const comments = entries.flatMap(({name, schema}) => (schema instanceof Error ? why(name, schema) : []))
  if (!roots.length && !bodies.length) {
    return comments
  }
  // (`true` and `false` are schemas too, but not for a library that wants an object)
  const isConvertible = ({exported}: Entry) => isPlainObject(exported?.schema)
  const hasConvertible = roots.some(isConvertible)
  const isNeeded = (name: string) => isInternalName(name) || (hasConvertible && name === 'convertible')
  const taken = new Set([...typeNames, ...(importer?.names ?? [])])
  // (one letter is only a variable within our functions, which nothing in there needs)
  const code = (bannerComment ?? '').replace(/\/\*[^]*?\*\/|\/\/.*/g, '')
  const imported = [...code.matchAll(/\bimport\s([^'"]*?)\bfrom\b/g)]
    .flatMap(([, names]) => namesIn(names.replace(/[^\s,{]+\s+as\s/g, '')))
    .filter(_ => _.length > 1)
  const clash = imported.find(isNeeded)
  if (clash !== undefined) {
    throw new UserError(
      `The bannerComment can't have the name ${JSON.stringify(clash)} with the validators option: they need it. Import it by another name.`,
    )
  }
  const internal = [...taken].find(isNeeded)
  if (internal !== undefined) {
    throw new UserError(
      `A type can't be called ${JSON.stringify(internal)} with the validators option: they need the name.`,
    )
  }
  const generate = () =>
    generateValidators(
      [...roots, ...bodies.map(({schema}) => ({schema: follow(schema, linked), root}))],
      linked,
      new Set([...taken, ...imported]),
      importer && (_ => importer.nameOf(_)),
    )
  let generated: ReturnType<typeof generate>
  try {
    generated = generate()
  } catch (e) {
    // A definition that nothing uses may have a mistake. (With an importer, those are left out by now)
    const isStrict = importer || !leftOut
    const mistakes = isStrict ? new Map<unknown, unknown>() : findMistakes(roots, linked)
    if (!mistakes.size || roots.some(_ => mistakes.has(_) && (_.isRoot ?? _.schema === _.root))) {
      throw e
    }
    for (const entry of roots.filter(_ => mistakes.has(_))) {
      comments.push(why(entry.name, NoSchema.ofUnused))
      roots.splice(roots.indexOf(entry), 1)
    }
    if (!roots.length) {
      return comments
    }
    generated = generate()
  }
  const {declarations, checks, skipsFormats, withGlobals} = generated
  const free = new Map(INTERFACE_NAMES.map(_ => [_, freeName(_, new Set([...taken, ...namesIn(text)]))]))
  const [, validator, convertible] = INTERFACE_NAMES.map(_ => free.get(_)!)
  const named = (code: string) => code.replace(/\b(?:Issue|(?:Convertible)?Validator)\b/g, _ => free.get(_)!)
  if (skipsFormats) {
    comments.push(
      "// Formats, such as date, aren't checked: from draft 2019-09 on, JSON Schema has that off by default. The option validateFormats turns it on.",
    )
  }
  const shared = (code: string) => (importer ? code : code.replace(/ *\/\* shared \*\/[^]*?\/\* end \*\/\n/g, ''))
  const runtime = (code: string) => shared(named(code)).replace(/ *\/\* (?:shared|end) \*\/\n/g, '')
  const printed = [
    ...roots.map((entry, i) => {
      const {name, exported} = entry
      const value = `/* @__PURE__ */ validator("${name}", ${checks[i]})`
      return isConvertible(entry)
        ? `export const ${name}: ${convertible}<${name}> = /* @__PURE__ */ convertible("${name}", ${value}, () => ${exported!.name}, ${JSON.stringify(findMisfits(exported!.schema))})`
        : `export const ${name}: ${validator}<${name}> = ${value}`
    }),
    ...(bodies.length ? [printBodies(bodies, validator, checks.slice(roots.length))] : []),
    ...runtime(INTERFACES).split('\n\n'),
    ...(hasConvertible ? [named(CONVERTIBLE_INTERFACE), withGlobals(named(CONVERTIBLE))] : []),
    withGlobals(runtime(VALIDATOR)),
    ...declarations,
    // (their layout is for size and not for reading, whatever a project's style is)
  ]
  return [
    ...comments,
    ...printed.map(_ => `// prettier-ignore\n${_}${semi && /^(?:(?:export )?const|let) /.test(_) ? ';' : ''}`),
  ]
}

/**
 * A value next to the type `operations`, with a validator where that has the type of a JSON body:
 * `operations.getPet.responses[200].content["application/json"]`
 */
function printBodies(bodies: Body[], validator: string, checks: string[]): string {
  type Tree = Map<string, Tree | string>
  const tree: Tree = new Map()
  bodies.forEach(({name, keys}, i) => {
    let at = tree
    for (const key of keys.slice(0, -1)) {
      at.set(key, at.get(key) ?? new Map())
      at = at.get(key) as Tree
    }
    const path = (keys: string[]) =>
      keys.map(_ => `[${/^(0|[1-9]\d{0,14})$/.test(_) ? _ : JSON.stringify(_)}]`).join('')
    // (which may be left out)
    const type =
      keys[1] === 'requestBody'
        ? `NonNullable<operations${path(keys.slice(0, 2))}>${path(keys.slice(2))}`
        : `operations${path(keys)}`
    // (`as` tells the type also to `isolatedDeclarations`)
    at.set(
      keys[keys.length - 1],
      `/* @__PURE__ */ validator(${JSON.stringify(name)}, ${checks[i]}) as ${validator}<${type}>`,
    )
  })
  const print = (tree: Tree, indent: string): string =>
    `{\n${[...tree]
      .map(
        ([key, _]) =>
          `${indent}  ${key === '__proto__' ? '["__proto__"]' : JSON.stringify(key)}: ${typeof _ === 'string' ? _ : print(_, `${indent}  `)}`,
      )
      .join(',\n')}\n${indent}}`
  return `export const operations = ${print(tree, '')}`
}

/** Why a type has no validator. (Also in src/cli.ts, which knows our output by this) */
export const NoSchema = {
  ofEnum: new Error('an enum is a value already, so the name is taken'),
  ofSeveral: new Error('it is the type of several schemas that allow different values'),
  ofUnused: new Error('there is a mistake in its schema, which nothing uses'),
}

/** The schema that a type is for, as it was written, or why there is none */
export function schemaFor(
  ast: ASTWithStandaloneName,
  {find, linked, root}: DereferencedDocuments,
  isRoot: boolean,
): unknown {
  if (ast.type === 'ENUM') {
    return NoSchema.ofEnum
  }
  if (isRoot) {
    return root
  }
  // (an unused definition with the same type has to go without, if it allows other values)
  const sources = ast.usedSources ?? ast.mergedSources ?? (ast.source ? [ast.source] : [])
  const [schema, ...others] = sources.map(_ => follow(find(_), linked))
  if (schema === undefined || (ast.isSourceUnknown && !ast.usedSources)) {
    return new Error('no schema is just for it')
  }
  // (these can say more than the type: that a string has a pattern, for example)
  const all = [schema, ...others]
  // A definition has its own validator, also if some `$ref`s to it have more beside them
  const isForAll = (one: unknown) => all.every(_ => isSameSchema(_, one, linked) || targetOf(_, linked) === one)
  const isUse = (one: unknown) => isUseOf(one, ast.standaloneName, linked)
  const found = all.find(_ => !isUse(_) && isForAll(_))
  if (found !== undefined) {
    return found
  }
  return isUse(schema) ? new Error('its schema is only used with more beside the $ref') : NoSchema.ofSeveral
}

/** The schema that the `$ref` in another one leads to */
function targetOf(schema: unknown, {links}: Linked): unknown {
  const {$ref} = (isPlainObject(schema) ? schema : {}) as {$ref?: unknown}
  return typeof $ref === 'string' ? links.get($ref)?.target?.node : undefined
}

/** Whether a schema adds to what it refers to, but has the name of that */
function isUseOf(schema: unknown, name: string, linked: Linked): boolean {
  const {links, pointerOf} = linked
  if (!isPlainObject(schema) || typeof (schema as {$ref?: unknown}).$ref !== 'string') {
    return false
  }
  const {$id, $ref, title} = schema as Record<string, string | undefined>
  const target = links.get($ref!)?.target?.node as {$ref?: string; title?: unknown} | undefined
  if (title !== undefined || $id !== undefined || !isPlainObject(target)) {
    return false
  }
  const rest = Object.entries(schema as object).filter(
    ([_, held]) => _ !== '$ref' && !isSilent(_, schema, linked) && !(held === true && OPEN.has(_)),
  )
  const targets = new Set<{$ref?: string; title?: unknown}>()
  for (let next: typeof target = target; isPlainObject(next) && !targets.has(next!);) {
    targets.add(next!)
    next = typeof next!.$ref === 'string' ? (links.get(next!.$ref)?.target?.node as typeof target) : undefined
  }
  const letters = (_: unknown) =>
    String(_)
      .replace(/[^\p{L}\p{N}]/gu, '')
      .toLowerCase()
  // (a definition has its own name, unless what it refers to has a title)
  const [parent, holder, key] = [undefined, undefined, ...(pointerOf(schema as object) ?? [])].slice(-3)
  const isNamed =
    (/^(?:definitions|\$defs)$/.test(holder ?? '') || (parent === 'components' && holder === 'schemas')) &&
    (letters(key) === letters(name) || [...targets].every(_ => _.title === undefined))
  if (!rest.length || isNamed) {
    return false
  }
  const normalize = (_: unknown) => letters(_).replace(/\d+$/, '')
  const names = [...targets].flatMap(_ => [_.title, pointerOf(_)?.slice(-1)[0]])
  return names.some(_ => _ !== undefined && normalize(_) === normalize(name))
}

/** What a schema that is only a `$ref` leads to */
function follow(schema: unknown, linked: Linked): unknown {
  const seen = new Set<unknown>()
  while (isPlainObject(schema) && !seen.has(schema)) {
    seen.add(schema)
    const {$ref, type} = schema as {$ref?: string; type?: unknown}
    const target = linked.links.get($ref!)?.target
    const isSame = (key: string) =>
      key === '$ref' || (key === 'type' && isDeepEqual(type, (target?.node as {type?: unknown} | undefined)?.type))
    if (!target || !Object.keys(schema as object).every(_ => isSame(_) || isSilent(_, schema, linked))) {
      break
    }
    schema = target.node
  }
  return schema
}

function isSilent(key: string, schema: unknown, linked: Linked): boolean {
  return SILENT.has(key) && !(key === 'format' && isFormatChecked(schema as object, linked))
}

/** Keywords that no value is checked by (except for some a `format`) */
const SILENT = new Set([
  ...ANNOTATION_KEYWORDS,
  'title',
  'default',
  'format',
  'tsEnumNames',
  '$id',
  'id',
  '$schema',
  '$anchor',
  '$comment',
  'definitions',
  '$defs',
])

/** Keywords that refuse no value if they are `true` (`required: true` is about the object with the property) */
const OPEN = new Set([
  'additionalItems',
  'additionalProperties',
  'items',
  'nullable',
  'propertyNames',
  'required',
  'unevaluatedItems',
  'unevaluatedProperties',
])

/** Keywords with a schema for each of the names that a schema chooses */
const MAPS = new Set(['properties', 'patternProperties', 'dependencies', 'dependentRequired', 'dependentSchemas'])

/** What is known of pairs of schemas in the same documents: whether they are the same */
const comparisons = new WeakMap<Linked['links'], Map<unknown, Map<unknown, boolean>>>()

/** Whether two schemas allow the same values, as far as that is plain to see */
export function isSameSchema(a: unknown, b: unknown, linked: Linked): boolean {
  const known = comparisons.get(linked.links) ?? new Map<unknown, Map<unknown, boolean>>()
  comparisons.set(linked.links, known)
  const assumed: [unknown, unknown][] = []
  const isSame = areSame(a, b, linked, known, assumed)
  if (!isSame) {
    // (they were the same only if this was)
    assumed.forEach(([a, b]) => known.get(a)!.get(b) && known.get(a)!.delete(b))
  }
  return isSame
}

/** @param assumed gets the pairs that count as the same until a difference turns up, as schemas may lead back to themselves */
function areSame(
  a: unknown,
  b: unknown,
  linked: Linked,
  known: Map<unknown, Map<unknown, boolean>>,
  assumed: [unknown, unknown][],
): boolean {
  ;[a, b] = [follow(a, linked), follow(b, linked)]
  if (a === b) {
    return true
  }
  const answer = known.get(a)?.get(b)
  if (answer !== undefined) {
    return answer
  }
  if (!isPlainObject(a) || !isPlainObject(b)) {
    return haveSameParts(a, b, linked, known, assumed)
  }
  known.set(a, (known.get(a) ?? new Map<unknown, boolean>()).set(b, true))
  assumed.push([a, b])
  const isSame = haveSameParts(a, b, linked, known, assumed)
  if (!isSame) {
    known.get(a)!.set(b, false)
  }
  return isSame
}

function haveSameParts(
  a: unknown,
  b: unknown,
  linked: Linked,
  known: Map<unknown, Map<unknown, boolean>>,
  assumed: [unknown, unknown][],
): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((_, i) => areSame(_, b[i], linked, known, assumed))
  }
  if (!isPlainObject(a) || !isPlainObject(b)) {
    return isDeepEqual(a, b)
  }
  if ([a, b].some(_ => hasOwn(_ as object, '$dynamicRef') || hasOwn(_ as object, '$recursiveRef'))) {
    return false // (the same words mean something else in another place)
  }
  if (!areReadAlike(a as object, b as object, linked)) {
    return false
  }
  const [some, others] = [a, b].map(_ => _ as Record<string, unknown>)
  const [keys, otherKeys] = [some, others].map(_ => Object.keys(_).filter(key => !isSilent(key, _, linked)))
  return (
    keys.length === otherKeys.length &&
    keys.every(key => {
      if (!otherKeys.includes(key)) {
        return false
      }
      const [x, y] = [some[key], others[key]]
      if (key === '$ref') {
        const [target, other] = [x, y].map(_ => linked.links.get(_ as string)?.target)
        return target !== undefined && other !== undefined && areSame(target.node, other.node, linked, known, assumed)
      }
      if (key === 'required' && Array.isArray(x) && Array.isArray(y)) {
        return isDeepEqual([...x].sort(), [...y].sort())
      }
      if (!MAPS.has(key) || !isPlainObject(x) || !isPlainObject(y)) {
        return key === 'const' || key === 'enum' ? isDeepEqual(x, y) : areSame(x, y, linked, known, assumed)
      }
      const [xs, ys] = [x, y] as Record<string, unknown>[]
      return (
        Object.keys(xs).length === Object.keys(ys).length &&
        Object.keys(xs).every(_ => hasOwn(ys, _) && areSame(xs[_], ys[_], linked, known, assumed))
      )
    })
  )
}

function freeName(name: string, taken: ReadonlySet<string>): string {
  let free = name
  for (let i = 1; taken.has(free); i++) {
    free = `${name}${i}`
  }
  return free
}
