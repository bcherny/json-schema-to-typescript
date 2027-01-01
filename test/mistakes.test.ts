import {expect, test, describe} from 'bun:test'
import {spawnSync} from 'child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import {compileFiles, compileFromFile, Options, UserError} from '../src'
import {findJSONError, SourceText} from '../src/locate'
import {didYouMean} from '../src/mistakes'
import {E2E_DIR, getTestCases, hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

const COMPILED = 'It compiled'

async function withFiles<T>(files: Record<string, string>, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
  try {
    Object.keys(files).forEach(name => writeFileSync(join(dir, name), files[name]))
    return await run(dir)
  } finally {
    rmSync(dir, {recursive: true})
  }
}

/** What is wrong with the first of `files`, and `file:line:column` for each mistake */
function mistakesIn(files: Record<string, string>, options: Partial<Options> = {}) {
  return withFiles(files, async dir => {
    const e: Error = await compileFromFile(join(dir, Object.keys(files)[0]), options).then(
      () => new Error(COMPILED),
      _ => _,
    )
    const message = e.message.split(dir).join('').replace(/\\/g, '/')
    const places = [...message.matchAll(/^ {2}\S*?([^/\s]+:\d+:\d+)$/gm)].map(_ => _[1])
    return {error: e, message, places}
  })
}

const properties = (...lines: string[]) => `{\n"type": "object",\n"properties": {\n${lines.join(',\n')}\n}}`

suite('mistakes', () => {
  test('shows the line, the one before, and what is wrong in it', async () => {
    const {error, message} = await mistakesIn({'a.json': properties('  "name": {"type": "strng"}')})
    expect(error).toBeInstanceOf(UserError)
    expect(message.replace(/^ {2}\S*a\.json/m, '  a.json')).toBe(
      [
        '"strng" is not a type. Did you mean "string"?',
        '',
        '  a.json:4:20',
        '  3 | "properties": {',
        '  4 |   "name": {"type": "strng"}',
        '    |                    ^^^^^^^',
      ].join('\n'),
    )
  })

  test('says all that is wrong at once, from top to bottom', async () => {
    const {places} = await mistakesIn({
      'a.json': properties(
        '"a": {"$ref": "#/definitions/Nope"}',
        '"b": {"type": ["int", "null"]}',
        '"c": {"type": "array", "minItems": 3, "maxItems": 1}',
        '"d": {"anyOf": {"type": "string"}}',
        '"e": {"$ref": "nope.json"}',
      ),
    })
    expect(places).toEqual(['a.json:4:15', 'a.json:5:16', 'a.json:6:51', 'a.json:7:7', 'a.json:8:15'])
  })

  test('in YAML, and in a file that a $ref leads to', async () => {
    const files = {
      'a.yaml': 'properties:\n  a: {$ref: b.yaml}\n',
      'b.yaml': "type: object\nproperties:\n  b:\n    type: 'str'\n",
    }
    expect((await mistakesIn(files)).places).toEqual(['b.yaml:4:11'])
  })

  test('suggests a definition or a file with a similar name', async () => {
    const {message} = await mistakesIn({
      'a.json':
        '{"properties": {"a": {"$ref": "#/$defs/Adress"}, "b": {"$ref": "./adress.json"}}, "$defs": {"Address": {}}}',
      'address.json': '{}',
    })
    expect(message).toContain('there is no "Adress" in "$defs". Did you mean "Address"?')
    expect(message).toContain('Did you mean "./address.json"?')
  })

  test('says nothing of what is no error', async () => {
    const {places} = await mistakesIn({
      'a.json': JSON.stringify(
        {
          properties: {
            wrong: {type: 'strng'},
            custom: {tsType: 'Foo', properties: {a: {type: 'nope'}}},
            data: {default: {type: 'nope'}, enum: [{type: 'nope'}]},
            // An `$id` can make another file of a path
            byId: {$id: 'https://example.com/x/', properties: {a: {$ref: 'y.json'}}},
            y: {$id: 'https://example.com/x/y.json', type: 'string'},
          },
          definitions: {Unused: {type: 'nope'}},
        },
        null,
        1,
      ),
    })
    expect(places).toEqual(['a.json:4:12'])
  })

  test('a definition that nothing uses is checked with unreachableDefinitions', async () => {
    const files = {'a.json': '{"type": "object",\n"definitions": {"Unused": {"type": "nope"}}}'}
    expect((await mistakesIn(files)).message).toBe(COMPILED)
    expect((await mistakesIn(files, {unreachableDefinitions: true})).places).toEqual(['a.json:2:36'])
  })

  test('a $ref that options change', async () => {
    const files = {
      'a.json': '{"properties": {"a": {"$ref": "db://a"}, "b": {"$ref": "nope.json"}, "c": {"type": "x"}}}',
    }
    const db = {order: 1, canRead: true, read: () => ({type: 'string'})}
    const {places} = await mistakesIn(files, {$refOptions: {resolve: {db}}})
    expect(places).toEqual(['a.json:1:84'])
    expect((await mistakesIn(files, {$refOptions: {resolve: {external: false}}})).places).toContain('a.json:1:31')
  })

  test('shows a part of a long line of YAML', async () => {
    const {message} = await mistakesIn({'a.yaml': `{type: object, a: [}${' '.repeat(5000)}`})
    expect(message).toContain('Error parsing YAML')
    expect(message.length).toBeLessThan(500)
    // (but where the file ends too early, if that is what is wrong)
    const unfinished = await mistakesIn({'a.yaml': 'type: object\nproperties:\n  a: "abc'})
    expect(unfinished.message).toContain('unexpected end of the stream within a double quoted scalar (3:10)')
  })

  // Whatever compiles by itself is no mistake, so all there is to report is the one that is added
  test('blames nothing that compiles', async () => {
    const wrong = {
      ...Object.fromEntries(getTestCases().map(([name, {input}]) => [name, input])),
      'an enum by $ref': {properties: {a: {enum: {$ref: '#/x-colors'}}}, 'x-colors': ['a']},
      'properties by $ref': {
        properties: {a: {properties: {$ref: '#/definitions/A/properties'}}},
        definitions: {A: {properties: {description: {type: 'string'}, enum: {type: 'string'}}}},
      },
      'a slash that is not escaped': {properties: {a: {$ref: '#/definitions/a/b'}}, definitions: {'a/b': {}}},
      'the whole document': {properties: {a: {$ref: '#/'}}},
    }
    let count = 0
    for (const [name, schema] of Object.entries(wrong)) {
      if (typeof schema === 'boolean' || JSON.stringify(schema).includes('"http')) {
        continue
      }
      const text = JSON.stringify({allOf: [{type: 'wrong'}, schema], ...schema}, null, 1)
      const {message, places} = await mistakesIn({'a.json': text}, {cwd: E2E_DIR})
      if (places.length && message.startsWith('"wrong" is not a type')) {
        count++
      }
      if (
        places.length &&
        (await mistakesIn({'a.json': JSON.stringify(schema)}, {cwd: E2E_DIR})).message === COMPILED
      ) {
        expect([name, message.split('\n\n').filter(_ => !_.startsWith(' '))]).toEqual([
          name,
          ['"wrong" is not a type. The types are any, array, boolean, integer, null, number, object, string.'],
        ])
      }
    }
    expect(count).toBeGreaterThan(200)
  })

  test('reads no file that the options refuse', async () => {
    const files = {
      'a.json': '{"properties": {"a": {"$ref": "secret.env"}, "b": {"$ref": "secret.env"}, "c": {"type": "x"}}}',
      'secret.env': 'PASSWORD=hunter2',
    }
    for (const resolve of [{external: false}, {file: false}]) {
      const {message} = await mistakesIn(files, {$refOptions: {resolve}})
      expect(message).not.toContain('hunter2')
      expect(message).toContain('secret.env')
    }
  })

  test('a URL as cwd is no folder', async () => {
    const files = {'a.json': '{"$ref": "other.json"}'}
    expect((await mistakesIn(files, {cwd: 'http://127.0.0.1:1/x/'})).message).not.toContain('there is no file')
  })

  test('schemas that refer to each other give each mistake once', async () => {
    const files = {'a.json': '{"properties": {"b": {"$ref": "b.json"}}}', 'b.json': '{"type": "b"}'}
    await withFiles(files, async cwd => {
      const set = Object.keys(files).map(filename => ({filename, outputPath: `${filename}.d.ts`}))
      const e: Error = await compileFiles(set, {cwd}).then(
        () => new Error(COMPILED),
        _ => _,
      )
      expect(e.message.match(/is not a type/g)).toHaveLength(1)
    })
  })

  test('is fast with many mistakes, and with many aliases', async () => {
    const start = Date.now()
    const lines = Array.from({length: 4000}, (_, i) => `"p${i}": {"type": "file"}`)
    expect((await mistakesIn({'a.json': properties(...lines)})).places).toHaveLength(4000)
    const levels = Array.from({length: 12}, (_, i) => `x${i + 1}: &x${i + 1} [${`*x${i}, `.repeat(7)}]`)
    const yaml = `x0: &x0 {}\n${levels.join('\n')}\nproperties: &p\n  a: {type: strng}\n  b: {properties: *p}\n`
    expect((await mistakesIn({'a.yaml': yaml})).places).toEqual(['a.yaml:15:13'])
    expect(Date.now() - start).toBeLessThan(4000)
  })

  test('says the rest too if it stops at something that has no place of its own', async () => {
    const rest = '"b": {"type": "strng"}'
    for (const [first, places] of [
      ['"a": {"$ref": "#nope"}', ['a.json:4:15', 'a.json:5:15']],
      ['"a": {"$ref": "http://127.0.0.1:1/x.json"}', ['a.json:5:15']],
      ['"a": {"$defs": {"X": {"minItems": -1}}}', ['a.json:4:35', 'a.json:5:15']],
      [
        '"a": {"$ref": "#/properties/c/properties/nope"},"c": {"$ref": "#/properties/b"}',
        ['a.json:4:15', 'a.json:5:15'],
      ],
    ] as const) {
      const {places: found} = await mistakesIn({'a.json': properties(first, rest)})
      expect([first, found]).toEqual([first, [...places]])
    }
    const {places} = await mistakesIn({'a.yaml': 'properties:\n  a:\n    enum:\n  b:\n    type: strng\n'})
    expect(places).toEqual(['a.yaml:3:5', 'a.yaml:5:11'])
  })

  test('does not blame an unused definition with the same mistake', async () => {
    const definitions = '},\n"definitions": {"Unused": {"type": "x"}}, "x": {'
    expect((await mistakesIn({'a.json': properties('"a": {"type": "x"}', `"b": {}${definitions}`)})).places).toEqual([
      'a.json:4:15',
    ])
  })

  test('a file that a $ref leads to may be JSON with a comma too many', async () => {
    const {message, places} = await mistakesIn({
      'a.json': '{"$ref": "b.json#/definitions/B"}',
      'b.json': '{"definitions": {"A1": {"type": "string"},}}',
    })
    expect(message).toContain('there is no "B" in "definitions"')
    expect(places).toEqual(['a.json:1:10'])
  })

  test('suggests fast among many long names', async () => {
    const start = Date.now()
    const name = (version: string, i: number) => `io.k8s.api.apps.${version}.SomeLongDefinition${i}`
    const all = Array.from({length: 1000}, (_, i) => i)
    const schema = {
      properties: Object.fromEntries(all.map(i => [`p${i}`, {$ref: `#/definitions/${name('v2', i)}`}])),
      definitions: Object.fromEntries(all.map(i => [name('v1', i), {}])),
    }
    const {message} = await mistakesIn({'a.json': JSON.stringify(schema, null, 1)})
    expect(message).toContain(`Did you mean "${name('v1', 7)}"?`)
    expect(Date.now() - start).toBeLessThan(4000)
  })

  test('compileFiles gives the mistakes in every file', async () => {
    const files = {'a.json': '{"type": "a"}', 'b.json': '{"type": "b"}', 'c.json': '{"type": '}
    await withFiles(files, async cwd => {
      const set = Object.keys(files).map(filename => ({filename, outputPath: `${filename}.d.ts`}))
      await expect(compileFiles(set, {cwd})).rejects.toThrow(/a\.json:1:10\n[^]*b\.json:1:10\n[^]*c\.json:1:10\n/)
    })
  })

  test('finds where text stops being JSON', () => {
    const cases: [text: string, at: number][] = [
      ['{"a": 1,}', 8],
      ['[1, tru]', 4],
      ['[1 2]', 3],
      ['{"a" 1}', 5],
      ['{a: 1}', 1],
      ['{"a": 01}', 6],
      ['["a\nb"]', 1],
      ['[1]]', 3],
      ['[}', 1],
      ['{"a": [1, {"b": }]}', 16],
      ['{"a": "b\\x"}', 6],
      ['{"a": True, "b": 1}', 6],
      ['{"a": 1', 7],
      ['', 0],
    ]
    for (const [text, at] of cases) {
      expect(() => JSON.parse(text)).toThrow()
      expect([text, findJSONError(text)[0]]).toEqual([text, at])
    }
  })

  test('finds values by their path', () => {
    const at = (text: string, ...path: string[]) => {
      const range = new SourceText(text).locate(path)
      return range && text.slice(...range)
    }
    expect(at('{"a/b": [1, {"c\\u0064": "x"}]}', 'a/b', '1', 'cd')).toBe('"x"')
    expect(at('{\t"a": {"b": {}}}', 'a', 'b')).toBe('"b"')
    expect(at('a: &x\n  b: 1\nc: *x\n', 'c', 'b')).toBe('1')
    expect(at('a: &x {b: 1}\nc:\n  <<: *x\n', 'c', 'b')).toBe('c')
    expect(at('# nothing\n')).toBeUndefined()
    expect(at('a: [', 'a')).toBeUndefined()
  })

  test('shows a part of a long line', () => {
    const text = `{${'"x": 1, '.repeat(100)}"y": 2}`
    const [place, line, mark] = new SourceText(text).show('a.json', [804, 805]).split('\n')
    expect(place).toBe('  a.json:1:805')
    expect(line.length).toBeLessThan(110)
    expect(line[mark.indexOf('^')]).toBe(text[804])
  })

  test('suggests only what is close', () => {
    const names = ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']
    const cases = {
      int: 'integer',
      bool: 'boolean',
      String: 'string',
      nubmer: 'number',
      arr: 'array',
      float: '',
      x: '',
      '': '',
    }
    for (const [written, name] of Object.entries(cases)) {
      expect(didYouMean(written, names)).toBe(name && ` Did you mean "${name}"?`)
    }
  })
})

suite('command line', () => {
  const run = (args: string[], cwd: string, input = '') =>
    spawnSync('node', [join(__dirname, '../dist/src/cli.js'), ...args], {cwd, input, encoding: 'utf-8'})

  test('compiles nothing, but says what is wrong with every file', () =>
    withFiles({'a.json': '{"type": "strin"}', 'b.json': '{"type": }', 'c.json': '{}'}, async dir => {
      const {status, stderr} = run(['-i', '.', '-o', 'out'], dir)
      expect(status).toBe(1)
      expect(stderr.match(/^error: /gm)).toHaveLength(2)
      expect(stderr).toMatch(/ a\.json:1:10\n[^]* b\.json:1:10\n/)
    }))

  test('--version', async () => {
    expect(run(['--version'], '.').stdout).toBe(`${require('../package.json').version}\n`)
  })

  test('suggests a flag', async () => {
    expect(run(['--no-aditionalProperties', 'a.json'], '.').stderr).toContain('Did you mean --no-additionalProperties?')
    expect(run(['--styl.semi=false', 'a.json'], '.').stderr).toContain('Did you mean --style.semi?')
  })

  test('warns about sample data', async () => {
    expect(run([], '.', '{"name": "Bob", "age": 3}').stderr).toContain('Is it a schema?')
    expect(run([], '.', '{"$ref": "#/x/A", "x": {"A": {"type": "string"}}}').stderr).toBe('')
    expect(run([], '.', '{}').stderr).toBe('')
  })

  test('says what to do with an OpenAPI document of another version', async () => {
    const link = 'docs/openapi.md#good-to-know'
    expect(readFileSync(join(__dirname, '../docs/openapi.md'), 'utf8')).toContain('\n## Good to know\n')
    const document = '"info": {"title": "Pets", "version": "1"}, "paths": {}'
    const old = run([], '.', `{"swagger": "2.0", ${document}}`)
    expect(old.status).toBe(0)
    expect(old.stderr).toContain(link)
    expect(old.stderr).not.toContain('Is it a schema?')
    expect(run([], '.', `{"openapi": "4.0.0", ${document}}`).stderr).toContain('of a version that json2ts')
    expect(run([], '.', `{"openapi": "3.1.0", ${document}}`).stderr).toBe('')
    await withFiles({'a.yaml': 'swagger: 2.0\ninfo: {title: Pets}\ndefinitions: {}'}, async dir =>
      expect(run(['a.yaml'], dir).stderr).toContain(link),
    )
    // a document that is typed, as it is a schema too
    const typed = `"openapi": "3.1.0", ${document}, "components": {"schemas": {"Pet": {"type": "string"}}}`
    expect(run([], '.', `{${typed}, "$ref": "#/components/schemas/Pet"}`).stderr).toBe('')
    const listed = `{${typed}, "definitions": {"Pet": {"$ref": "#/components/schemas/Pet"}}}`
    expect(run(['--unreachableDefinitions'], '.', listed).stderr).toBe('')
    // an ordinary schema for objects that have such a property
    expect(run([], '.', '{"type": "object", "properties": {"openapi": {}, "info": {}}}').stderr).toBe('')
  })

  test('declares the schemas in an OpenAPI 2 document', async () => {
    const pet = '{"Pet": {"type": "object", "properties": {"id": {"type": "integer"}}}}'
    const v2 = run([], '.', `{"swagger": "2.0", "info": {}, "definitions": ${pet}}`)
    expect(v2.stderr).toContain('no types for its endpoints, only for its schemas')
    expect(v2.stdout).toContain('export interface Pet {')
    const asked = run(['--unreachableDefinitions'], '.', `{"swagger": "2.0", "info": {}, "definitions": ${pet}}`)
    expect(asked.stderr).toBe('')
    expect(asked.stdout).toBe(v2.stdout)
    const without = run(['--no-unreachableDefinitions'], '.', `{"swagger": "2.0", "info": {}, "definitions": ${pet}}`)
    expect(without.stderr).toContain('no types for its endpoints. See')
    expect(without.stdout).not.toContain('Pet')
  })

  test('says which definitions it left out, and why', () => {
    const definitions =
      '{"Pet": {"properties": {"owner": {"$ref": "#/definitions/Owner"}}}, "Owner": {"type": "strng"}}'
    const {status, stderr, stdout} = run([], '.', `{"type": "string", "definitions": ${definitions}}`)
    expect(status).toBe(0)
    expect(stderr).toContain('has a mistake in a definition that nothing uses: type must be')
    expect(stderr).toContain('So there is no type for "Pet", "Owner"')
    expect(stdout).not.toContain('Pet')
    const without = run(['--no-unreachableDefinitions'], '.', `{"type": "string", "definitions": ${definitions}}`)
    expect(without.stderr).toBe('')
  })

  test('reads a Prettier config from a folder above the output', () =>
    withFiles({'a.json': '{"enum": ["b"]}'}, async dir => {
      const prettier = JSON.stringify(require.resolve('prettier').replace(/[\\/]prettier[\\/].*$/, ''))
      expect(prettier).toContain('node_modules')
      const {symlinkSync, mkdirSync} = require('fs')
      symlinkSync(JSON.parse(prettier), join(dir, 'node_modules'), 'junction')
      expect(run(['a.json'], dir).stdout).toContain('"b"')
      writeFileSync(join(dir, '.prettierrc'), '{"singleQuote": true}')
      mkdirSync(join(dir, 'x'))
      expect(run(['a.json', 'x/y/a.d.ts'], dir).status).toBe(0)
      expect(require('fs').readFileSync(join(dir, 'x/y/a.d.ts'), 'utf-8')).toContain("'b'")
      rmSync(join(dir, '.prettierrc'))
      writeFileSync(join(dir, 'package.json'), '{"prettier": {"singleQuote": true}}')
      expect(run(['a.json'], dir).stdout).toContain("'b'")
      rmSync(join(dir, 'node_modules')) // (the link alone)
    }))
})
