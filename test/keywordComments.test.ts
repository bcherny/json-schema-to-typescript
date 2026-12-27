import {expect, test} from 'bun:test'
import ts from 'typescript'
import {compile} from '../src'

/** What TypeScript, and so an editor, reads in the comment on each property */
function readTags(code: string): Record<string, {text: string; tags: Record<string, string>}> {
  const found: Record<string, {text: string; tags: Record<string, string>}> = {}
  const visit = (node: ts.Node): void => {
    if (ts.isPropertySignature(node)) {
      const [doc] = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc)
      found[node.name.getText()] = {
        text: ts.getTextOfJSDocComment(doc?.comment) ?? '',
        tags: Object.fromEntries(
          ts.getJSDocTags(node).map(_ => [_.tagName.text, ts.getTextOfJSDocComment(_.comment) ?? '']),
        ),
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('a.ts', code, ts.ScriptTarget.Latest, true))
  return found
}

const compileProperties = async (properties: Record<string, object>, options = {}) =>
  readTags(
    await compile({type: 'object', additionalProperties: false, properties}, 'Test', {
      bannerComment: '',
      keywordComments: true,
      ...options,
    }),
  )

test('keywordComments: a value can be read back from its tag', async () => {
  const values = [
    0,
    false,
    null,
    '',
    'by @me',
    '*/',
    'a\n@b\r\n*/',
    '\\',
    '\u2028@x',
    {'*/': [' @a']},
    ['*/', {a: null}],
  ]
  const properties = Object.fromEntries(values.map((_, i) => [`p${i}`, {default: _, examples: [_]}]))
  const found = await compileProperties(properties)
  values.forEach((value, i) => {
    expect(Object.keys(found[`p${i}`].tags)).toEqual(['default', 'examples'])
    expect(JSON.parse(found[`p${i}`].tags.default)).toEqual(value)
    expect(JSON.parse(found[`p${i}`].tags.examples)).toEqual([value])
  })
})

test('keywordComments: a pattern still matches the same', async () => {
  const cases: [pattern: string, matches: string[], others: string[]][] = [
    ['^a*/b$', ['/b', 'aa/b'], ['a*b', 'ab']],
    ['^[*/]+$', ['*/', '/'], ['\\', 'a']],
    ['^\\*/$', ['*/'], ['/', '\\*/']],
    ['^by @\\w+$', ['by @me'], ['by me', 'by @']],
    ['^a\n@b$', ['a\n@b'], ['a@b', 'an@b']],
    ['^a\\\n@b$', ['a\n@b'], ['a\\\n@b']],
    ['^\\\\\n$', ['\\\n'], ['\n', '\\\\\n']],
    ['^[^@\\s]+@[^@\\s]+$', ['a@b'], ['a', 'a @b']],
  ]
  const found = await compileProperties(
    Object.fromEntries(cases.map(([pattern], i) => [`p${i}`, {type: 'string', pattern}])),
  )
  cases.forEach(([pattern, matches, others], i) => {
    expect(Object.keys(found[`p${i}`].tags)).toEqual(['pattern'])
    for (const regex of [pattern, found[`p${i}`].tags.pattern]) {
      expect(matches.filter(_ => new RegExp(regex).test(_))).toEqual(matches)
      expect(others.filter(_ => new RegExp(regex).test(_))).toEqual([])
    }
  })
})

test('keywordComments: other comments stay as they are without it', async () => {
  const limits = {minimum: 0, maximum: 9}
  const properties = {
    list: {type: 'array', uniqueItems: true, items: {type: 'number', description: 'Score', ...limits}},
    long: {type: 'array', maxItems: 300, uniqueItems: true, items: {type: 'number', title: 'Points', ...limits}},
    old: {type: 'number', description: 'Old score', deprecated: true, ...limits},
  }
  const before = await compileProperties(properties, {keywordComments: false})
  const after = await compileProperties(properties)
  expect(before.list).toEqual({text: 'Items: Score', tags: {}})
  expect(after.list).toEqual({text: 'Items: Score (minimum 0, maximum 9)', tags: {uniqueItems: 'true'}})
  expect(after.long.tags).toMatchObject({uniqueItems: 'true'})
  expect(before.old).toEqual({text: 'Old score', tags: {deprecated: ''}})
  expect(after.old).toEqual({text: 'Old score', tags: {deprecated: '', maximum: '9', minimum: '0'}})
})

test('keywordComments: does nothing by itself for a schema, or a list of properties, that has none of the keywords', async () => {
  const properties = {default: {type: 'string'}, examples: {type: 'array'}, pattern: {type: 'string', pattern: ''}}
  expect(await compileProperties(properties)).toEqual(await compileProperties(properties, {keywordComments: false}))
})

test('keywordComments: a type that stands for several only has the limits that they all have', async () => {
  const list = (minProperties: number, description?: string) => ({
    type: 'array',
    items: {title: 'Pair', type: 'object', description, minProperties, maxProperties: 9, properties: {}},
  })
  const compileLists = (properties: Record<string, object>) =>
    compile({type: 'object', properties}, 'Test', {
      additionalProperties: false,
      bannerComment: '',
      keywordComments: true,
    })
  const code = await compileLists({a: list(1, 'Two of them'), b: list(2, 'Two of them')})
  expect(code).toContain('/**\n * Two of them\n *\n * @maxProperties 9\n */\nexport interface Pair {')
  expect(code).not.toContain('@minProperties')
  expect(await compileLists({a: list(1), b: list(1)})).toContain('@minProperties 1\n * @maxProperties 9\n')
})

test('keywordComments: what may be null has the limits of its other type', async () => {
  const found = await compileProperties({
    type: {type: ['number', 'null'], minimum: 0},
    nullable: {type: 'number', nullable: true, minimum: 0, default: null},
    anyOf: {description: 'Age', default: 18, anyOf: [{type: 'null'}, {type: 'integer', minimum: 0, default: 1}]},
    others: {anyOf: [{type: 'number', minimum: 0}, {type: 'string'}]},
  })
  expect(found.type.tags).toEqual({minimum: '0'})
  expect(found.nullable.tags).toEqual({default: 'null', minimum: '0'})
  expect(found.anyOf).toEqual({text: 'Age', tags: {default: '18', minimum: '0'}})
  expect(found.others.tags).toEqual({})
})

test('keywordComments: leaves out a format that `formatTypes` shows, and values that say nothing', async () => {
  const properties = {
    shown: {type: 'string', format: 'date-time'},
    other: {type: 'string', format: 'email'},
    wrong: {type: 'number', minimum: '1', uniqueItems: 'yes', pattern: 5, exclusiveMaximum: false},
  }
  const found = await compileProperties(properties, {formatTypes: {'date-time': 'Date'}})
  expect(found.shown.tags).toEqual({})
  expect(found.other.tags).toEqual({format: 'email'})
  expect(found.wrong.tags).toEqual({})
})
