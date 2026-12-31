import type {DynamicLink, Links, PointerOf, Resource} from './references'
import {RECURSIVE} from './references'
import {JSONSchema} from './types/JSONSchema'
import {hasOwn, isPlainObject, throwNamed, UserError} from './utils'

/** What `linkReferences` found, with `isDynamicKept` */
export interface Linked {
  links: Links
  dynamicLinks: ReadonlyMap<object, DynamicLink | Error>
  resourceOf: (node: unknown) => Resource | undefined
  pointerOf: PointerOf
  /** Whether to check each `format`. By default, the draft of the schema says so */
  validateFormats?: boolean | null
  /** The `$schema` that counts for a file without its own */
  draftFor?: (document: unknown) => unknown
}

/** A schema that gets a validator of its own, with a name that is safe to use in code if its function is to have one */
export interface ValidatorRoot {
  name?: string
  schema: unknown
  /** The document that it is in */
  root: unknown
  /** Which file to name in an error, if there are several */
  file?: string
}

/** The method by which the validators in one file run those in another */
export const CHECK = '["~check"]'

/** Which schema each dynamic anchor means, from where a function is called. The same object for the same meaning */
type Scope = ReadonlyMap<string, unknown>

type Schema = JSONSchema & Record<string, any>

/** Properties or items that a schema has a say in, whatever the value: `undefined` if that depends on the value */
interface Said {
  names: Set<string>
  patterns: Set<string>
  /** How many items from the first */
  items: number
  isAllProperties: boolean
}

/** What a list or a map of schemas may be under: a `$ref` can also stand for the whole of one */
const LISTS = ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'enum', 'required']
const MAPS = ['properties', 'patternProperties', 'dependencies', 'dependentRequired', 'dependentSchemas']

const OBJECT = [
  'properties',
  'patternProperties',
  'additionalProperties',
  'required',
  'propertyNames',
  'minProperties',
].concat(['maxProperties', 'dependencies', 'dependentRequired', 'dependentSchemas'])
const ARRAY = ['items', 'prefixItems', 'additionalItems', 'contains', 'minItems', 'maxItems', 'uniqueItems']
const STRING = ['minLength', 'maxLength', 'pattern', 'format']
const NUMBER = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']
/** The rest of what says anything about a value */
const ANY = [
  'type',
  'enum',
  'const',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  '$ref',
  '$dynamicRef',
  '$recursiveRef',
].concat(['unevaluatedProperties', 'unevaluatedItems'])
const ASSERTIONS = [...OBJECT, ...ARRAY, ...STRING, ...NUMBER, ...ANY]

/** A function with more schemas in it than this is split: V8 doesn't optimize very long ones */
const MAX_WEIGHT = 40

/** An object with more properties than this is checked by several functions, for the same reason and TypeScript's sake */
const MAX_PROPERTIES = 50

/** A union with more members than this is a loop, for the same reasons */
const MAX_MEMBERS = 50

/** A function that may run for the same value more often than this remembers its answers */
const MAX_VISITS = 1e5

/** Once a function has this many schemas in it, those that follow get their own: TypeScript takes long to check one */
const MAX_INLINE = 400

/** A text that is a regular expression, made of others. (Each takes linear time, as no part can match in two ways) */
const regex = (...parts: string[]) => `/^${parts.join('')}$/i`
const IPV4 = String.raw`(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!])|(?=]))){4}`
/** (without counting the parts, except that only a `::` at the start or the end makes room for an eighth colon) */
const IPV6 = String.raw`(?:(?:[\da-f]{0,4}:){2,7}(?:[\da-f]{0,4}(?=])|${IPV4})|(?:[\da-f]{1,4}:){7}:|:(?::[\da-f]{1,4}){7})`
const ATOM = "[\\w!#$%&'*+/=?^`{|}~-]+"
const LABEL = String.raw`[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?`
const EMAIL = regex(
  String.raw`(?:${ATOM}(?:\.${ATOM})*|"(?:[ !#-[\]-~]|\\[ -~])*")@`,
  String.raw`(?:${LABEL}(?:\.${LABEL})*|\[(?:${IPV4}|ipv6:${IPV6})])`,
)
/**
 * Characters of a URI, with these besides those that may be anywhere in it. (What must be after a `%` is another
 * expression: a choice for each character takes too much memory for an image of some megabytes in a `data:` URI)
 */
const characters = (others: string) => String.raw`[\w.~!$&'()*+,;=%${others}-]*`
const URI = regex(
  String.raw`[a-z][a-z\d+.-]*:`,
  String.raw`(?:\/\/(?:${characters(':')}@)?(?:\[(?:${IPV6}|v[\da-f]+\.[\w.~!$&'()*+,;=:-]+)]|${characters('')})(?::\d*)?(?![^/?#])|(?!\/\/))`,
  String.raw`${characters(':@/')}(?:\?${characters(':@/?')})?(?:#${characters(':@/?')})?`,
)

/** The formats that are checked: the function that does it, and what the value must be */
const FORMATS: Record<string, [check: string, message: string]> = {
  date: ['isDate', 'a date, such as 2026-12-30'],
  'date-time': ['isDateTime', 'a date and time with a time zone, such as 2026-12-30T12:00:00Z'],
  email: ['isEmail', 'an email address'],
  time: ['isTime', 'a time with a time zone, such as 12:00:00Z'],
  uri: ['isUri', 'a URI, such as https://example.com'],
  uuid: ['isUuid', 'a UUID'],
}

/** What the code around a check has seen to */
interface Known {
  /** The check of the type is also the one for whether there is a value */
  isRequired?: boolean
  /** The value has one of these types */
  given?: string[]
}

const TYPE_TESTS: Record<string, (v: string) => string> = {
  string: v => `isString(${v})`,
  number: v => `isNumber(${v})`,
  integer: v => `isInteger(${v})`,
  boolean: v => `isBoolean(${v})`,
  null: v => `${v} === null`,
  array: v => `isArray(${v})`,
  object: v => `typeof ${v} === "object" && ${v} !== null && !isArray(${v})`,
}

const TYPE_NAMES: Record<string, string> = {
  string: 'a string',
  number: 'a number',
  integer: 'an integer',
  boolean: 'a boolean',
  null: 'null',
  array: 'an array',
  object: 'an object',
}

/**
 * The code that a file of validators may need, by name. Each is only there if it is used, so that the output depends on
 * nothing. (`e` are the errors so far, or undefined if only the answer matters; `p` is the path of the value.)
 * An empty line is between two declarations.
 */
