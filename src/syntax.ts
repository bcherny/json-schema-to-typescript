import {JSONSchema4Object, JSONSchema4Type} from 'json-schema'
import type {KeyTemplate} from './keyPatterns'
import {align, Doc, fluid, group, hardline, ifBreak, indent, join, line, softline, Style, widthOf} from './layout'
import {isPlainObject} from './objects'

/**
 * The parts that the generated TypeScript is made of, and where each may have line breaks. That is where
 * Prettier has them, so that its users can format generated files along with their own without a change:
 * test/layout.test.ts compares the two.
 */

/** A type, and what decides how it is printed as a part of others */
export interface TypeText {
  doc: Doc
  /**
   * What it is, as far as that matters: `reference` is a name, `unary` starts with an operator such as `keyof`, and
   * `unknown` is a text (a `tsType`) that may be anything
   */
  kind: 'intersection' | 'null' | 'object' | 'other' | 'reference' | 'unary' | 'union' | 'unknown'
  /** The comment that belongs right before it */
  comment?: Doc
  /** Of a union: its members */
  members?: TypeText[]
  /** Of a union: it is never split over lines, since that wouldn't help (`{…} | null`) */
  isHugged?: boolean
}

export function keyword(name: string): TypeText {
  return {doc: name, kind: name === 'null' ? 'null' : 'other'}
}

export function reference(name: string): TypeText {
  return {doc: name, kind: 'reference'}
}

/** `type` with its comment, if any, on the lines before it */
function withComment({comment, doc}: Pick<TypeText, 'comment' | 'doc'>): Doc {
  return comment === undefined ? doc : [comment, hardline, doc]
}

/** `type` after the `: ` of a property */
function inline(type: TypeText): Doc {
  const doc = withComment(type)
  return type.kind === 'union' && !type.isHugged ? group(indent([softline, doc])) : doc
}

/** `(A | B)`. A comment goes inside. */
export function parenthesize(type: TypeText): TypeText {
  const hasOwnLines = type.comment !== undefined || (type.kind === 'union' && !type.isHugged)
  const doc = hasOwnLines ? group([indent([softline, withComment(type)]), softline]) : type.doc
  return {doc: ['(', doc, endsInLineComment(type.doc) ? hardline : '', ')'], kind: 'other'}
}

/** `type` as a member of a union or intersection, or before `[]` or `?`: in parentheses if it needs them there */
function operand(type: TypeText, isMember = true): TypeText {
  const {comment, doc, kind} = type
  const needsParentheses =
    kind === 'union' || kind === 'intersection' || kind === 'unknown' || (kind === 'unary' && !isMember)
  return needsParentheses ? commentOutside(type) : {comment, doc, kind}
}

/** `type` in parentheses, but its comment before them */
function commentOutside(type: TypeText): TypeText {
  return {...parenthesize({...type, comment: undefined}), comment: type.comment}
}

/** `A[]` */
export function arrayOf(type: TypeText, isReadonly = false): TypeText {
  const {comment, doc} = operand(type, false)
  return isReadonly
    ? {doc: ['readonly ', withComment({comment, doc}), '[]'], kind: 'unary'}
    : {comment, doc: [doc, '[]'], kind: 'other'}
}

/** `...A[]` */
export function rest(type: TypeText): TypeText {
  const {comment, doc} = arrayOf(type)
  return {comment, doc: ['...', doc], kind: 'other'}
}

/** `A?` */
export function optional(type: TypeText): TypeText {
  const {comment, doc} = operand(type, false)
  return {comment, doc: [doc, '?'], kind: 'other'}
}

/** `[A, B]` */
export function tuple(items: TypeText[], style: Style, isReadonly = false): TypeText {
  const docs = items.map(item => {
    if (items.length > 1 && item.kind === 'union' && !item.isHugged) {
      const {comment, doc} = commentBeforeUnion(item)
      return withComment({
        comment,
        doc: group([indent([ifBreak(['(', softline]), doc]), softline, ifBreak(')')]),
      })
    }
    return endsInLineComment(item.doc) ? withComment(commentOutside(item)) : withComment(item)
  })
  const doc = items.length
    ? group(['[', indent([softline, join([',', line], docs)]), trailingComma(style), softline, ']'])
    : '[]'
  return isReadonly ? {doc: ['readonly ', doc], kind: 'unary'} : {doc, kind: 'other'}
}

