import type {Options} from './'
import type {LinkedJSONSchema} from './types/JSONSchema'
import {hasOwn, isPlainObject} from './utils'

/*
 * With the `keywordComments` option, what a schema says that no TypeScript type can show goes in a comment, as JSDoc
 * tags with the names of the keywords: `@minimum 0`.
 *
 * A tag in a description means something to whoever wrote it, so the generator and `assignNames` are careful with those
 * (see `hasTag`). Ours must not count as one, or a comment about limits would change where other comments go, and which
 * types get a name. So until they are printed, ours start with a `MARK`.
 */
const MARK = '\0'
const TAG_LINES = /\n*^\0@.*$/gm

const isNumber = (_: unknown) => typeof _ === 'number'
const isTrue = (_: unknown) => _ === true

/** The keywords, in the order they are printed, and the values that say something */
const KEYWORDS: Record<string, (value: unknown, options: Options) => boolean> = {
  default: _ => _ !== undefined,
  examples: _ => Array.isArray(_) && _.length > 0,
  // (the type shows a format that `formatTypes` lists)
  format: (_, {formatTypes}) => typeof _ === 'string' && /^[\w.-]+$/.test(_) && !hasOwn(formatTypes, _),
  pattern: _ => typeof _ === 'string' && _ !== '',
  minLength: isNumber,
  maxLength: isNumber,
  minimum: isNumber,
  maximum: isNumber,
  exclusiveMinimum: _ => isNumber(_) || isTrue(_), // in draft 4, a boolean next to `minimum`
  exclusiveMaximum: _ => isNumber(_) || isTrue(_),
  multipleOf: isNumber,
  uniqueItems: isTrue,
  minProperties: isNumber,
  maxProperties: isNumber,
}

/** The description of `schema` with the tags at its end. Undefined if there are none */
export function describeKeywords(schema: LinkedJSONSchema, options: Options): string | undefined {
  const nullable = unwrapNullable(schema)
  const tags = Object.entries(KEYWORDS)
    .flatMap(([keyword, isSaid]) => {
      const from = [schema, nullable].find(_ => _ && hasOwn(_, keyword) && isSaid(_[keyword], options))
      return from ? `${MARK}@${keyword} ${textOf(keyword, from[keyword])}` : []
    })
    .join('\n')
  if (!tags || !schema.description) {
    return tags || undefined
  }
  // (the normalizer may have added a `@maxItems` already)
  const hasTags = /(^|\n)@(min|max)Items \d+$/.test(schema.description)
  return schema.description + (hasTags ? '\n' : '\n\n') + tags
}

/**
 * What may be null besides a number, string or boolean: `nullable: true` has become an `anyOf` by now. There is no place
 * for a comment on such a member of a union, and what it says about the other values is as true of the whole
 */
function unwrapNullable({anyOf}: LinkedJSONSchema): LinkedJSONSchema | undefined {
  if (!Array.isArray(anyOf) || anyOf.length !== 2 || !anyOf.every(isPlainObject)) {
    return undefined
  }
  const [member, ...others] = anyOf.filter(_ => _.type !== 'null')
  const isUnnamed = member && member.title === undefined && member.$id === undefined
  return isUnnamed && !others.length && ['boolean', 'integer', 'number', 'string'].includes(String(member.type))
    ? member
    : undefined
}

/**
 * The value on one line that neither ends the comment nor starts another tag. It has to stay true, so this only uses
 * escapes that mean the same character, both in a regular expression and in a JSON string.
 */
function textOf(keyword: string, value: unknown): string {
  const text = keyword === 'pattern' || keyword === 'format' ? String(value) : JSON.stringify(value)
  return text
    .replace(/\\[^\n\r\u2028\u2029]|\\?([\n\r\u2028\u2029])/g, (match, lineBreak?: string) =>
      lineBreak ? '\\u' + lineBreak.charCodeAt(0).toString(16).padStart(4, '0') : match,
    )
    .replace(/\*\//g, '*\\/')
    .replace(/(\s)@/g, '$1\\u0040')
}

/** (A schema's description may not be a string. That is reported elsewhere, if at all) */
function tagsIn(comment: unknown): string[] {
  return ((typeof comment === 'string' && comment.match(TAG_LINES)) || []).map(_ => _.trimStart())
}

/** `comment`, about an array's items, as part of the comment on the array: there, a tag would be about the array */
export function inlineKeywordTags(comment: string): string {
  const tags = tagsIn(comment)
  if (!tags.length) {
    return comment
  }
  const rest = withoutKeywordTags(comment)
  const limits = tags.map(_ => _.slice(MARK.length + 1)).join(', ')
  return rest ? `${rest} (${limits})` : limits
}

/** `comment` with `text` added: before the tags, since what follows a tag is read as the text of that tag */
export function addBeforeKeywordTags(comment: string, text: string): string {
  const tags = tagsIn(comment)
  return tags.length
    ? [withoutKeywordTags(comment), text, tags.join('\n')].filter(Boolean).join('\n\n')
    : comment + '\n\n' + text
}

/** The tags that all of `comments` have, for the comment of a type that stands for several: it has the limits of each */
export function sharedKeywordTags(comments: (string | undefined)[]): string {
  const [first, ...others] = comments.map(tagsIn)
  return first.filter(tag => others.every(_ => _.includes(tag))).join('\n')
}

export function withoutKeywordTags(comment: string): string {
  return comment.replace(TAG_LINES, '')
}

/** `comment` as it is to be printed */
export function unmarkKeywordTags(comment: string): string {
  return comment.replace(/^\0@/gm, '@')
}