const HELPERS: Record<string, {code: string; needs?: string[]}> = {
  fail: {
    code: `function fail(e: any, message: string, p: any, ...keys: any[]) {
  e.push({message, path: p.concat(keys)})
}`,
  },
  // (functions, since TypeScript takes what a variable was compared with into account, and refuses `x === 5` for a string)
  isString: {code: `const isString = (v: any): boolean => typeof v === "string"`},
  isBoolean: {code: `const isBoolean = (v: any): boolean => typeof v === "boolean"`},
  isArray: {code: `const isArray: (v: any) => boolean = Array.isArray`},
  isInteger: {code: `const isInteger: (v: any) => boolean = Number.isInteger`},
  // (`NaN` and `Infinity` aren't JSON)
  isNumber: {code: `const isNumber: (v: any) => boolean = Number.isFinite`},
  keysOf: {code: `const keysOf: (v: any) => any[] = Object.keys`},
  missing: {
    code: `const missing = (v: any, message: string) => (v === undefined ? "is required" : message)`,
  },
  equal: {
    code: `function equal(a: any, b: any): boolean {
  if (a === b) return true
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(k => own(b, k) !== undefined && equal(a[k], b[k]))
}`,
    needs: ['own'],
  },
  // (JSON may well have a key that every object inherits, such as `constructor`)
  own: {
    code: `const own = (v: any, key: string) => (Object.prototype.hasOwnProperty.call(v, key) ? v[key] : undefined)`,
  },
  // One pass, so that a long list from a stranger can't take quadratic time
  unique: {
    code: `function unique(list: any[]): boolean {
  if (list.length < 2) return true
  const seen = new Set()
  for (const _ of list) {
    const key = typeof _ === "object" && _ ? canonical(_) : typeof _ === "string" ? "s" + _ : _
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}`,
    needs: ['canonical'],
  },
  canonical: {
    code: `function canonical(v: any): string {
  if (Array.isArray(v)) return "[" + v.map(canonical).join() + "]"
  if (typeof v !== "object" || !v) return JSON.stringify(v === 0 ? 0 : v)
  return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join() + "}"
}`,
  },
  // By the digits as they are written: 19.99 is a multiple of 0.01, though 19.99 / 0.01 isn't an integer in binary
  isMultiple: {
    code: `function isMultiple(v: number, of: number): boolean {
  if (Number.isInteger(v) && Number.isInteger(of)) return v % of === 0
  const [a, x] = digits(v)
  const [b, y] = digits(of)
  const low = Math.min(x, y)
  return (a * power(x - low)) % (b * power(y - low)) === big(0)
}

const big: (n: number | string) => any = (globalThis as any).BigInt

const power = (n: number) => big("1" + "0".repeat(n))

function digits(n: number): [any, number] {
  const [digits, exponent]: any[] = n.toExponential().split("e")
  const [whole, rest = ""]: any[] = digits.split(".")
  return [big(whole + rest), +exponent - rest.length]
}`,
  },
  // Dates and times as in RFC 3339, which JSON Schema refers to
  isDate: {
    code: `function isDate(s: string): boolean {
  const found = /^(\\d{4})-(\\d\\d)-(\\d\\d)$/.exec(s)
  if (!found) return false
  const [year, month, day]: any[] = found.slice(1).map(Number)
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = month === 2 ? (isLeap ? 29 : 28) : 30 + ((month + (month >> 3)) & 1)
  return month > 0 && month < 13 && day > 0 && day <= days
}`,
  },
  // (a leap second is the last one of a day in UTC)
  isTime: {
    code: `function isTime(s: string): boolean {
  const found = /^(\\d\\d):(\\d\\d):(\\d\\d)(?:\\.\\d+)?(?:z|([+-])(\\d\\d):(\\d\\d))$/i.exec(s)
  if (!found) return false
  const [hour, minute, second, , hours, minutes]: any[] = found.slice(1).map(_ => Number(_ || 0))
  if (hour > 23 || minute > 59 || second > 60 || hours > 23 || minutes > 59) return false
  const offset = (hours * 60 + minutes) * (found[4] === "-" ? -1 : 1)
  return second < 60 || (hour * 60 + minute - offset + 1) % 1440 === 0
}`,
  },
  isDateTime: {
    code: `const isDateTime = (s: string) => /^.{10}t/i.test(s) && isDate(s.slice(0, 10)) && isTime(s.slice(11))`,
    needs: ['isDate', 'isTime'],
  },
  // As in RFC 5321, section 4.1.2
  isEmail: {code: `const isEmail = (s: string) => ${EMAIL}.test(s)`},
  // As in RFC 3986, appendix A
  isUri: {code: `const isUri = (s: string) => ${URI}.test(s) && !/%(?![\\da-f]{2})/i.test(s)`},
  isUuid: {
    code: `const isUuid = (s: string) => /^[\\da-f]{8}-(?:[\\da-f]{4}-){3}[\\da-f]{12}$/i.test(s)`,
  },
  // (in characters, not in the halves that JavaScript counts)
  size: {
    code: `function size(s: string): number {
  let n = s.length
  for (let i = s.length - 1; i > 0; i--)
    if ((s.charCodeAt(i) & 0xfc00) === 0xdc00 && (s.charCodeAt(i - 1) & 0xfc00) === 0xd800) n--, i--
  return n
}`,
  },
  // Reports the errors of the schema that the value was most likely meant for
  closest: {
    code: `function closest(v: any, e: any, p: any[], checks: any[]): void {
  let best: any
  let isTie = false
  // (unions in unions take more tries with each level, and the value may come from a stranger)
  const tries = (e.tries = e.tries || {count: 0})
  tries.count += checks.length
  for (const check of tries.count > 1000 ? [] : checks) {
    const errors: any = []
    errors.tries = tries
    check(v, errors, p)
    let rank = errors.length
    for (const {path, isKind} of errors)
      rank += path.length === p.length ? 1e6 : isKind && path.length === p.length + 1 ? 1e3 : 0
    if (best && rank === best.rank) isTie = true
    if (best && rank >= best.rank) continue
    best = {rank, errors}
    isTie = false
  }
  if (!best || isTie || best.rank >= 1e6) e.push({message: "matches none of the allowed forms", path: p})
  else for (const _ of best.errors) e.push(_)
}`,
  },
  evaluated: {
    code: `const evaluated = () => ({names: new Set(), all: false, count: 0, indexes: new Set(), isUnsure: false, isPartial: false})`,
  },
  addEvaluated: {
    code: `function addEvaluated(to: any, from: any): true {
  for (const _ of from.names) to.names.add(_)
  for (const _ of from.indexes) to.indexes.add(_)
  to.all = to.all || from.all
  to.isUnsure = to.isUnsure || from.isUnsure
  to.isPartial = to.isPartial || from.isPartial
  to.count = Math.max(to.count, from.count)
  return true
}`,
  },
  // A small value can take very many calls if the schema leads to each part of it in several ways, at every level. After
  // so many calls, each check runs only once for each part, and says no more than whether that is valid
  recall: {
    code: `let calls = 0

let answers = new Map()

function recall(check: any, v: any, e?: any, p?: any, u?: any): boolean {
  if (++calls < 10000) return check(v, e, p, u)
  let known = answers.get(v)
  if (!known) answers.set(v, (known = new Map()))
  let answer = known.get(check)
  if (!answer) {
    const own = evaluated()
    known.set(check, (answer = {isValid: check(v, undefined, undefined, own), own}))
  }
  if (u && answer.isValid) addEvaluated(u, answer.own)
  if (u && !answer.isValid) u.isUnsure = true
  if (e && !answer.isValid) fail(e, "is not valid", p)
  return !!e || answer.isValid
}`,
    needs: ['addEvaluated', 'evaluated', 'fail'],
  },
  fresh: {
    code: `function fresh(check: any) {
  return (v: any, e?: any, p?: any): boolean => {
    try {
      return check(v, e, p)
    } finally {
      if (calls >= 10000) answers = new Map()
      calls = 0
    }
  }
}`,
    needs: ['recall'],
  },
}

const TWICE = '"matches more than one of the forms that exclude each other"'

const PROTOTYPE_KEYS = new Set(Object.getOwnPropertyNames(Object.prototype))

/** Where a value is, for errors: each part is code */
type Path = string[]

/**
 * The code that checks values against schemas, each as a declaration of its own.
 *
 * @returns for each root, the function `(value, errors?, path?) => boolean` that checks it. With `errors` it adds all that
 * is wrong to them
 */
export function generateValidators(
  roots: ValidatorRoot[],
  linked: Linked,
  /** The names of the types in the file */
  taken: ReadonlySet<string> = new Set(),
  /** What to call the validator that another file has for a schema, if this one is to use it */
  importedName?: (schema: unknown) => string | undefined,
): {
  declarations: string[]
  checks: string[]
  skipsFormats: boolean
  withGlobals: (code: string) => string
} {
  const generator = new ValidatorGenerator(
    linked,
    taken,
    new Map(
      roots.flatMap(({name, schema}) =>
        name === undefined || taken.has(`check${name}`) ? [] : [[schema, `check${name}`] as const],
      ),
    ),
    importedName,
  )
  const checks = generator.functionsFor(roots)
  const declarations = generator.print(checks)
  return {
    declarations,
    checks: checks.map(_ => (generator.recalls(_) ? `/* @__PURE__ */ fresh(${_})` : _)),
    skipsFormats: generator.skipsFormats,
    withGlobals: _ => generator.withGlobals(_),
  }
}

/**
 * The schemas whose validators other files can use, out of `roots`. Not those that count their calls (see `recall`): that
 * only works if all that call each other are in one file. Nor those with dynamic references, which mean something else in
 * each place.
 */
export function findShareable(roots: ValidatorRoot[], linked: Linked): Set<unknown> {
  const generator = new ValidatorGenerator(linked, new Set(), new Map())
  const checks = generator.functionsFor(roots)
  generator.print(checks)
  return new Set(roots.filter((_, i) => !generator.recalls(checks[i]) && !generator.isScoped(_)).map(_ => _.schema))
}

/** What is wrong with the schemas of `roots`, or with those that they use, by the root */
export function findMistakes(roots: ValidatorRoot[], linked: Linked): Map<ValidatorRoot, unknown> {
  const generator = new ValidatorGenerator(linked, new Set(), new Map())
  return generator.mistakesIn(roots)
}

/** Those of JavaScript's own that the code uses */
export const GLOBALS = ['Array', 'Error', 'JSON', 'Math', 'Number', 'Object', 'RangeError', 'RegExp', 'Set', 'Map']

/** Whether a name that `generateValidators` may need is this one */
export function isInternalName(name: string): boolean {
  return hasOwn(HELPERS, name) || /^(?:[a-z]|check\d+_*|c\d+|big|power|digits|calls|answers|validator)$/.test(name)
}

/** What `read` found, for all generators that read the same documents, since it changes those */
interface Reading {
  /** The schemas that it has seen */
  schemas: Set<unknown>
  /** Those with `required: true` as it is in draft 3 */
  markedRequired: Set<unknown>
  /** Those with a `format` that isn't checked, as the draft says so */
  skipped: Set<unknown>
  /** What is wrong with a schema, which can't be found out twice */
  errors: Map<unknown, unknown>
}

const readings = new WeakMap<Links, Reading>()

class ValidatorGenerator {
  private readonly functions = new Map<string, string>()
  private readonly namesBySchema = new Map<unknown, Map<Scope, Map<boolean, string>>>()
  /** Those that the printed code uses */
  private readonly helpers = new Set<string>()
  private readonly constants = new Map<string, string>()
  private readonly scopes = new Map<string, Scope>()
  private readonly nodeIds = new Map<unknown, number>()
  private readonly weights = new Map<unknown, number>()
  private readonly emptyScope: Scope = new Map()
  private readonly isDynamic: boolean
  private variables = 0
  /** How many schemas the function being printed has in it */
  private size = 0
  private readonly read_: Reading
  private readonly said = new Map<unknown, Map<Scope, Said | undefined>>()
  private readonly tagged = new Map<unknown, Map<Scope, Map<boolean, ReturnType<ValidatorGenerator['findLiterals']>>>>()

  /** Functions that check a part of a value more than once */
  private readonly revisiting = new Set<string>()
  private readonly tracked = new Set<string>()
  /** How many calls of others each function has */
  private readonly callCounts = new Map<string, number>()
  private readonly recalled = new Set<string>()
  /** The names of what is behind those */
  private readonly inner = new Set<string>()
  /** The roots that lead to one of them */
  private readonly recallingRoots = new Set<string>()

  /** What is wrong with the schemas of some functions, if that is to be found out. Otherwise, a mistake is thrown */
  private failed: Map<string, {error: unknown; file?: string}> | undefined

  /** The function being printed, and which functions each one calls with the value that it got itself */
  private current = ''
  private readonly calls = new Map<string, Set<string>>()
  private readonly schemas = new Map<string, unknown>()

  constructor(
    private readonly linked: Linked,
    /** The names that the file declares */
    private readonly exported: ReadonlySet<string>,
    /** What to call the functions for some schemas */
    private readonly rootNames: Map<unknown, string>,
    private readonly importedName: (schema: unknown) => string | undefined = () => undefined,
  ) {
    this.read_ = readings.get(linked.links) ?? {
      schemas: new Set(),
      markedRequired: new Set(),
      skipped: new Set(),
      errors: new Map(),
    }
    readings.set(linked.links, this.read_)
    this.isDynamic = [...linked.dynamicLinks.values()].some(_ => !(_ instanceof Error) && _.anchor !== undefined)
  }

  /** Whether there is a `format` that isn't checked, as the draft says so */
  skipsFormats = false

  functionsFor(roots: ValidatorRoot[]): string[] {
    const names = roots.map(({schema, root, file}) => {
      try {
        return this.functionFor(schema, this.enter(root))
      } catch (e) {
        throw file === undefined ? e : named(e, file)
      }
    })
    this.assertEnds(roots)
    return names
  }