/** `A | B`, or a line for each, behind a `|`, if they don't fit on one or have comments */
export function union(types: TypeText[]): TypeText {
  const members = types.map(_ => operand(commentBeforeUnion(_)))
  // The first one's comment goes before the union, which doesn't need lines of its own for it
  const [{comment}] = members
  const hasComments = members.some((_, i) => i > 0 && _.comment !== undefined)
  const main = members.find(_ => _.kind === 'object' || _.kind === 'reference')
  if (!hasComments && main && members.every(_ => _ === main || _.kind === 'null')) {
    return {comment, doc: join(' | ', docsOf(members)), isHugged: true, kind: 'union', members}
  }
  const doc = members.map(({comment, doc}, i) => [
    i === 0 ? ifBreak('| ') : [line, comment === undefined ? '' : [comment, hardline], '| '],
    align(doc),
  ])
  return {doc: withComment({comment, doc: group(doc)}), kind: 'union', members}
}

function docsOf(types: TypeText[]): Doc[] {
  return types.map(_ => _.doc)
}

/** `type`, with the comment of a union's first member as its own */
function commentBeforeUnion(type: TypeText): TypeText {
  const [first, ...others] = type.members ?? []
  return first?.comment === undefined || type.comment !== undefined
    ? type
    : {...union([{...first, comment: undefined}, ...others]), comment: first.comment}
}

/** `A & B`. Next to an object, a member stays on the line that the object ends or starts on. */
export function intersection(types: TypeText[]): TypeText {
  const members = types.map(_ => operand(commentBeforeUnion(_)))
  let isIndented = false
  const doc = members.map((member, i): Doc => {
    if (i === 0) {
      return member.doc
    }
    const [isObject, isAfterObject] = [member.kind === 'object', members[i - 1].kind === 'object']
    if ((!isObject && !isAfterObject) || (member.comment !== undefined && !(isObject && isAfterObject))) {
      return indent([' &', line, withComment(member)])
    }
    if (isObject && isAfterObject) {
      return [' & ', isIndented ? indent(withComment(member)) : withComment(member)]
    }
    isIndented ||= i > 1
    return [' & ', i > 1 ? indent(member.doc) : member.doc]
  })
  return {comment: members[0].comment, doc: group(doc), kind: 'intersection'}
}

/** A property, with its value's type */
export interface MemberText {
  comment?: Doc
  /** Everything before the `:` */
  head: Doc
  type: TypeText
}

/** `[k: string]`, or ``[k: `x-${string}`]`` for the keys of `types` only */
export function indexSignature(types: readonly KeyTemplate[] = []): Doc {
  const keys = types.map(_ => keyword(templateLiteral(_)))
  const type = keys.length > 1 ? inline(union(keys)) : (keys[0]?.doc ?? 'string')
  return ['[', group([indent([softline, 'k: ', type]), softline]), ']']
}

/** `x-${string}` in backticks */
function templateLiteral(key: KeyTemplate): string {
  const parts = key.map(_ => (typeof _ === 'string' ? escapeTemplate(_) : '${string}'))
  return `\`${parts.join('')}\``
}

