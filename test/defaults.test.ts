import {describe, expect, test} from 'bun:test'
import {mkdtempSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import ts from 'typescript'
import {compile, compileFiles, compileToOneFile, JSONSchema} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

/** What TypeScript, and so an editor, reads as the default of each property */
async function readDefaults(properties: Record<string, object>, rest = {}): Promise<Record<string, unknown>> {
  const source = await compile({type: 'object', properties, ...rest} as JSONSchema, 'Root')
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

  describe('are right for each place that a type stands for', () => {
    const on = (value: boolean) => ({
      type: 'object',
      properties: {on: {type: 'boolean', default: value}},
      additionalProperties: false,
    })
    const [yes, no] = [on(true), on(false)]
    const shared = on(true)
    const pair = (a: object, b: object) => ({type: 'object', properties: {a, b}, additionalProperties: false})
    const patterns = (a: object, b: object) => ({
      type: 'object',
      patternProperties: {'^x-': a, '^y-': b},
      additionalProperties: false,
    })
    const base = (_: object) => ({type: 'object', properties: {a: {type: 'string'}}, extends: [_]})
    const cases: Record<string, [schema: object, tags: number]> = {
      'the same': [{anyOf: [yes, on(true)]}, 1],
      'a wrapped member': [{anyOf: [{allOf: [yes]}, no]}, 0],
      'a wrapped member after another': [{anyOf: [yes, {allOf: [no]}]}, 0],
      'a wrapped member after a named one': [{anyOf: [{...yes, title: 'Named'}, {allOf: [no]}]}, 0],
      'one object in two places': [{anyOf: [pair(shared, shared), pair(yes, no)]}, 0],
      'other places': [{anyOf: [pair(on(true), on(true)), pair(yes, no)]}, 1],
      'two index signatures': [{anyOf: [patterns(on(true), on(true)), patterns(no, yes)]}, 1],
      'an unnamed base': [{anyOf: [base(yes), base(no)]}, 0],
      'a property and a pattern with the same text': [
        {
          anyOf: [yes, no].map(_ => ({
            type: 'object',
            properties: {'a.b': _.properties.on},
            patternProperties: {'a.b': {type: 'boolean'}},
            additionalProperties: true,
          })),
        },
        0,
      ],
      'a tuple and its rest': [
        {
          anyOf: [
            {type: 'array', items: [yes, on(true), on(true)], minItems: 3, maxItems: 3},
            {type: 'array', items: [on(true)], additionalItems: no, minItems: 3, maxItems: 3},
          ],
        },
        1,
      ],
    }
    test.each(Object.entries(cases))('%s', async (_, [schema, tags]) => {
      const output = await compile({properties: {p: schema}, additionalProperties: false} as JSONSchema, 'Root')
      expect({output, tags: output.match(/@default/g)?.length ?? 0}).toEqual({output, tags})
    })

    test('an index signature that several properties fit', async () => {
      const compiled = (b: object) =>
        compile({properties: {a: yes, b}, additionalProperties: {type: 'string'}} as JSONSchema, 'Root')
      expect((await compiled(no)).match(/@default/g)).toHaveLength(2)
      expect((await compiled(on(true))).match(/@default/g)).toHaveLength(3)
    })

    test('named types in types that are the same', async () => {
      const outer = (_: object) => ({title: 'P', ...pair({...(_ as object), title: 'N'}, {type: 'string'})})
      const other = {title: 'N', type: 'object', properties: {z: {type: 'string'}}}
      const output = await compile({properties: {a: outer(yes), b: outer(no), c: other}} as JSONSchema, 'Root')
      expect(output.match(/interface \w+/g)).toEqual(['interface Root', 'interface P', 'interface AN', 'interface CN'])
      expect(output).not.toContain('@default')
    })

    test('several files in one output', async () => {
      const file = (_: object) => ({properties: {p: {$ref: '#/definitions/Border'}}, definitions: {Border: _}})
      const cwd = mkdtempSync(join(tmpdir(), 'defaults-'))
      const compiled = (c: object) => {
        const files = Object.entries({a: yes, c}).map(([name, _]) => {
          writeFileSync(join(cwd, `${name}.json`), JSON.stringify(file(_)))
          return join(cwd, `${name}.json`)
        })
        return compileToOneFile(files)
      }
      const output = await compiled(no)
      expect(output.match(/interface \w*Border /g)).toEqual(['interface Border '])
      expect(output).not.toContain('@default')
      expect(await compiled(on(true))).toContain('@default true')
    })

    test('a type that another file declares', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'defaults-'))
      const compiled = async (mine: object) => {
        const a = {title: 'A', properties: {mine: {...mine, title: 'Border'}, theirs: {$ref: 'b.json'}}}
        const files = Object.entries({a, b: {...yes, title: 'Border'}}).map(([name, _]) => {
          writeFileSync(join(cwd, `${name}.json`), JSON.stringify(_))
          return join(cwd, `${name}.json`)
        })
        const outputs = await compileFiles(files.map(_ => ({filename: _, outputPath: _.replace('.json', '.d.ts')})))
        return [await compileToOneFile(files), outputs.join('\n')].map(_ => _.match(/@default|interface \w+/g))
      }
      const [A, Border] = ['interface A', 'interface Border']
      expect(await compiled(yes)).toEqual([
        [A, Border, '@default'],
        [A, Border, '@default'],
      ])
      expect(await compiled(no)).toEqual([
        [A, Border],
        [A, Border],
      ])
    })
  })

  test('are left out if JSON has no word for them', async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.a = cyclic
    const values = [BigInt(10), cyclic, Infinity, NaN, [-Infinity], new Date(0), 2 ** 60]
    const properties = Object.fromEntries(values.map((value, i) => [`p${i}`, {description: 'a', default: value}]))
    expect(await readDefaults(properties)).toEqual({})
  })

  test('of the whole schema are not those of a definition that it refers to', async () => {
    const Foo = {title: 'Foo', type: 'object', properties: {self: {$ref: '#'}, foo: {$ref: '#/definitions/Foo'}}}
    const output = await compile({$ref: '#/definitions/Foo', default: {a: 1}, definitions: {Foo}} as JSONSchema, 'Root')
    expect(output.match(/@default.*\s+\*\/\s+\w+/g)).toEqual([expect.stringMatching(/@default {"a":1}[^]*self$/)])
    const Flag = {title: 'Flag', description: 'x'}
    const flag = {$ref: '#/definitions/Flag', title: 'Flag', default: true, definitions: {Flag}}
    expect(await compile(flag as JSONSchema, 'Root')).toContain('export type Flag = boolean')
    const chain = {Foo: {$id: 'Foo', $ref: '#/definitions/Bar'}, Bar: {default: true}}
    const output2 = await compile({$ref: '#/definitions/Foo', definitions: chain} as JSONSchema, 'Root')
    expect(output2).toContain('export type Foo = boolean')
  })

  test('that are deep or shared many times take no time', async () => {
    let value: unknown[] = []
    for (let i = 0; i < 60; i++) {
      value = Array(10).fill(value)
    }
    expect(await readDefaults({p: {description: 'a', default: value}})).toEqual({})
  })

  test('are found where another keyword is beside them', async () => {
    const definitions = {Port: {title: 'Port', type: 'integer', default: 8080}}
    const port = {$ref: '#/definitions/Port'}
    const properties = {
      plain: port,
      described: {...port, description: 'Where to listen'},
      own: {...port, description: 'Where to listen', default: 1},
      nullable: {type: 'integer', nullable: true, default: 5},
      nullableRef: {...port, nullable: true},
      written: {anyOf: [{type: 'string', default: 'a'}, {type: 'null'}]},
      disagreeing: {
        allOf: [
          {type: 'integer', default: 1},
          {type: 'integer', default: 2},
        ],
      },
      eitherOf: {anyOf: [{type: 'string', default: 'a'}, {type: 'number'}]},
    }
    expect(await readDefaults(properties, {definitions})).toEqual({
      plain: 8080,
      described: 8080,
      own: 1,
      nullable: 5,
      nullableRef: 8080,
      written: 'a',
    })
  })

  test('count for how long a tuple gets', async () => {
    const item = {type: 'object', properties: {a: {type: 'string', default: 'x'.repeat(90)}}}
    const output = await compile({type: 'array', items: Array(100).fill(item)}, 'Root')
    expect(output.length).toBeLessThan(50_000)
  })
})