  /** (in one go, as many schemas may use each other) */
  mistakesIn(roots: ValidatorRoot[]): Map<ValidatorRoot, unknown> {
    const failed = new Map<string, {error: unknown; file?: string}>()
    this.failed = failed
    const names = roots.map(({schema, root}) => this.functionFor(schema, this.enter(root)))
    this.assertEnds(roots)
    const callers = new Map<string, string[]>()
    this.functions.forEach((_, name) =>
      new Set(this.calledBy(name)).forEach(callee => getOrSet(callers, callee, () => [] as string[]).push(name)),
    )
    for (const [name, mistake] of failed) {
      callers.get(name)?.forEach(_ => failed.has(_) || failed.set(_, mistake))
    }
    return new Map(
      roots.flatMap((root, i) => {
        const mistake = failed.get(names[i])
        const file = mistake?.file ?? root.file
        return mistake ? [[root, file === undefined ? mistake.error : named(mistake.error, file)] as const] : []
      }),
    )
  }

  /** The names of the functions that one calls */
  private calledBy(name: string): string[] {
    const body = withoutStrings(this.functions.get(name)!)
    return body.slice(body.indexOf('{')).match(/(?<![^\s([!])check[^\s(),[\]]+(?=[(,\]])/g) ?? []
  }

  /** Whether a dynamic reference in a schema may depend on what leads there */
  isScoped({schema, root}: ValidatorRoot): boolean {
    return this.enter(schema, this.enter(root)) !== this.emptyScope
  }

  /** Whether a root may use a function that remembers its answers */
  recalls(name: string): boolean {
    return this.recallingRoots.has(name)
  }

  /** @param roots functions that the rest of the file calls */
  print(roots: string[]): string[] {
    // (some of what was made turned out not to be needed)
    const used = new Set(roots)
    const callees = new Map<string, string[]>()
    let code = ''
    for (const name of used) {
      code += withoutStrings(this.functions.get(name)!)
      const found = this.calledBy(name)
      this.callCounts.set(name, found.length)
      callees.set(
        name,
        [...new Set(found)].filter(_ => this.functions.has(_)),
      )
      callees.get(name)!.forEach(_ => used.add(_))
    }
    this.findRecalled(callees)
    for (const root of roots) {
      const reached = new Set([root])
      reached.forEach(_ => callees.get(_)!.forEach(_ => reached.add(_)))
      if ([...reached].some(_ => this.recalled.has(_))) {
        this.recallingRoots.add(root)
        code += 'fresh()'
      }
    }
    const names = new Set(code.match(/(?<![\w$]|(?<!\.\.)\.)[A-Za-z_$][\w$]*/g))
    const constants = [...this.constants].filter(([, name]) => names.has(name))
    const useHelper = (name: string): void => {
      this.helpers.add(name)
      HELPERS[name].needs?.forEach(useHelper)
    }
    Object.keys(HELPERS)
      .filter(_ => names.has(_))
      .forEach(useHelper)
    const helpers = Object.entries(HELPERS).filter(([name]) => this.helpers.has(name))
    return [
      ...helpers.flatMap(([, {code}]) => this.withGlobals(code).split('\n\n')),
      ...constants.map(([code, name]) => `const ${name}: any = ${code}`),
      ...[...this.functions].flatMap(([name, code]) => (used.has(name) ? this.printFunction(name, code) : [])),
    ]
  }

  /** Functions that could run very often for a small value */
  private findRecalled(callees: Map<string, string[]>): void {
    /** How often each may run for one value, at most and roughly */
    const visits = new Map<string, number>()
    for (const group of groupsIn(callees).reverse()) {
      const most = Math.max(1, ...group.map(_ => visits.get(_) ?? 1))
      const isCycle = group.length > 1 || callees.get(group[0])!.includes(group[0])
      if ((isCycle && group.some(_ => this.revisiting.has(_))) || most > MAX_VISITS) {
        group.forEach(_ => this.recalled.add(_))
      }
      for (const name of group) {
        const times = this.revisiting.has(name) ? this.callCounts.get(name)! : 1
        callees.get(name)!.forEach(_ => visits.set(_, Math.max(visits.get(_) ?? 1, most * times)))
      }
    }
  }

  private printFunction(name: string, code: string): string[] {
    if (!this.recalled.has(name)) {
      return [code]
    }
    let inner = `${name}_`
    while (this.functions.has(inner) || this.inner.has(inner)) {
      inner += '_'
    }
    this.inner.add(inner)
    return [
      this.tracked.has(name)
        ? `function ${name}(v: any, e?: any, p?: any, u?: any): boolean {\n  return recall(${inner}, v, e, p, u)\n}`
        : `function ${name}(v: any, e?: any, p?: any): boolean {\n  return recall(${inner}, v, e, p)\n}`,
      code.replace(name, () => inner),
    ]
  }

  /** @param code of ours: in a schema's text the names may mean something else */
  withGlobals(code: string): string {
    return code.replace(new RegExp(`(?<!\\.)\\b(?:${GLOBALS.join('|')})\\b(?=[.()])`, 'g'), _ => this.global(_))
  }

  /** Throws if a schema leads back to itself for the same value, so that checking it would never end */
  private assertEnds(roots: ValidatorRoot[]): void {
    const done = new Set<string>()
    const visit = (name: string, within: Set<string>): void => {
      if (within.has(name)) {
        const schema = this.schemas.get(name) as object
        const pointer = this.linked.pointerOf(schema)
        const file = roots.find(_ => _.root === this.linked.resourceOf(schema)?.document.root)?.file
        const error = new UserError(
          `The schema at "#${(pointer ?? []).map(_ => `/${_}`).join('')}" refers to itself for the same value, so checking one would never end. Remove that $ref.`,
        )
        if (this.failed) {
          this.failed.set(name, {error, file})
          return
        }
        throw file === undefined ? error : named(error, file)
      }
      if (!done.has(name)) {
        const inside = new Set(within).add(name)
        this.calls.get(name)?.forEach(_ => visit(_, inside))
        done.add(name)
      }
    }
    this.functions.forEach((_, name) => visit(name, new Set()))
  }

  functionFor(schema: unknown, outer: Scope = this.emptyScope, isTracked = false): string {
    const scope = this.enter(schema, outer)
    const imported = scope === this.emptyScope && !isTracked ? this.importedName(schema) : undefined
    if (imported !== undefined) {
      return `${imported}${CHECK}`
    }
    const byScope = getOrSet(this.namesBySchema, schema, () => new Map<Scope, Map<boolean, string>>())
    const names = getOrSet(byScope, scope, () => new Map<boolean, string>())
    const known = names.get(isTracked)
    if (known) {
      return known
    }
    const name = (!isTracked && this.takeRootName(schema)) || `check${this.functions.size + 1}`
    names.set(isTracked, name)
    this.functions.set(name, '')
    this.schemas.set(name, schema)
    if (isTracked) {
      this.tracked.add(name)
    }
    const [outerFunction, outerVariables, outerSize] = [this.current, this.variables, this.size]
    this.variables = 0
    this.size = 0
    this.current = name
    let body = ''
    try {
      body = this.check(schema, 'v', [], scope, isTracked ? 'u' : undefined)
    } catch (error) {
      if (!this.failed) {
        throw error
      }
      this.failed.set(name, {error})
    }
    this.current = outerFunction
    this.variables = outerVariables
    this.size = outerSize
    // (many projects make an unused parameter an error, unless it has such a name)
    const parameters = ['v: any', 'e?: any', 'p?: any', ...(isTracked ? ['u?: any'] : [])]
      .map(_ => (mentions(body, _[0]) ? _ : `_${_}`))
      .join(', ')
    this.functions.set(name, indent(`function ${name}(${parameters}): boolean {\n${body}return true\n}`))
    return name
  }

  /** (once: in another scope, it is another function) */
  private takeRootName(schema: unknown): string | undefined {
    const name = this.rootNames.get(schema)
    this.rootNames.delete(schema)
    return name
  }

  /** The function for a schema, to call with `v` */
  private functionOn(v: string, schema: unknown, scope: Scope, isTracked = false): string {
    const name = this.functionFor(schema, scope, isTracked)
    if (v === 'v' && this.functions.has(name)) {
      getOrSet(this.calls, this.current, () => new Set<string>()).add(name)
    }
    return name
  }

  /** (a type may well be called `Error` or `Set`, and its validator then has that name here) */
  private global(name: string): string {
    return this.exported.has(name) ? `globalThis.${name}` : name
  }

  private set(values: unknown[]): string {
    return this.constant(`new ${this.global('Set')}<any>(${literal(values)})`)
  }

  private constant(code: string): string {
    return getOrSet(this.constants, code, () => `c${this.constants.size + 1}`)
  }

  private variable(prefix: string): string {
    return `${prefix}${++this.variables}`
  }

  /** What dynamic references mean within a schema. The outermost schema with an anchor wins, so nothing is replaced */
  enter(schema: unknown, scope: Scope = this.emptyScope): Scope {
    const resource = this.isDynamic ? this.linked.resourceOf(schema) : undefined
    if (!resource) {
      return scope
    }
    const added = [...resource.dynamicAnchors].filter(([name]) => !scope.has(name)) as [string, unknown][]
    if (isPlainObject(resource.node) && (resource.node as Schema).$recursiveAnchor === true && !scope.has(RECURSIVE)) {
      added.push([RECURSIVE, resource.node])
    }
    if (!added.length) {
      return scope
    }
    const entries = [...scope, ...added].sort(([a], [b]) => (a < b ? -1 : 1))
    const key = JSON.stringify(entries.map(([name, node]) => [name, this.idOf(node)]))
    return getOrSet(this.scopes, key, () => new Map(entries))
  }

  private idOf(node: unknown): number {
    return getOrSet(this.nodeIds, node, () => this.nodeIds.size)
  }

  /** A schema in the one form that the rest of this knows, whichever of those that the drafts allow it is written in */
  private read(value: object): Schema {
    const schema = value as Schema
    if (this.read_.errors.has(schema)) {
      throw this.read_.errors.get(schema)
    }
    if (this.read_.schemas.has(schema)) {
      this.skipsFormats ||= this.read_.skipped.has(schema)
      return schema
    }
    this.read_.schemas.add(schema)
    try {
      return this.readNew(schema)
    } catch (e) {
      this.read_.errors.set(schema, e)
      throw e
    }
  }

  private readNew(schema: Schema): Schema {
    if (schema.required === (true as unknown)) {
      this.read_.markedRequired.add(schema)
    }
    for (const key of [...LISTS, ...MAPS]) {
      const held = schema[key] as unknown
      // (PHP and YAML write an empty map like an empty list, or as nothing at all)
      const isEmpty = held === null || (typeof held === 'object' && !Object.keys(held).length)
      const isForm = LISTS.includes(key) ? Array.isArray(held) : isPlainObject(held)
      if (held !== undefined && !isForm && (isEmpty || schema.tsType !== undefined)) {
        delete schema[key]
      }
    }
    for (const key of [...LISTS, ...MAPS, 'items', 'extends']) {
      const held = this.follow(schema[key])
      // (`items` and `extends` may be a schema too, with a `$ref` of its own)
      if (held !== schema[key] && (Array.isArray(held) || (key !== 'items' && key !== 'extends'))) {
        schema[key] = held
      }
    }
    if (typeof schema.required === 'string') {
      schema.required = [schema.required]
    }
    for (const key of [...LISTS, ...MAPS]) {
      const held = schema[key]
      const isList = LISTS.includes(key)
      // (draft 3 has `required: true` in the property itself)
      if (held !== undefined && !(isList ? Array.isArray(held) : isPlainObject(held)) && typeof held !== 'boolean') {
        throw this.wrongForm(schema, key, isList)
      }
      if (typeof held === 'boolean' && key !== 'required') {
        throw this.wrongForm(schema, key, isList)
      }
    }
    if (schema.extends !== undefined) {
      schema.allOf = [...listOf(schema.allOf), ...[schema.extends as unknown].flat()] as Schema['allOf']
      delete schema.extends
    }
    if (schema.format !== undefined && !isFormatChecked(schema, this.linked)) {
      if (this.linked.validateFormats == null && hasOwn(FORMATS, String(schema.format))) {
        this.read_.skipped.add(schema)
        this.skipsFormats = true
      }
      delete schema.format
    }
    const $schema = this.draftOf(schema) ?? ''
    // (they mean nothing in the drafts that are known to lack them)
    if (!LACKS_DRAFT_3.test($schema)) {
      if (typeof schema.divisibleBy === 'number') {
        schema.multipleOf ??= schema.divisibleBy
      }
      if (Array.isArray(schema.type) && (schema.type as unknown[]).some(isPlainObject)) {
        const anyOf = (schema.type as unknown[]).map(_ => (isPlainObject(_) ? _ : {type: _}))
        schema.allOf = [...listOf(schema.allOf), {anyOf}] as Schema['allOf']
        delete schema.type
      }
      const refused: unknown[] = [schema.disallow].flat()
      const isKnown = refused.every(
        _ => isPlainObject(_) || (typeof _ === 'string' && (_ === 'any' || hasOwn(TYPE_TESTS, _))),
      )
      const isMeant = schema.disallow !== undefined && /draft-0[1-3]/.test($schema)
      if (isMeant && !refused.every(_ => isPlainObject(_) || typeof _ === 'string')) {
        throw new UserError(`"disallow" must be a type, or a list of types and schemas`)
      }
      if (isKnown || isMeant) {
        const anyOf = refused.map(_ => (typeof _ === 'string' ? {type: _} : _))
        schema.allOf = [...listOf(schema.allOf), {not: {anyOf}}] as Schema['allOf']
        delete schema.disallow
      }
    }
    const needed = Object.entries(mapOf(schema.properties)).filter(([, _]) => this.isMarkedRequired(_))
    if (needed.length) {
      schema.required = [...new Set([...listOf(schema.required), ...needed.map(([name]) => name)])] as string[]
    }
    const lists = [schema.dependencies, schema.dependentRequired].flatMap(map =>
      Object.entries(mapOf(map)).map(([name, needs]) => ({map, name, needs})),
    )
    for (const {map, name, needs} of lists) {
      const held = this.follow(needs)
      if (typeof needs === 'string' || Array.isArray(held)) {
        Object.defineProperty(map, name, {
          configurable: true,
          enumerable: true,
          value: typeof needs === 'string' ? [needs] : held,
          writable: true,
        })
      }
    }
    return schema
  }

  private wrongForm(schema: Schema, key: string, isList: boolean): UserError {
    const pointer = [...(this.linked.pointerOf(schema) ?? []), key].map(_ => `/${_}`).join('')
    return new UserError(`"#${pointer}" must be ${isList ? 'a list' : 'an object'}, so there is no validator for it`)
  }

  /** What a value is, if a `$ref` stands for it */
  private follow(value: unknown): unknown {
    return [...this.steps(value)].pop()
  }

  /** A value, and what each `$ref` leads to from there */
  private steps(value: unknown): Set<unknown> {
    const steps = new Set([value])
    while (isPlainObject(value) && typeof (value as Schema).$ref === 'string') {
      value = this.linked.links.get((value as Schema).$ref!)?.target?.node
      if (value === undefined || steps.has(value)) {
        break
      }
      steps.add(value)
    }
    return steps
  }

  private isMarkedRequired(property: unknown): boolean {
    return [...this.steps(property)].some(
      _ => this.read_.markedRequired.has(_) || (isPlainObject(_) && (_ as Schema).required === (true as unknown)),
    )
  }

  /** What a schema refers to, if anything */
  private targetsOf(schema: Schema, scope: Scope): unknown[] {
    const targets: unknown[] = []
    if (typeof schema.$ref === 'string') {
      const link = this.linked.links.get(schema.$ref)
      if (!link?.target) {
        throw link?.error ?? new UserError(`Unable to follow $ref ${JSON.stringify(schema.$ref)}`)
      }
      targets.push(link.target.node)
    }
    const dynamic = this.linked.dynamicLinks.get(schema)
    if (dynamic instanceof Error) {
      throw dynamic
    }
    if (dynamic) {
      targets.push(dynamic.anchor === undefined ? dynamic.node : (scope.get(dynamic.anchor) ?? dynamic.node))
    }
    return targets
  }

  /** How much code a schema needs, roughly. A reference counts as heavy, as it may lead back here */
  private weigh(schema: unknown): number {
    if (!isPlainObject(schema)) {
      return 0
    }
    const known = this.weights.get(schema)
    if (known !== undefined) {
      return known
    }
    this.weights.set(schema, MAX_WEIGHT) // (a schema that a program made may hold itself)
    let weight = 1
    for (const child of childrenOf(this.read(schema as object))) {
      weight += hasReference(child) ? 5 : this.weigh(child)
    }
    this.weights.set(schema, weight)
    return weight
  }

  private isInlined(schema: Schema, v: string): boolean {
    return (
      (v === 'v' || this.weigh(schema) <= MAX_WEIGHT) &&
      (this.size < MAX_INLINE || !ASSERTIONS.some(_ => hasOwn(schema, _)))
    )
  }

  /** Statements that return `false` for an invalid value, or with `e` add what is wrong to it */
  private check(
    value: unknown,
    v: string,
    path: Path,
    outer: Scope,
    u?: string,
    {isRequired = false, given}: Known = {},
  ): string {
    if (value === false) {
      return this.fail('"is not allowed"', path)
    }
    if (!isPlainObject(value)) {
      return ''
    }
    const schema = this.read(value as object)
    const scope = this.enter(schema, outer)
    if (!this.isInlined(schema, v)) {
      return this.call(this.functionOn(v, schema, scope, u !== undefined), v, path, u)
    }
    this.size++

    // What `unevaluated…` is about is what this schema says, and not what those around it say
    const hasUnevaluated = 'unevaluatedProperties' in schema || 'unevaluatedItems' in schema
    const said = hasUnevaluated ? this.findSaid(schema, scope, true) : undefined
    const own = hasUnevaluated && (u || !said) ? this.variable('u') : u

    let code = own && own !== u ? `const ${own} = evaluated()\n` : ''
    const targets = this.targetsOf(schema, scope)
    if (hasUnevaluated || (targets.length && ASSERTIONS.filter(_ => hasOwn(schema, _)).length > 1)) {
      this.revisiting.add(this.current)
    }
    for (const target of targets) {
      code +=
        !hasReference(target) && this.weigh(target) <= 2
          ? this.check(target, v, path, scope, own, {given})
          : this.call(this.functionOn(v, target, scope, own !== undefined), v, path, own)
    }
    code += this.byType(schema, v, path, scope, own, {isRequired, given})
    if (hasUnevaluated) {
      const inner = this.unevaluated(schema, v, path, scope, own, said)
      // (if no member of a union fits, it isn't known which keys those that were meant would allow. And after another
      // error, it isn't known which conditions the value was meant to meet)
      if (own && inner) {
        const before = this.variable('n')
        const isKnown = `!${own}.isUnsure && !(${own}.isPartial && e && e.length > ${before})`
        code = `const ${before} = e ? e.length : 0\n${code}if (${isKnown}) {\n${inner}}\n`
      } else {
        code += inner
      }
      if (own && u && own !== u) {
        code += `addEvaluated(${u}, ${own})\n`
      }
    }
    if (isLimited(schema)) {
      code = `if (isString(${v}) && ${this.tooLong(schema, v, path)}else {\n${code}}\n`
    }
    // (`nullable` is from OpenAPI. As in the types, it adds null to all that the rest allows)
    return schema.nullable === true && code ? `if (${v} !== null) {\n${code}}\n` : code
  }

  /** The rest of a condition, and what to do then */
  private tooLong({maxLength}: Schema, v: string, path: Path): string {
    // (a character is one or two in `length`, so counting them is seldom needed)
    const failure = this.fail(`"must have at most ${count(maxLength!, 'character')}"`, path)
    return `${v}.length > ${maxLength} && size(${v}) > ${maxLength}) ${failure}`
  }

  private fail(message: string, path: Path, extra = ''): string {
    return `{ if (!e) return false; fail(e, ${message}, ${['p', ...path].join(', ')})${extra} }\n`
  }

  private call(name: string, v: string, path: Path, u?: string): string {
    const at = path.length ? `e && [...p, ${path.join(', ')}]` : 'p'
    return `if (!${name}(${v}, e, ${at}${u ? `, ${u}` : ''})) return false\n`
  }

  /** The type, `enum` and `const`, and then what only matters for values of one type */
  private byType(
    schema: Schema,
    v: string,
    path: Path,
    scope: Scope,
    u: string | undefined,
    {isRequired, given}: Known,
  ): string {
    const types = typesOf(schema)
    const left = types && given ? commonTypes(types, given) : (types ?? given)
    const message = types && JSON.stringify(`must be ${orList(types.map(_ => TYPE_NAMES[_]))}`)
    const failure = message && this.fail(isRequired ? `missing(${v}, ${message})` : message, path)
    if (failure && !left!.length) {
      return failure
    }
    const kinds = left && new Set(left.map(_ => (_ === 'integer' ? 'number' : _)))
    const groups = (
      [
        ['object', () => this.object(schema, v, path, scope, u)],
        ['array', () => this.array(schema, v, path, scope, u)],
        ['string', () => this.string(schema, v, path)],
        ['number', () => this.number(schema, v, path)],
      ] as const
    )
      .filter(([type]) => !kinds || kinds.has(type))
      .map(([type, print]) => [type, print()] as const)
      .filter(([, code]) => code)
    const inner =
      this.literals(schema, v, path) +
      groups.map(([type, code]) => (kinds?.size === 1 ? code : `if (${TYPE_TESTS[type](v)}) {\n${code}}\n`)).join('') +
      this.applicators(schema, v, path, scope, u, left)
    return failure && !(given && isWithin(given, types))
      ? `if (!(${typeTest(types, v)})) ${failure}${inner && `else {\n${inner}}\n`}`
      : inner
  }

  private literals(schema: Schema, v: string, path: Path): string {
    let code = ''
    if (hasOwn(schema, 'const')) {
      code += `if (!(${this.isOneOf([schema.const], v)})) ${this.kind(`must be ${show(schema.const)}`, path)}`
    }
    if (Array.isArray(schema.enum)) {
      const shown = schema.enum.slice(0, 20).map(show)
      const message = `must be ${schema.enum.length > 1 ? 'one of ' : ''}${shown.join(', ')}`
      code += `if (!(${this.isOneOf(schema.enum, v)})) ${this.kind(message + (schema.enum.length > 20 ? ', …' : ''), path)}`
    }
    return code
  }

  /** (which of several schemas a value is meant for is mostly said by a `const` or `enum`) */
  private kind(message: string, path: Path): string {
    return this.fail(literal(message), path, '; e[e.length - 1].isKind = true')
  }

  private isOneOf(values: unknown[], v: string): string {
    const primitives = values.filter(_ => typeof _ !== 'object' || _ === null)
    const rest = values.filter(_ => typeof _ === 'object' && _ !== null)
    const tests =
      primitives.length > 8 ? [`${this.set(primitives)}.has(${v})`] : primitives.map(_ => `${v} === ${literal(_)}`)
    return [...tests, ...rest.map(_ => `equal(${v}, ${this.constant(literal(_))})`)].join(' || ') || 'false'
  }

  private string(schema: Schema, v: string, path: Path): string {
    let code = ''
    const {minLength, maxLength, pattern} = schema
    if (typeof minLength === 'number' && minLength > 0) {
      const isShort =
        minLength <= 1 ? `${v}.length < ${minLength}` : `${v}.length < ${minLength * 2} && size(${v}) < ${minLength}`
      code += `if (${isShort}) ${this.fail(`"must have at least ${count(minLength, 'character')}"`, path)}`
    }
    if (typeof pattern === 'string') {
      code += `if (!${this.pattern(pattern)}.test(${v})) ${this.fail(literal(`must match the pattern ${pattern}`), path)}`
    }
    if (schema.format !== undefined) {
      const [check, message] = FORMATS[schema.format]
      code += `if (!${check}(${v})) ${this.fail(literal(`must be ${message}`), path)}`
    }
    // (a pattern may take long for a long text, so it only gets one that isn't)
    if (typeof maxLength === 'number' && !isLimited(schema)) {
      code = `if (${this.tooLong(schema, v, path)}${code && `else {\n${code}}\n`}`
    }
    return code
  }

  private pattern(pattern: string): string {
    // Many schemas have escapes that only the syntax without the `u` flag allows, such as `\-`. But without it, `.` is half
    // an emoji, and `\p{L}` means something else and isn't an error
    const cleaned = withoutNeedlessEscapes(pattern)
    const isUnicode = /\\(?:p\{|P\{|u\{)/.test(pattern)
    for (const [source, flags] of [
      [pattern, 'u'],
      ...(cleaned === undefined ? [] : [[cleaned, 'u']]),
      ...(isUnicode ? [] : [[pattern, '']]),
    ]) {
      try {
        new RegExp(source, flags)
        return this.constant(`new ${this.global('RegExp')}(${literal(source)}, "${flags}")`)
      } catch {
        // (the next one may do)
      }
    }
    throw new UserError(`${JSON.stringify(pattern)} is not a regular expression that JavaScript knows`)
  }

  private number(schema: Schema, v: string, path: Path): string {
    let code = ''
    const {minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf} = schema
    const compare = (operator: string, limit: unknown) => {
      if (typeof limit === 'number') {
        code += `if (!(${v} ${operator} ${limit})) ${this.fail(`"must be ${operator} ${limit}"`, path)}`
      }
    }
    compare(exclusiveMinimum === true ? '>' : '>=', minimum)
    compare(exclusiveMaximum === true ? '<' : '<=', maximum)
    compare('>', exclusiveMinimum)
    compare('<', exclusiveMaximum)
    if (typeof multipleOf === 'number' && multipleOf > 0) {
      const isMultiple = multipleOf === 1 ? `isInteger(${v})` : `isMultiple(${v}, ${multipleOf})`
      code += `if (!${isMultiple}) ${this.fail(`"must be a multiple of ${multipleOf}"`, path)}`
    }
    return code
  }

  private object(schema: Schema, v: string, path: Path, scope: Scope, u?: string): string {
    let code = ''
    const properties = mapOf(schema.properties)
    const patterns = mapOf(schema.patternProperties)
    const {additionalProperties, propertyNames, minProperties, maxProperties} = schema
    const required = new Set<string>(Array.isArray(schema.required) ? schema.required : [])
    const names = Object.keys(properties)
    if (Object.keys(patterns).length > (names.length ? 0 : 1)) {
      this.revisiting.add(this.current)
    }
    const isSplit = names.length > MAX_PROPERTIES
    for (let i = 0; isSplit && i < names.length; i += MAX_PROPERTIES) {
      const some = names.slice(i, i + MAX_PROPERTIES)
      const part = {
        properties: Object.fromEntries(some.map(_ => [_, properties[_]])),
        required: some.filter(_ => required.has(_)),
      }
      code += this.call(this.functionOn(v, part, scope, u !== undefined), v, path, u)
    }

    const isClosed = additionalProperties === false && !Object.keys(patterns).length && !u
    // Counting keys is cheaper than looking at each: only if there are more than those that we know, one is unknown
    const known = isClosed && names.length && !isSplit && propertyNames === undefined ? this.variable('n') : undefined
    if (known) {
      code += `let ${known} = ${names.filter(_ => required.has(_)).length}\n`
    }
    const missing = (name: string) => this.fail('"is required"', [...path, literal(name)])
    for (const name of isSplit ? [] : names) {
      const property = properties[name]
      const isRequired = required.has(name)
      const keys = [...path, literal(name)]
      const x = this.variable('x')
      const isTypeEnough =
        isRequired &&
        isPlainObject(property) &&
        typesOf(this.read(property as object)) &&
        !hasReference(property) &&
        this.isInlined(property as Schema, x)
      const inner = this.check(property, x, keys, scope, undefined, {
        isRequired: Boolean(isTypeEnough),
      })
      const present =
        (known && !isRequired ? `${known}++\n` : '') + (u ? `${u}.names.add(${literal(name)})\n` : '') + inner
      if (isTypeEnough) {
        code += declare(x, get(v, name), present)
      } else if (present || isRequired) {
        const isNamed = mentions(inner, x)
        const [declaration, x_] = isNamed ? [`const ${x} = ${get(v, name)}\n`, x] : ['', get(v, name)]
        code += isRequired
          ? `${declaration}if (${x_} === undefined) ${missing(name)}${present && `else {\n${present}}\n`}`
          : `${declaration}if (${x_} !== undefined) {\n${present}}\n`
      }
    }
    const unlisted = [...required].filter(_ => !hasOwn(properties, _))
    if (unlisted.length > MAX_PROPERTIES) {
      const name = this.variable('k')
      const failure = this.fail('"is required"', [...path, name])
      code += `for (const ${name} of ${this.constant(literal(unlisted))}) if (own(${v}, ${name}) === undefined) ${failure}`
    } else {
      unlisted.forEach(_ => (code += `if (${get(v, _)} === undefined) ${missing(_)}`))
    }

    // One loop over the keys, for everything that needs one
    const k = this.variable('k')
    const at = [...path, k]
    let loop = propertyNames === undefined ? '' : this.check(propertyNames, k, at, scope)
    const patternNames = Object.keys(patterns)
    const others =
      additionalProperties === undefined || additionalProperties === true
        ? ''
        : this.check(additionalProperties, `${v}[${k}]`, at, scope)
    const isMatched = others && patternNames.length ? this.variable('m') : undefined
    const isAnyEvaluated = u && additionalProperties !== undefined
    if (isMatched) {
      loop += `let ${isMatched} = false\n`
    }
    for (const pattern of patternNames) {
      const inner =
        (isMatched ? `${isMatched} = true\n` : '') +
        (u && !isAnyEvaluated ? `${u}.names.add(${k})\n` : '') +
        this.check(patterns[pattern], `${v}[${k}]`, at, scope)
      if (inner) {
        loop += `if (${this.pattern(pattern)}.test(${k})) {\n${inner}}\n`
      }
    }
    if (others) {
      const isKnown = names.length
        ? names.length > 12
          ? `!${this.set(names)}.has(${k})`
          : names.map(_ => `${k} !== ${literal(_)}`).join(' && ')
        : 'true'
      loop += `if (${isMatched ? `!${isMatched} && ` : ''}${isKnown}) {\n${others}}\n`
    }
    if (loop) {
      const each = `for (const ${k} of keysOf(${v})) {\n${loop}}\n`
      // (to say all that is wrong, look at each: the count is off if a property is missing)
      code += known ? `if (e || keysOf(${v}).length !== ${known}) ${each}` : each
    }
    if (isAnyEvaluated) {
      code += `${u}.all = true\n`
    }

    for (const [limit, operator, words] of [
      [minProperties, '<', 'at least'],
      [maxProperties, '>', 'at most'],
    ] as const) {
      if (typeof limit === 'number') {
        const failure = this.fail(`"must have ${words} ${count(limit, 'property', 'properties')}"`, path)
        code += `if (keysOf(${v}).length ${operator} ${limit}) ${failure}`
      }
    }
    // (each map by itself: two of them may have the same name)
    const dependencies = ['dependencies', 'dependentRequired', 'dependentSchemas'].flatMap(key => {
      const entries = Object.entries(mapOf(schema[key]))
      for (let i = MAX_PROPERTIES; i < entries.length; i += MAX_PROPERTIES) {
        const part = {[key]: Object.fromEntries(entries.slice(i, i + MAX_PROPERTIES))}
        code += this.part(part, v, path, scope, u)
      }
      return entries.slice(0, MAX_PROPERTIES)
    })
    for (const [name, needs] of dependencies) {
      if (!Array.isArray(needs)) {
        this.revisiting.add(this.current)
      }
      const inner = Array.isArray(needs)
        ? needs
            .map(
              _ =>
                `if (${get(v, _)} === undefined) ${this.fail(literal(`is required with ${show(name)}`), [...path, literal(_)])}`,
            )
            .join('')
        : this.check(needs, v, path, scope, u, {given: ['object']})
      code += u && inner && !Array.isArray(needs) ? `${u}.isPartial = true\n` : ''
      code += inner && `if (${get(v, name)} !== undefined) {\n${inner}}\n`
    }
    return code
  }

  private array(schema: Schema, v: string, path: Path, scope: Scope, u?: string): string {
    let code = ''
    const {items, minItems, maxItems, uniqueItems, contains} = schema
    const first: unknown[] = Array.isArray(schema.prefixItems) ? schema.prefixItems : Array.isArray(items) ? items : []
    const rest = Array.isArray(items) ? schema.additionalItems : items
    for (const [limit, operator, words] of [
      [minItems, '<', 'at least'],
      [maxItems, '>', 'at most'],
    ] as const) {
      if (typeof limit === 'number') {
        code += `if (${v}.length ${operator} ${limit}) ${this.fail(`"must have ${words} ${count(limit, 'item')}"`, path)}`
      }
    }
    // (in a part, `true` stands for the items that the others check)
    const checked = first.map((item, i) => [item, i] as const).filter(([_]) => _ !== true)
    for (let i = MAX_PROPERTIES; i < checked.length; i += MAX_PROPERTIES) {
      const prefixItems: unknown[] = first.map(() => true)
      checked.slice(i, i + MAX_PROPERTIES).forEach(([item, at]) => (prefixItems[at] = item))
      code += this.part({prefixItems}, v, path, scope)
    }
    checked.slice(0, MAX_PROPERTIES).forEach(([item, i]) => {
      const x = this.variable('x')
      const inner = this.check(item, x, [...path, `${i}`], scope)
      code += inner && `if (${v}.length > ${i}) {\n${declare(x, `${v}[${i}]`, inner)}}\n`
    })
    if (rest !== undefined && rest !== true) {
      const [i, x] = [this.variable('i'), this.variable('x')]
      const inner = this.check(rest, x, [...path, i], scope)
      code +=
        inner && `for (let ${i} = ${first.length}; ${i} < ${v}.length; ${i}++) {\n${declare(x, `${v}[${i}]`, inner)}}\n`
    }
    if (u && (first.length || rest !== undefined)) {
      code += `${u}.count = ${rest === undefined ? `${this.global('Math')}.max(${u}.count, ${first.length})` : '1 / 0'}\n`
    }
    if (contains !== undefined) {
      this.revisiting.add(this.current)
      const minContains = typeof schema.minContains === 'number' ? schema.minContains : 1
      const maxContains = typeof schema.maxContains === 'number' ? schema.maxContains : undefined
      const [n, i] = [this.variable('n'), this.variable('i')]
      const isCounted = u && !this.isDraft2019(schema)
      code += isCounted ? `${u}.isPartial = true\n` : ''
      const found = isCounted ? `{ ${n}++; ${u}.indexes.add(${i}) }` : `${n}++`
      code += `let ${n} = 0\nfor (let ${i} = 0; ${i} < ${v}.length; ${i}++) if (${this.test(contains, `${v}[${i}]`, scope)}) ${found}\n`
      const isWrong =
        maxContains === undefined ? `${n} < ${minContains}` : `${n} < ${minContains} || ${n} > ${maxContains}`
      const range = maxContains === undefined ? `at least ${minContains}` : `${minContains} to ${maxContains}`
      if (minContains > 0 || maxContains !== undefined) {
        code += `if (${isWrong}) ${this.fail(`"must have ${range} of the items that its schema looks for"`, path)}`
      }
    }
    if (uniqueItems === true) {
      code += `if (!unique(${v})) ${this.fail('"must not have the same item twice"', path)}`
    }
    return code
  }

  private isDraft2019(schema: Schema): boolean {
    return Boolean(this.draftOf(schema)?.includes('2019-09'))
  }

  private draftOf(schema: Schema): string | undefined {
    return draftOf(schema, this.linked)
  }

  private applicators(
    schema: Schema,
    v: string,
    path: Path,
    scope: Scope,
    u: string | undefined,
    given: string[] | undefined,
  ): string {
    let code = ''
    const members = listOf(schema.allOf)
    if (members.length || schema.not !== undefined || schema.if !== undefined) {
      this.revisiting.add(this.current)
    }
    for (const member of members) {
      code += this.check(member, v, path, scope, u, {given})
    }
    for (const key of ['anyOf', 'oneOf'] as const) {
      if (Array.isArray(schema[key])) {
        code += this.choice(schema[key]!, key, v, path, scope, u, given)
      }
    }
    if (schema.not !== undefined) {
      code += `if (${this.test(schema.not, v, scope)}) ${this.fail('"is not allowed"', path)}`
    }
    if (schema.if !== undefined && (schema.then !== undefined || schema.else !== undefined || u)) {
      const [yes, no] = [schema.then, schema.else].map(_ => this.check(_ ?? true, v, path, scope, u, {given}))
      if (yes || no || u) {
        code += u ? `${u}.isPartial = true\n` : ''
        code += `if (${this.testTracked(schema.if, v, scope, u)}) {\n${yes}}${no && ` else {\n${no}}`}\n`
      }
    }
    return code
  }

  /** A check of the same value by a function of its own */
  private part(schema: unknown, v: string, path: Path, scope: Scope, u?: string): string {
    return this.call(this.functionOn(v, schema, scope, u !== undefined), v, path, u)
  }

  private choice(
    members: unknown[],
    key: 'anyOf' | 'oneOf',
    v: string,
    path: Path,
    scope: Scope,
    u: string | undefined,
    given: string[] | undefined,
  ): string {
    const isObject = given?.length === 1 && given[0] === 'object'
    const isLarge = members.length > MAX_MEMBERS
    const byTag = members.length > 1 ? this.tagsOf(members, scope, isObject) : undefined
    if (byTag) {
      const {name, tags} = byTag
      const cases = members.map((member, i) => {
        const labels = [...tags[i]].map(_ => `case ${literal(_)}: `).join('')
        return `${labels}{\n${this.check(member, v, path, scope, u, {given: ['object']})}break\n}\n`
      })
      const message = `must be one of ${tags.flatMap(_ => [..._].map(show)).join(', ')}`
      const tag = this.variable('x')
      const failure = this.fail(
        `missing(${tag}, ${literal(message)})`,
        [...path, literal(name)],
        '; e[e.length - 1].isKind = true',
      )
      const code = `const ${tag} = ${get(v, name)}\nswitch (${tag}) {\n${cases.join('')}default: ${failure}${u ? `${u}.isUnsure = true\n` : ''}}\n`
      return isObject
        ? `{\n${code}}\n`
        : `if (!(${TYPE_TESTS.object(v)})) ${this.fail('"must be an object"', path)}else {\n${code}}\n`
    }
    const at = path.length ? `[...p, ${path.join(', ')}]` : 'p'
    const all = () => `[${members.map(_ => this.functionFor(_, scope)).join(', ')}]`
    const none = () => {
      const simple = members.map(_ => this.describe(_))
      if (simple.every(_ => _ !== undefined)) {
        const words = [...new Set(simple as string[])]
        const shown = words.length > 20 ? `one of ${words.slice(0, 20).join(', ')}, …` : orList(words)
        return this.fail(literal(`must be ${shown}`), path)
      }
      return `{ if (!e) return false; closest(${v}, e, ${at}, ${all()}) }\n`
    }
    const unsure = (n: string) => (u ? `if (!${n}) ${u}.isUnsure = true\n` : '')
    const literals = members.map(_ => this.literalsOf(_))
    const values = literals.flatMap(_ => _ ?? [])
    if (literals.every(_ => _ !== undefined) && (key === 'anyOf' || new Set(values).size === values.length)) {
      return `if (!(${this.isOneOf(values, v)})) ${none()}`
    }
    this.revisiting.add(this.current)
    if (isLarge) {
      const n = this.variable('n')
      const functions = `[${members.map(_ => this.functionOn(v, _, scope, u !== undefined)).join(', ')}]`
      const own = this.variable('u')
      const each = u
        ? `{ const ${own} = evaluated(); if (_(${v}, undefined, undefined, ${own})) { ${n}++; addEvaluated(${u}, ${own}) } }`
        : `if (_(${v}) && ++${n} > ${key === 'anyOf' ? 0 : 1}) break`
      const isTwice = key === 'oneOf' ? `else if (${n} > 1) ${this.fail(TWICE, path)}` : ''
      return `let ${n} = 0\nfor (const _ of ${functions}) ${each}\nif (!${n}) ${none()}${isTwice}${unsure(n)}`
    }
    if (key === 'anyOf') {
      if (u) {
        // (each has a say in what is evaluated, so all are tried)
        const n = this.variable('n')
        return `let ${n} = 0\n${members.map(_ => `if (${this.testTracked(_, v, scope, u)}) ${n}++\n`).join('')}if (!${n}) ${none()}${unsure(n)}`
      }
      const tests = members.map(_ => this.test(_, v, scope))
      return tests.includes('true') ? '' : `if (!(${tests.join(' || ') || 'false'})) ${none()}`
    }
    const n = this.variable('n')
    const tries = members.map(_ => `if (${this.testTracked(_, v, scope, u)}) ${n}++\n`).join('')
    return `let ${n} = 0\n${tries}if (${n} === 0) ${none()}else if (${n} > 1) ${this.fail(TWICE, path)}${unsure(n)}`
  }

  /** The property that says which of several schemas an object is for, if there is one, and its values for each */
  private tagsOf(
    members: unknown[],
    scope: Scope,
    isObject: boolean,
  ): {name: string; tags: Set<unknown>[]} | undefined {
    const candidates = members.map(_ => this.requiredLiterals(_, scope, isObject))
    for (const name of candidates[0]?.keys() ?? []) {
      const tags = candidates.map(_ => _?.get(name))
      if (tags.every(_ => _ !== undefined)) {
        const size = tags.reduce((sum, _) => sum + _!.size, 0)
        if (new Set(tags.flatMap(_ => [..._!])).size === size) {
          return {name, tags: tags as Set<unknown>[]}
        }
      }
    }
    return undefined
  }

  /** The properties that an object must have with one of a few values. Undefined if other values than objects are valid */
  private requiredLiterals(value: unknown, scope: Scope, isObject: boolean): Map<string, Set<unknown>> | undefined {
    const byScope = getOrSet(this.tagged, value, () => new Map())
    const known = getOrSet(byScope, scope, () => new Map())
    if (!known.has(isObject)) {
      known.set(isObject, undefined) // (for a schema that leads back to itself)
      known.set(isObject, this.findLiterals(value, scope, isObject))
    }
    return known.get(isObject)
  }

  private findLiterals(value: unknown, outer: Scope, isObject: boolean): Map<string, Set<unknown>> | undefined {
    if (!isPlainObject(value) || (!isObject && (value as Schema).nullable === true)) {
      return undefined
    }
    const schema = this.read(value as object)
    const scope = this.enter(schema, outer)
    const found = new Map<string, Set<unknown>>()
    let isObjectHere = isObject || isObjectOnly(schema)
    for (const part of [...this.targetsOf(schema, scope), ...listOf(schema.allOf)]) {
      const inner = this.requiredLiterals(part, scope, isObjectHere)
      if (inner) {
        isObjectHere = true
        inner.forEach((values, name) => found.set(name, values))
      }
    }
    if (!isObjectHere) {
      return undefined
    }
    const properties = mapOf(schema.properties)
    for (const name of Array.isArray(schema.required) ? schema.required : []) {
      const property = properties[name] as Schema
      if (!hasOwn(properties, name) || !isPlainObject(property) || property.nullable === true) {
        continue
      }
      const values = hasOwn(property, 'const') ? [property.const] : this.read(property).enum
      if (Array.isArray(values) && values.length && values.every(_ => _ === null || typeof _ !== 'object')) {
        found.set(name, new Set(values))
      }
    }
    return found
  }

  /** All values of a schema that is no more than a list of a few, if they are no objects */
  private literalsOf(value: unknown): unknown[] | undefined {
    if (!isPlainObject(value) || (value as Schema).nullable === true) {
      return undefined
    }
    const schema = this.read(value as object)
    const [key, ...others] = ASSERTIONS.filter(_ => hasOwn(schema, _))
    const values = key === 'const' ? [schema.const] : key === 'enum' ? schema.enum : undefined
    return !others.length && values?.every(_ => _ === null || typeof _ !== 'object') ? values : undefined
  }

  /** What a schema that is only a type or literals allows, in words */
  private describe(value: unknown): string | undefined {
    if (!isPlainObject(value)) {
      return undefined
    }
    const schema = this.read(value as object)
    const keys = ASSERTIONS.filter(_ => hasOwn(schema, _))
    if (keys.length !== 1 || (schema.nullable === true && keys[0] !== 'type')) {
      return undefined
    }
    return keys[0] === 'type'
      ? orList(typesOf(schema)!.map(_ => TYPE_NAMES[_]))
      : keys[0] === 'const'
        ? show(schema.const)
        : keys[0] === 'enum' && schema.enum!.length <= 20
          ? orList(schema.enum!.map(show))
          : undefined
  }

  /** An expression for whether a value is valid */
  private test(value: unknown, v: string, outer: Scope): string {
    if (!isPlainObject(value)) {
      return String(value !== false)
    }
    const schema = this.read(value as object)
    const keys = ASSERTIONS.filter(_ => hasOwn(schema, _))
    if (keys.every(_ => _ === 'type' || _ === 'enum' || _ === 'const')) {
      const types = typesOf(schema)
      const tests = [
        ...(types ? [typeTest(types, v)] : []),
        ...(hasOwn(schema, 'const') ? [this.isOneOf([schema.const], v)] : []),
        ...(Array.isArray(schema.enum) ? [this.isOneOf(schema.enum, v)] : []),
      ]
      const test = tests.map(_ => `(${_})`).join(' && ')
      return !test ? 'true' : schema.nullable === true ? `(${v} === null || ${test})` : `(${test})`
    }
    const scope = this.enter(schema, outer)
    const [target, ...others] = keys.length === 1 && schema.nullable !== true ? this.targetsOf(schema, scope) : []
    return target !== undefined && !others.length
      ? hasReference(target)
        ? `${this.functionOn(v, target, scope)}(${v})`
        : this.test(target, v, scope)
      : `${this.functionOn(v, schema, scope)}(${v})`
  }

  /** The same, which also adds what a valid value is evaluated by to `u` */
  private testTracked(value: unknown, v: string, scope: Scope, u?: string): string {
    if (!u || !isPlainObject(value)) {
      return this.test(value, v, scope)
    }
    const name = this.functionOn(v, value, scope, true)
    // (a schema that fails has no say)
    const own = this.variable('u')
    return `(() => { const ${own} = evaluated(); return ${name}(${v}, undefined, undefined, ${own}) && addEvaluated(${u}, ${own}) })()`
  }

  private saidBy(value: unknown, scope: Scope): Said | undefined {
    const byScope = getOrSet(this.said, value, () => new Map<Scope, Said | undefined>())
    if (!byScope.has(scope)) {
      byScope.set(scope, undefined) // (for a schema that leads back to itself)
      byScope.set(scope, this.findSaid(value, scope))
    }
    return byScope.get(scope)
  }

  /** @param isRoot whether to leave out the `unevaluated…` of `value` itself */
  private findSaid(value: unknown, outer: Scope, isRoot = false): Said | undefined {
    const said: Said = {names: new Set(), patterns: new Set(), items: 0, isAllProperties: false}
    if (!isPlainObject(value)) {
      return said
    }
    const schema = this.read(value as object)
    const scope = this.enter(schema, outer)
    Object.keys(mapOf(schema.properties)).forEach(_ => said.names.add(_))
    Object.keys(mapOf(schema.patternProperties)).forEach(_ => said.patterns.add(_))
    said.isAllProperties =
      schema.additionalProperties !== undefined || (!isRoot && schema.unevaluatedProperties !== undefined)
    const {items, prefixItems, additionalItems, unevaluatedItems} = schema
    said.items =
      (items !== undefined && (!Array.isArray(items) || additionalItems !== undefined)) ||
      (!isRoot && unevaluatedItems !== undefined)
        ? Infinity
        : Array.isArray(items)
          ? items.length
          : listOf(prefixItems).length
    if (schema.contains !== undefined && !this.isDraft2019(schema)) {
      return undefined
    }
    for (const part of [...this.targetsOf(schema, scope), ...listOf(schema.allOf)]) {
      const inner = this.saidBy(part, scope)
      if (!inner) {
        return undefined
      }
      inner.names.forEach(_ => said.names.add(_))
      inner.patterns.forEach(_ => said.patterns.add(_))
      said.isAllProperties ||= inner.isAllProperties
      said.items = Math.max(said.items, inner.items)
    }
    const sometimes = [
      ...listOf(schema.anyOf),
      ...listOf(schema.oneOf),
      ...['if', 'then', 'else'].map(_ => schema[_]),
      ...Object.values(mapOf(schema.dependentSchemas)),
      ...Object.values(mapOf(schema.dependencies)),
    ]
    for (const part of sometimes) {
      const inner = this.saidBy(part, scope)
      const isNew =
        !inner ||
        (!said.isAllProperties &&
          (inner.isAllProperties ||
            [...inner.names].some(_ => !said.names.has(_)) ||
            [...inner.patterns].some(_ => !said.patterns.has(_)))) ||
        inner.items > said.items
      if (isNew) {
        return undefined
      }
    }
    return said
  }

  private unevaluated(schema: Schema, v: string, path: Path, scope: Scope, u?: string, said?: Said): string {
    let code = ''
    const {unevaluatedProperties, unevaluatedItems} = schema
    if (unevaluatedProperties !== undefined && !said?.isAllProperties) {
      const k = this.variable('k')
      const inner = this.check(unevaluatedProperties, `${v}[${k}]`, [...path, k], scope)
      const isLeft = said
        ? [
            ...(said.names.size ? [`!${this.set([...said.names])}.has(${k})`] : []),
            ...[...said.patterns].map(_ => `!${this.pattern(_)}.test(${k})`),
          ].join(' && ') || 'true'
        : `!${u}.names.has(${k})`
      if (inner) {
        const isObject = `${said ? '' : `!${u}.all && `}${TYPE_TESTS.object(v)}`
        code += `if (${isObject}) for (const ${k} of keysOf(${v})) if (${isLeft}) {\n${inner}}\n`
      }
    }
    if (unevaluatedProperties !== undefined && u) {
      code += `${u}.all = true\n`
    }
    if (unevaluatedItems !== undefined && said?.items !== Infinity) {
      const i = this.variable('i')
      const inner = this.check(unevaluatedItems, `${v}[${i}]`, [...path, i], scope)
      const start = said ? said.items : `${u}.count`
      const isLeft = said ? '' : `if (!${u}.indexes.has(${i})) `
      if (inner) {
        code += `if (isArray(${v})) for (let ${i} = ${start}; ${i} < ${v}.length; ${i}++) ${isLeft}{\n${inner}}\n`
      }
    }
    if (unevaluatedItems !== undefined && u) {
      code += `${u}.count = 1 / 0\n`
    }
    return code
  }
}

/** `e`, which then says which file it is about */
function named(e: unknown, file: string): unknown {
  try {
    return throwNamed(e, file)
  } catch (e) {
    return e
  }
}

function withoutStrings(code: string): string {
  return code.replace(/"(?:[^"\\]|\\.)*"/g, '""')
}

/** Whether code uses a variable */
function mentions(code: string, variable: string): boolean {
  return new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)${variable}(?![\\w$])`).test(withoutStrings(code))
}

/** `code`, with a constant for it if it uses that */
function declare(name: string, value: string, code: string): string {
  return mentions(code, name) ? `const ${name} = ${value}\n${code}` : code
}

/** Every line is a statement, or the start or end of a block */
function indent(code: string): string {
  let depth = 0
  return code
    .split('\n')
    .map(line => {
      depth -= line.startsWith('}') ? 1 : 0
      const indented = '  '.repeat(depth) + line
      depth += line.endsWith('{') ? 1 : 0
      return indented
    })
    .join('\n')
}

function getOrSet<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let value = map.get(key)
  if (value === undefined) {
    map.set(key, (value = make()))
  }
  return value
}

/** Functions in groups that call each other in a circle, most with only one. Each comes after those that it calls */
function groupsIn(callees: Map<string, string[]>): string[][] {
  const found: string[][] = []
  const order = new Map<string, number>()
  const path: string[] = []
  const onPath = new Set<string>()
  /** @returns the first function on the path that this one leads back to */
  const visit = (name: string): number => {
    const own = order.size
    order.set(name, own)
    path.push(name)
    onPath.add(name)
    let first = own
    for (const callee of callees.get(name)!) {
      if (!order.has(callee)) {
        first = Math.min(first, visit(callee))
      } else if (onPath.has(callee)) {
        first = Math.min(first, order.get(callee)!)
      }
    }
    if (first === own) {
      const group = path.splice(path.lastIndexOf(name))
      group.forEach(_ => onPath.delete(_))
      found.push(group)
    }
    return first
  }
  callees.forEach((_, name) => order.has(name) || visit(name))
  return found
}

/** The `$schema` that counts for a schema */
function draftOf(schema: Schema, linked: Linked): string | undefined {
  const resource = linked.resourceOf(schema)
  const $schema =
    (resource?.node as Schema)?.$schema ??
    (resource?.document.root as Schema)?.$schema ??
    linked.draftFor?.(resource?.document.root)
  return typeof $schema === 'string' ? $schema : undefined
}

/** The drafts and dialects that have no `format` checked */
export const LEAVES_FORMATS = /draft\/20\d\d|spec\.openapis\.org/

/** Those that are known to lack what draft 3 has: it means nothing in there */
export const LACKS_DRAFT_3 = /draft-0[4-9]|draft\/20\d\d|spec\.openapis\.org/

/** Whether the keywords that two schemas share mean the same in the draft of each. (`isFormatChecked` tells for `format`) */
export function areReadAlike(a: object, b: object, linked: Linked): boolean {
  const [$schema, other] = [a, b].map(_ => draftOf(_ as Schema, linked) ?? '')
  const {contains, disallow, divisibleBy, type} = a as Schema
  const isOfDraft3 = divisibleBy !== undefined || disallow !== undefined || listOf(type).some(isPlainObject)
  return (
    $schema === other ||
    ((!isOfDraft3 ||
      (LACKS_DRAFT_3.test($schema) === LACKS_DRAFT_3.test(other) &&
        /draft-0[1-3]/.test($schema) === /draft-0[1-3]/.test(other))) &&
      (contains === undefined || $schema.includes('2019-09') === other.includes('2019-09')))
  )
}

/**
 * Whether the validators check the `format` of a schema. By default, that is up to its draft: up to draft 7, validators
 * should do so (https://json-schema.org/draft-07/draft-handrews-json-schema-validation-01#section-7.2), and from 2019-09
 * on, they must not (https://json-schema.org/draft/2020-12/json-schema-validation#section-7.2.1)
 */
export function isFormatChecked(schema: object, linked: Linked): boolean {
  const {format} = schema as Schema
  const $schema = draftOf(schema as Schema, linked) ?? ''
  return (
    typeof format === 'string' &&
    hasOwn(FORMATS, format) &&
    // (up to draft 3, a time has no time zone)
    !(format === 'time' && /draft-0[1-3]/.test($schema)) &&
    (linked.validateFormats ?? !LEAVES_FORMATS.test($schema))
  )
}

/**
 * A regular expression without the backslashes that only the older syntax allows, such as before a quote. Undefined if it
 * would mean something else: `a{1\,2}` without its backslash, or half an emoji, which never matches with the `u` flag
 */
function withoutNeedlessEscapes(pattern: string): string | undefined {
  let isInClass = false
  let isSame = true
  const [high, low] = ['\\\\u[dD][89abAB][\\da-fA-F]{2}', '\\\\u[dD][c-fC-F][\\da-fA-F]{2}']
  const parts = new RegExp(`${high}${low}|(${high}|${low})|(\\{\\d*)\\\\,|\\\\([^])|[[\\]]`, 'g')
  const cleaned = pattern.replace(parts, (match, half?: string, brace?: string, escaped?: string) => {
    if (half !== undefined || (brace !== undefined && !isInClass)) {
      isSame = false
      return match
    }
    if (brace !== undefined) {
      return `${brace},`
    }
    if (escaped === undefined) {
      // (or a whole emoji, which may be anywhere)
      isInClass = match === '[' || (isInClass && match !== ']')
      return match
    }
    return /[A-Za-z0-9^$\\.*+?()[\]{}|/]/.test(escaped) || (isInClass && escaped === '-') ? match : escaped
  })
  return isSame ? cleaned : undefined
}

/** Whether `maxLength` has to be checked before anything else, as there may be a pattern that takes long somewhere */
function isLimited(schema: Schema): boolean {
  return (
    typeof schema.maxLength === 'number' &&
    (hasReference(schema) || ['allOf', 'anyOf', 'oneOf', 'not', 'if'].some(_ => hasOwn(schema, _)))
  )
}

function mapOf(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? (value as Record<string, unknown>) : {}
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function hasReference(schema: unknown): boolean {
  return isPlainObject(schema) && ['$ref', '$dynamicRef', '$recursiveRef'].some(_ => hasOwn(schema, _))
}

function childrenOf(schema: Schema): unknown[] {
  return [
    ...['properties', 'patternProperties', 'dependentSchemas', 'dependencies'].flatMap(_ =>
      Object.values(mapOf(schema[_])),
    ),
    ...['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items'].flatMap(_ => listOf(schema[_])),
    ...[
      'additionalProperties',
      'items',
      'additionalItems',
      'contains',
      'not',
      'if',
      'then',
      'else',
      'propertyNames',
    ].map(_ => schema[_]),
    ...['unevaluatedProperties', 'unevaluatedItems'].map(_ => schema[_]),
  ]
}

/** (`nullable` is from OpenAPI, and our types follow it) */
function typesOf(schema: Schema): string[] | undefined {
  if (schema.type === undefined) {
    return undefined
  }
  const types = [schema.type].flat().flatMap(_ => (_ === 'any' ? Object.keys(TYPE_TESTS) : _)) as string[]
  const unknown = types.find(_ => !hasOwn(TYPE_TESTS, _))
  if (unknown !== undefined) {
    throw new UserError(`${JSON.stringify(unknown)} is not a type that JSON Schema has`)
  }
  return [...new Set(schema.nullable === true ? [...types, 'null'] : types)]
}

function isWithin(types: string[], others: string[]): boolean {
  return types.every(_ => others.includes(_) || (_ === 'integer' && others.includes('number')))
}

function commonTypes(some: string[], others: string[]): string[] {
  return [...some.filter(_ => isWithin([_], others)), ...others.filter(_ => !some.includes(_) && isWithin([_], some))]
}

function isObjectOnly(schema: Schema): boolean {
  const types = typesOf(schema)
  return types?.length === 1 && types[0] === 'object'
}

function typeTest(types: string[], v: string): string {
  return types.length === 1 ? TYPE_TESTS[types[0]](v) : types.map(_ => `(${TYPE_TESTS[_](v)})`).join(' || ')
}

/** A value from a schema as code. Schemas may come from strangers, so this is the only way for one into the output */
function literal(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(literal).join(', ')}]`
  }
  if (value instanceof Date) {
    return literal(value.toJSON()) // (from YAML)
  }
  if (typeof value === 'object' && value !== null) {
    // (in brackets, `__proto__` is a key like any other)
    return `{${Object.entries(value)
      .map(([key, _]) => `[${literal(key)}]: ${literal(_)}`)
      .join(', ')}}`
  }
  // (a program may pass a schema with `undefined` in it, which has no JSON)
  return (JSON.stringify(value) ?? 'undefined')
    .replace(/[\u2028\u2029]/g, _ => (_ === '\u2028' ? '\\u2028' : '\\u2029'))
    .replace(/<(?=[!/])/g, '\\u003c') // (in a page, `</script>` would end it, even in a string)
}

/** Reads a property. (JSON may well have a key that every object inherits, such as `constructor`) */
function get(v: string, name: string): string {
  const read = /^[A-Za-z_$][\w$]*$/.test(name) ? `${v}.${name}` : `${v}[${literal(name)}]`
  return PROTOTYPE_KEYS.has(name) ? `own(${v}, ${literal(name)})` : read
}

function show(value: unknown): string {
  const text = JSON.stringify(value) ?? 'undefined'
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

function orList(words: string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`
}