function escapeTemplate(text: string): string {
  return JSON.stringify(text)
    .slice(1, -1)
    .replace(/\\"/g, '"')
    .replace(/`|\$(?=\{|$)/g, '\\$&')
}

/** `{a: A; b: B}`, on one line only if `mayFitOnLine` and it does */
export function object(
  members: MemberText[],
  {bracketSpacing, objectWrap, semi}: Style,
  mayFitOnLine = objectWrap === 'collapse',
): TypeText {
  if (members.length === 0) {
    return {doc: '{}', kind: 'object'}
  }
  const separator = semi ? ';' : ifBreak('', ';')
  const last = semi ? ifBreak(';') : ''
  const docs = members.map(({comment, head, type}, i) => [
    comment === undefined ? '' : [comment, hardline],
    head,
    ': ',
    inline(type),
    mayTerminate(type.doc) ? (i < members.length - 1 ? separator : last) : '',
  ])
  const edge = bracketSpacing ? line : softline
  const mustBreak = !mayFitOnLine || members.some(({type}) => endsInLineComment(type.doc))
  return {doc: group(['{', indent([edge, join(line, docs)]), edge, '}'], mustBreak), kind: 'object'}
}

/**
 * A JSON value (of a `const`, or an `enum` member) as the type of exactly that value: what
 * `JSON.stringify` prints, written as TypeScript writes types, except for an empty object anywhere
 * in it. The type `{}` admits any non-nullish value, not just the empty object, so that is spelled
 * as the closed empty object.
 */
export function literal(value: JSONSchema4Type, style: Style): TypeText {
  if (Array.isArray(value)) {
    return tuple(
      value.map(_ => literal(_ ?? null, style)),
      style,
    )
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value as JSONSchema4Object).filter(([, _]) => JSON.stringify(_) !== undefined)
    const names = propertyNames(
      entries.map(([key]) => key),
      style,
    )
    const members = entries.map(([, _], i) => ({head: names[i], type: literal(_ as JSONSchema4Type, style)}))
    return object(members.length ? members : [{head: indexSignature(), type: keyword('never')}], style, true)
  }
  return keyword(scalar(value, style))
}

function scalar(value: unknown, style: Style): string {
  const json = String(JSON.stringify(value))
  // (`1e+21` is `1e21` to Prettier. A date, as from YAML, is a string in JSON.)
  return json.startsWith('"') ? quote(JSON.parse(json), style) : json.replace('e+', 'e')
}

/**
 * `export const ASchema: T = {…}`
 *
 * @param ajvType the type for Ajv, if it is for that. The schema is cast to it, since it can't express all schemas
 */
export function schemaConstant(name: string, schema: unknown, ajvType: string | undefined, style: Style): Doc {
  const type =
    ajvType ??
    (typeof schema === 'boolean'
      ? 'boolean'
      : object([{head: '[keyword: string]', type: keyword('any')}], style, true).doc)
  const value = [jsonValue(schema, style), ajvType ? ' as any' : '', style.semi ? ';' : '']
  return [`export const ${name}: `, type, ' =', type === 'boolean' ? [' ', value] : fluid(value)]
}

/** What `JSON.stringify` prints, written as code that gives that value */
function jsonValue(value: unknown, style: Style): Doc {
  if (Array.isArray(value)) {
    return arrayValue(value, style)
  }
  if (!isPlainObject(value)) {
    return scalar(value ?? null, style)
  }
  const entries = Object.entries(value as object).filter(([, _]) => JSON.stringify(_) !== undefined)
  if (!entries.length) {
    return '{}'
  }
  const names = propertyNames(
    entries.map(([key]) => key),
    style,
  )
  const docs = entries.map(([key, _], i) => {
    // (without the brackets, it would set the prototype)
    const name = key === '__proto__' ? `[${quote(key, style)}]` : names[i]
    const doc = jsonValue(_, style)
    // Prettier puts what doesn't fit on the next line, but no short values, or where that wins next to nothing
    const isShort = key !== '__proto__' && widthOf(name) < style.tabWidth + 3
    const mayMove = !isShort && typeof _ !== 'boolean' && !(typeof _ === 'number' && _ >= 0)
    return [name, ':', mayMove ? fluid(doc) : [' ', doc]]
  })
  const edge = style.bracketSpacing ? line : softline
  return group(['{', indent([edge, join([',', line], docs)]), trailingComma(style), edge, '}'])
}

function arrayValue(values: unknown[], style: Style): Doc {
  if (!values.length) {
    return '[]'
  }
  // TypeScript compares each object in a list with each other one, and gives up at about 1,000 of them. Not with an `any`
  const isLong = values.length > 500 && values.some(_ => typeof _ === 'object' && _ !== null)
  const docs = values.map((_, i) => [
    jsonValue(_, style),
    isLong && i === 0 ? ' as any' : '',
    i < values.length - 1 ? ',' : '',
  ])
  // Prettier has as many numbers on a line as fit
  const isFilled = values.length > 1 && values.every(_ => typeof _ === 'number')
  const items = docs.map((_, i) => (i === 0 ? _ : isFilled ? group([line, _]) : [line, _]))
  const sizeOf = (_: unknown) => (typeof _ === 'object' && _ !== null ? Object.keys(_).length : 0)
  const mustBreak =
    values.length > 1 && values.every(_ => sizeOf(_) > 1 && Array.isArray(_) === Array.isArray(values[0]))
  return group(['[', indent([softline, items]), trailingComma(style), softline, ']'], mustBreak)
}

/** A string literal, in the quotes that take the fewest escapes */
export function quote(text: string, {singleQuote}: Style): string {
  const json = JSON.stringify(text)
  const double = text.split('"').length - 1
  const single = text.split("'").length - 1
  if (singleQuote ? single > double : single >= double) {
    return json
  }
  // (one escape at a time, so that `\\"` is a backslash and then a quote)
  return `'${json.slice(1, -1).replace(/\\.|'/g, _ => (_ === '\\"' ? '"' : _ === "'" ? "\\'" : _))}'`
}

/** What can be an identifier in every version of JavaScript: ES5 allows fewer characters than later ones */
const IDENTIFIER = /^(?!.*[\u{10000}-\u{10ffff}])[\p{L}\p{Nl}$_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$]*$/u

/** The names of an object's properties (or an enum's members) as they are written: bare if they can be, else quoted */
export function propertyNames(names: string[], style: Style, areNumbersBare = false): string[] {
  const isNumber = (name: string) => areNumbersBare && /^(?:0|[1-9]\d{0,14})$/.test(name)
  const quoteAll = style.quoteProps === 'consistent' && names.some(_ => !IDENTIFIER.test(_) && !isNumber(_))
  return names.map(_ => (isNumber(_) || (IDENTIFIER.test(_) && !quoteAll) ? _ : quote(_, style)))
}

/** The block comment of these lines */
export function blockComment(lines: string[]): Doc {
  // (two spaces at the end of a line are a line break in Markdown, which editors show comments as)
  const trim = (line: string) => line.trimEnd() + (line.endsWith('  ') ? '  ' : '')
  return join(hardline, ['/**', ...lines.map(_ => (_.trim() === '' ? ' *' : ' * ' + trim(_))), ' */'])
}

/** `export type A = B` */
export function typeAlias(name: string, type: TypeText, {semi}: Style): Doc {
  const end = semi && mayTerminate(type.doc) ? ';' : ''
  const head = `export type ${name} =`
  if (type.comment !== undefined || (type.kind === 'union' && !type.isHugged)) {
    return [group([head, indent([line, withComment(type)])]), end]
  }
  // (a longer `tsType` starts on the same line: it may well be one that has lines of its own)
  return [group([head, type.kind === 'unknown' ? [' ', type.doc] : fluid(type.doc)]), end]
}

/** `export interface A extends B {…}` */
export function interfaceDeclaration(name: string, bases: string[], body: TypeText): Doc {
  const head = `export interface ${name}`
  if (bases.length < 2) {
    return [head, bases.length ? ` extends ${bases[0]} ` : ' ', body.doc]
  }
  const list = group(indent([line, join([',', line], bases)]))
  return [group([head, indent([line, 'extends', list])]), ' ', body.doc]
}

/** `export enum A {…}` */
export function enumDeclaration(
  name: string,
  isConst: boolean,
  members: {name: string; value: Doc}[],
  style: Style,
): Doc {
  const head = `export ${isConst ? 'const ' : ''}enum ${name} `
  if (!members.length) {
    return head + '{}'
  }
  const docs = members.map(_ => [_.name, ' = ', _.value])
  return [head, group(['{', indent([line, join([',', line], docs)]), trailingComma(style), line, '}'], true)]
}

/** `import type {A, B as C} from "./d.js"` */
export function importNames(names: string[], from: string, style: Style, areTypes = true): Doc {
  const edge = style.bracketSpacing ? line : softline
  const list =
    names.length > 1
      ? group(['{', indent([edge, join([',', line], names)]), trailingComma(style), edge, '}'])
      : style.bracketSpacing
        ? `{ ${names[0]} }`
        : `{${names[0]}}`
  return [areTypes ? 'import type ' : 'import ', list, ' from ', quote(from, style), style.semi ? ';' : '']
}

/** `export import A = B`, by which an `enum` gets a second name, to use as a value too */
export function enumAlias(name: string, of: string, style: Style): Doc {
  return ['export import ', name, ' = ', of, style.semi ? ';' : '']
}

function trailingComma(style: Style): Doc {
  return style.trailingComma === 'none' ? '' : ifBreak(',')
}

/**
 * Text that TypeScript is to read as a type, from a `tsType` or `formatTypes`. It is printed as it is, so this only
 * finds out what is needed around it.
 */
export function verbatim(text: string): TypeText {
  const doc = text.replace(/\r\n?/g, '\n').trim()
  const members = unionOfNames(doc)
  return members.length > 1 ? union(members.map(verbatim)) : {doc, kind: kindOf(doc)}
}

/** The members of a bare union of names (`A | B`, `keyof A | null`), or else just `text` */
export function unionOfNames(text: string): string[] {
  return /^[\w$.\s|]+$/.test(text)
    ? text
        .split('|')
        .map(_ => _.trim().replace(/\s+/g, ' '))
        .filter(Boolean)
    : [text]
}

const KEYWORDS = new Set(
  'any bigint boolean never null number object string symbol this undefined unknown void'.split(' '),
)

function kindOf(text: string): TypeText['kind'] {
  if (/^[\w$.]+$/.test(text)) {
    return text === 'null' || text === 'void' ? 'null' : KEYWORDS.has(text) ? 'other' : 'reference'
  }
  // What is in quotes or brackets doesn't matter. (Template literals and comments are too much for this.)
  let bare = text.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '_').replace(/=>/g, '=')
  if (/[`/]/.test(bare)) {
    return /^`[^`]*`$/.test(text) ? 'other' : 'unknown'
  }
  for (let previous; previous !== bare;) {
    previous = bare
    bare = bare.replace(/<[^<>()[\]{}]*>|\([^<>()[\]{}]*\)|\[[^<>()[\]{}]*\]|\{[^<>()[\]{}]*\}/g, '#')
  }
  if (/^[\w$.#]+$/.test(bare)) {
    return text.startsWith('{') && bare === '#'
      ? 'object'
      : /^[\w$.]+#$/.test(bare) && text.endsWith('>')
        ? 'reference'
        : 'other'
  }
  return /^(?:keyof|readonly|typeof|unique) [\w$.# ]+$/.test(bare) ? 'unary' : 'unknown'
}

/** Whether what comes after `doc` on the same line may be in a comment. (A `//` in a template literal counts too.) */
function endsInLineComment(doc: Doc): boolean {
  return /\/\/[^\n]*$/.test(withoutStrings(endOf(doc)))
}

/**
 * Whether a `;` may follow a type: not if it already ends in one, or may end in a comment that
 * would swallow it (only a `tsType` can)
 */
function mayTerminate(doc: Doc): boolean {
  const text = endOf(doc)
  return !text.endsWith(';') && !(text.includes('/') && endsInLineComment(text))
}

/** The last string in `doc` */
function endOf(doc: Doc): string {
  while (Array.isArray(doc)) {
    doc = doc[doc.length - 1] ?? ''
  }
  return typeof doc === 'string' ? doc : ''
}

function withoutStrings(text: string): string {
  return text.includes('/') ? text.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '') : text
}
