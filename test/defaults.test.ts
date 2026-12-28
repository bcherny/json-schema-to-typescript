import {describe, expect, test} from 'bun:test'
import ts from 'typescript'
import {compile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

/** What TypeScript, and so an editor, reads as the default of each property */
async function readDefaults(properties: Record<string, object>): Promise<Record<string, unknown>> {
  const source = await compile({type: 'object', properties} as JSONSchema, 'Root')
  const defaults: Record<string, unknown> = {}
  const visit = (node: ts.Node): void => {
    if (ts.isPropertySignature(node)) {
      const tags = ts.getJSDocTags(node).filter(_ => _.tagName.text === 'default')
      tags.forEach(_ => (defaults[(node.name as ts.Identifier).text] = JSON.parse(String(_.comment))))
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('root.ts', source, ts.ScriptTarget.Latest, true))
  return defaults
}

suite('defaults', () => {
  test('are read back as they are, whatever is in them', async () => {
    const values = {
      endOfComment: '*/ export {}',
      tag: 'by @me',
      link: '{@link x}',
      lineBreaks: 'a\nb\r\n\u2028c',
      quotes: '"`\\',
      list: [1, null, {a: '@b'}],
      falsy: 0,
      nothing: null,
    }
    const properties = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, {default: value}]))
    expect(await readDefaults(properties)).toEqual(values)
  })

  test('are read back after any description', async () => {
    const descriptions = ['Text', 'See {@link x', 'Runs `a', '```\ncode', '@see b', '@deprecated Use b', 'a\n@since 1']
    const properties = Object.fromEntries(
      descriptions.map((description, i) => [`p${i}`, {description, default: i, deprecated: i % 2 === 0}]),
    )
    expect(await readDefaults(properties)).toEqual(Object.fromEntries(descriptions.map((_, i) => [`p${i}`, i])))
  })

  test('that differ are left out where one type stands for several', async () => {
    const member = (on: boolean, name = 'x') => ({
      type: 'object',
      properties: {on: {type: 'boolean', default: on}, name: {type: 'string', default: name}},
      additionalProperties: false,
    })
    const named = {...member(true), title: 'Named'}
    const schema = {
      properties: {union: {anyOf: [member(true), member(false)]}, withNamed: {anyOf: [named, member(true, 'y')]}},
    }
    const output = await compile(schema as JSONSchema, 'Root', {bannerComment: '', additionalProperties: false})
    expect(output).toBe(`export interface Root {
  union?: {
    on?: boolean;
    /**
     * @default "x"
     */
    name?: string;
  };
  withNamed?: Named;
}
export interface Named {
  /**
   * @default true
   */
  on?: boolean;
  name?: string;
}
`)
  })
})
