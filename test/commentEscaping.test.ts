import {describe, expect, test} from 'bun:test'
import ts from 'typescript'
import {compile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

const BREAKOUT = '*/ */ export const escaped = 1; /*'

// Text from the schema that ends its comment early is read as code
suite('text from the schema stays inside the comment it is printed in', () => {
  test.each<[string, object]>([
    ['description', {type: 'object', description: BREAKOUT}],
    ['description of a property', {type: 'object', properties: {a: {type: 'string', description: BREAKOUT}}}],
    ['minItems', {type: 'array', items: {type: 'string'}, minItems: BREAKOUT}],
    ['maxItems', {type: 'array', items: {type: 'string'}, maxItems: BREAKOUT}],
    ['patternProperties key', {type: 'object', patternProperties: {[BREAKOUT]: {type: 'string'}}}],
  ])('%s', async (_, schema) => {
    const output = await compile({...schema, title: 'Test'} as JSONSchema, 'Test', {bannerComment: ''})
    expect(output).toContain('export const escaped')
    expect(new Bun.Transpiler({loader: 'ts'}).scan(output).exports).not.toContain('escaped')
    expect(output.replace(/\/\*[^]*?\*\//g, '')).not.toContain('escaped')
  })

  test('a pattern with several `*/` compiles', async () => {
    const schema = {
      title: 'Test',
      type: 'object',
      additionalProperties: false,
      patternProperties: {'^a*/b*/c$': {type: 'string'}},
    }
    expect(await compile(schema as JSONSchema, 'Test')).toContain('via the `patternProperty` "^a*\\/b*\\/c$".')
  })
})

// TypeScript reads `@word` after a space or at the start of a line as the next tag, and ends the description there
suite('names with `@` in a description', () => {
  async function read(description: string, more: object = {}) {
    const properties = {a: {type: 'string', description, ...more}}
    const output = await compile({title: 'Test', type: 'object', properties} as JSONSchema, 'Test', {bannerComment: ''})
    let property: ts.Node | undefined
    const visit = (node: ts.Node): void => {
      property ??= ts.isPropertySignature(node) ? node : undefined
      ts.forEachChild(node, visit)
    }
    visit(ts.createSourceFile('test.ts', output, ts.ScriptTarget.Latest, true))
    const [comment] = ts.getJSDocCommentsAndTags(property!)
    return {text: comment.comment, tags: ts.getJSDocTags(property!).map(_ => _.tagName.text)}
  }

  test.each([
    ['Use @nx/js, or @types/node.', 'Use `@nx/js`, or `@types/node`.'],
    ['Skip decorators (@Name, @Input() and so on)', 'Skip decorators (@Name, `@Input`() and so on)'],
    ['Reports the use of @deprecated functions.', 'Reports the use of `@deprecated` functions.'],
    ['Installs (e.g. @types/react) for you', 'Installs (e.g. `@types/react`) for you'],
    ['@nx/js or\n@nx/node', '`@nx/js` or\n`@nx/node`'],
    ['Runs `nx@20` as me@example.com, or `@nx/js`', 'Runs `nx@20` as me@example.com, or `@nx/js`'],
    ['See {@link https://example.com}', undefined],
  ])('%j is one text', async (description, expected) => {
    const {tags, text} = await read(description)
    expect(tags).toEqual([])
    if (expected !== undefined) {
      expect(text).toBe(expected)
    }
  })

  test('tags of the author stay tags', async () => {
    expect((await read('Text\n@see b\n@since 1')).tags).toEqual(['see', 'since'])
    expect((await read('The tool to use. @deprecated Use b.')).tags).toEqual(['deprecated'])
    expect((await read('The size. @default 5', {default: 4})).tags).toEqual(['default'])
  })

  test('the default is printed if the description only mentions the tag', async () => {
    expect(await read('Needs a @default tag', {default: 'x'})).toEqual({
      text: 'Needs a `@default` tag',
      tags: ['default'],
    })
  })
})
