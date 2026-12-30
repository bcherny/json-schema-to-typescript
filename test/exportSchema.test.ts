import {Ajv} from 'ajv'
import {Ajv2020} from 'ajv/dist/2020'
import {describe, expect, test} from 'bun:test'
import {spawnSync} from 'child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {dirname, join, resolve} from 'path'
import {format} from 'prettier'
import ts from 'typescript'
import {compile, compileFiles, compileFromFile, compileToOneFile, DEFAULT_OPTIONS, JSONSchema, Options} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

const CLI = resolve('dist/src/cli.js')

async function withFiles<T>(files: Record<string, unknown>, run: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-schema-'))
  try {
    for (const name in files) {
      mkdirSync(dirname(join(dir, name)), {recursive: true})
      const content = files[name]
      writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content))
    }
    return await run(dir)
  } finally {
    rmSync(dir, {recursive: true})
  }
}

/** What a generated file exports */
function valuesOf(code: string): Record<string, any> {
  const exports = {}
  new Function('exports', ts.transpileModule(code, {compilerOptions: {module: ts.ModuleKind.CommonJS}}).outputText)(
    exports,
  )
  return exports
}

const PLAIN = {bannerComment: '', exportSchema: true} as const

/** The schema that is exported for one, by itself or as the first of several files */
async function exported(schema: JSONSchema | boolean, options: Partial<Options> = {}): Promise<any> {
  return valuesOf(await compile(schema, 'Root', {...PLAIN, ...options})).RootSchema
}
async function exportedFromFile(files: Record<string, unknown>): Promise<any> {
  const [first] = Object.keys(files)
  const values = valuesOf(await withFiles(files, dir => compileFromFile(join(dir, first), PLAIN)))
  return Object.values(values)[0]
}

const PERSON = {
  title: 'Person',
  type: 'object',
  properties: {name: {type: 'string', minLength: 1}, born: {type: 'string', tsType: 'Date'}},
  required: ['name'],
  additionalProperties: false,
} as const

suite('exportSchema', () => {
  test('exports the schema after the types', async () => {
    expect(await compile(PERSON, 'Person', PLAIN)).toBe(`export interface Person {
  name: string;
  born?: Date;
}

export const PersonSchema: {[keyword: string]: any} = {
  title: "Person",
  type: "object",
  properties: {name: {type: "string", minLength: 1}, born: {type: "string"}},
  required: ["name"],
  additionalProperties: false
};
`)
    expect(await compile(PERSON, 'Person', {bannerComment: '// Hi', exportSchema: 'ajv'})).toBe(`// Hi
import type {JSONSchemaType} from "ajv";

export interface Person {
  name: string;
  born?: Date;
}

export const PersonSchema: JSONSchemaType<Person> = {
  title: "Person",
  type: "object",
  properties: {name: {type: "string", minLength: 1}, born: {type: "string"}},
  required: ["name"],
  additionalProperties: false
} as any;
`)
  })

  test('does nothing by default', async () => {
    expect(await compile(PERSON, 'Person')).toBe(await compile(PERSON, 'Person', {exportSchema: false}))
    expect(await compile(PERSON, 'Person')).not.toContain('PersonSchema')
  })

  test('a schema that is a boolean', async () => {
    expect(await compile(true, 'Any', PLAIN)).toContain('export const AnySchema: boolean = true;')
    expect(await compile(false, 'None', PLAIN)).toContain('export const NoneSchema: boolean = false;')
  })

  test('does not change the schema that it is given', async () => {
    const schema = structuredClone(PERSON)
    await compile(schema as unknown as JSONSchema, 'Person', PLAIN)
    expect(schema).toEqual(PERSON)
  })

  test('rejects other values', async () => {
    await expect(compile(PERSON, 'Person', {exportSchema: 'zod' as 'ajv'})).rejects.toThrow(
      'Expected options.exportSchema to be true, false or "ajv", but was given "zod".',
    )
  })

  test('a name that is taken gets a number', async () => {
    const schema: JSONSchema = {
      title: 'Person',
      type: 'object',
      properties: {
        a: {title: 'PersonSchema', type: 'object', properties: {}},
        b: {title: 'JSONSchemaType', type: 'object', properties: {}},
      },
    }
    const text = await compile(schema, 'Person', {
      bannerComment: "import {PersonSchema1} from './other'",
      exportSchema: 'ajv',
    })
    expect(text).toContain('import type {JSONSchemaType as JSONSchemaType1} from "ajv";')
    expect(text).toContain('export const PersonSchema2: JSONSchemaType1<Person> = {')
  })

  test("Ajv checks for the type, and declarations can be generated, as in a library's build", async () => {
    const files = new Map([
      ['person.ts', await compile(PERSON, 'Person', {exportSchema: 'ajv'})],
      ['any.ts', await compile(PERSON, 'Person', {exportSchema: true})],
      [
        'main.ts',
        `import {Ajv, type ValidateFunction} from 'ajv'
import {PersonSchema, type Person} from './person.js'
import {PersonSchema as untyped} from './any.js'
export const isPerson = new Ajv().compile(PersonSchema)
const same: ValidateFunction<Person> = isPerson
declare const data: unknown
if (isPerson(data)) data.name.trim()
// @ts-expect-error
if (isPerson(data)) data.age
new Ajv().compile<Person>(untyped)
`,
      ],
    ])
    const options: ts.CompilerOptions = {
      declaration: true,
      emitDeclarationOnly: true,
      module: ts.ModuleKind.NodeNext,
      skipLibCheck: true,
      strict: true,
      types: ['node'],
    }
    const sources = new Map([...files].map(([name, text]) => [resolve(name), text]))
    const host = ts.createCompilerHost(options)
    const {fileExists, readFile} = host
    host.fileExists = _ => sources.has(resolve(_)) || fileExists(_)
    host.readFile = _ => sources.get(resolve(_)) ?? readFile(_)
    const program = ts.createProgram([...sources.keys()], options, host)
    expect(ts.getPreEmitDiagnostics(program).map(_ => ts.flattenDiagnosticMessageText(_.messageText, '\n'))).toEqual([])
  })
})

suite('the exported schema is what was written', () => {
  test('except for our own keywords, also where a property is called like one', async () => {
    const properties = {
      tsType: {type: 'string', tsType: 'X'},
      default: {type: 'string', tsType: 'X'},
      color: {enum: ['a'], tsEnumNames: ['A']},
      data: {const: {tsType: 'X', $ref: '#/nowhere'}, default: {tsType: 'X'}, type: 'object'},
    }
    expect(await exported({properties, 'x-more': {a: {tsType: 'X', type: 'string'}}} as JSONSchema)).toEqual({
      properties: {
        tsType: {type: 'string'},
        default: {type: 'string'},
        color: {enum: ['a']},
        data: properties.data,
      },
      'x-more': {a: {type: 'string'}},
    })
  })

  test('with its own $ids, anchors and dynamic references', async () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://example.com/tree',
      $dynamicAnchor: 'node',
      type: 'object',
      properties: {
        children: {type: 'array', items: {$dynamicRef: '#node'}},
        a: {$ref: '#a'},
        b: {$ref: 'other#/$defs/c'},
        c: {$ref: '#/$defs/a%20b'},
      },
      $defs: {
        a: {$anchor: 'a', type: 'string'},
        b: {$id: 'other', $defs: {c: {type: 'number'}}},
        'a b': {type: 'boolean'},
      },
    }
    expect(await exported(schema as JSONSchema)).toEqual(schema)
  })

  test('any key and value', async () => {
    const value = JSON.parse(
      '{"__proto__": {"a": 1}, "constructor": 2, "": "\\u2028\\ud800\'\\"\\\\`${x}", "1": -1.5e-9}',
    )
    const schema = {const: value, default: [[], {}, null, 1e21, new Date(0)], examples: ['\n']} as unknown as JSONSchema
    const result = await exported(schema)
    expect(result.const).toEqual(value)
    expect(Object.keys(result.const)).toContain('__proto__')
    expect(result.default).toEqual([[], {}, null, 1e21, '1970-01-01T00:00:00.000Z'])
    expect(result.examples).toEqual(['\n'])
  })

  // (the other tests of the layout have no such values)
  test('is laid out like Prettier would', async () => {
    const long = 'abcdefghijklmnopqrstuvwxyz'.repeat(2)
    const schema = {
      lists: [
        [[1, 2], [3]],
        [[1], [2]],
        [
          {a: 1, b: 2},
          {a: 1, b: 2},
        ],
        [{a: 1, b: 2}, [1, 2]],
        Array.from({length: 60}, (_, i) => i * 37 - 500),
      ],
      const: JSON.parse(`{"__proto__": {"a": "${long}"}, "b": 1}`),
      ab: long + long,
      住所住: long,
      ...Object.fromEntries([5, -5, true, null, long, [], {}, [long]].map((_, i) => [`${long}${i}`, _])),
    }
    for (const style of [
      {},
      {printWidth: 60, bracketSpacing: true, semi: false},
      {printWidth: 40},
      {quoteProps: 'consistent', useTabs: true, trailingComma: 'all'},
    ] as const) {
      const output = await compile(schema as unknown as JSONSchema, 'Root', {exportSchema: true, style})
      expect(output).toBe(await format(output, {parser: 'typescript', ...DEFAULT_OPTIONS.style, ...style}))
    }
  })

  test('a list of more objects than TypeScript can compare', async () => {
    const oneOf = Array.from({length: 1100}, (_, i) => ({
      properties: {[`p${i}`]: {type: 'string'}},
      required: [`p${i}`],
    }))
    const text = await compile({oneOf} as JSONSchema, 'Root', PLAIN)
    const host = ts.createCompilerHost({})
    const {getSourceFile} = host
    host.getSourceFile = (name, target) =>
      name === 'a.ts' ? ts.createSourceFile(name, text, target) : getSourceFile(name, target)
    const program = ts.createProgram(['a.ts'], {noEmit: true, strict: true, types: []}, host)
    expect(program.getSemanticDiagnostics(program.getSourceFile('a.ts')).map(_ => _.code)).toEqual([])
    expect(valuesOf(text).RootSchema).toEqual({oneOf})
  })

  test('data that looks like keywords', async () => {
    const schema = await exportedFromFile({
      'a.json': {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {id: {type: 'string'}, tsType: {}, b: {$ref: 'b.json'}, color: {enum: {$ref: '#/$defs/colors'}}},
        dependentRequired: {id: ['b'], tsType: ['b']},
        default: {id: 'a', tsType: 'a'},
        'x-meta': {id: 'a', title: 'A'},
        $defs: {colors: [{id: 'red', hex: 1}]},
      },
      'b.json': {$id: 'b', type: 'string'},
    })
    expect(schema).toMatchObject({
      properties: {b: {$ref: '#/$defs/b'}, color: {enum: [{id: 'red', hex: 1}]}},
      dependentRequired: {id: ['b'], tsType: ['b']},
      default: {id: 'a', tsType: 'a'},
      'x-meta': {id: 'a', title: 'A'},
    })
    expect(schema.$defs.b).toEqual({type: 'string'})
  })

  test('without our own keywords, also in lists under unknown keywords', async () => {
    const [a, b] = [{type: 'string', tsType: false}, {firstOf: [{type: 'string', tsType: 'Date'}]}]
    expect(await exported({type: 'object', properties: {a, b}} as unknown as JSONSchema)).toEqual({
      type: 'object',
      properties: {a: {type: 'string'}, b: {firstOf: [{type: 'string'}]}},
    })
  })

  test('what is only called like our own keywords, or like names', async () => {
    const schema = {
      type: 'object',
      properties: {a: {$ref: '#/definitions/models/tsType'}, b: {$ref: '#/x-examples/0/schema'}},
      definitions: {models: {tsType: true, A: {type: 'string'}}},
      'x-examples': [{id: 'first', schema: {type: 'string'}}],
      'x-forms': [{properties: {type: 'Pick a type', tsType: 'Pick a TS type'}}],
      firstOf: [{type: 'object', dependentRequired: {tsType: ['b']}}],
    }
    expect(await exported(schema as unknown as JSONSchema)).toEqual(schema)
    const properties = {...schema.properties, c: {$ref: 'b.json'}}
    const bundled = await exportedFromFile({'a.json': {...schema, properties}, 'b.json': {type: 'string'}})
    const {type, properties: _, definitions, ...rest} = schema
    expect(bundled).toMatchObject({type, definitions, ...rest})
  })

  test('data that only an unknown keyword refers to', async () => {
    const color = {const: {id: 'red', tsType: 'a'}}
    const a = {properties: {color, b: {$ref: 'b.json'}}, 'x-example': {$ref: '#/properties/color/const'}}
    const schema = await exportedFromFile({'a.json': a, 'b.json': {type: 'string'}})
    expect(schema.properties.color).toEqual(color)
    expect((await exported({...a, properties: {color}} as JSONSchema)).properties.color).toEqual(color)
  })

  test('a schema in dependentRequired by mistake', async () => {
    const dependentRequired = {a: {properties: {x: {$ref: '#'}, y: {$ref: 'b.json'}}}}
    const a = {type: 'object', dependentRequired, properties: {b: {$ref: 'b.json'}}}
    const schema = await exportedFromFile({'a.json': a, 'b.json': {type: 'string'}})
    expect(schema.dependentRequired).toEqual(dependentRequired)
    for (const wrong of [{a: {$ref: '#'}}, {$ref: '#'}]) {
      const root = {type: 'object', dependentRequired: wrong, properties: {b: {type: 'string'}}}
      expect(await exported(root as unknown as JSONSchema)).toEqual(root)
    }
  })

  test('data that only what an unknown keyword refers to leads to', async () => {
    const data = {default: {id: 'red', tsType: 'a'}, 'x-meta': {id: 'm', sub: {type: 'string'}}}
    const schema = await exportedFromFile({
      'a.json': {...data, properties: {b: {$ref: 'b.json'}}, 'x-docs': {$ref: 'c.json'}},
      'b.json': {type: 'string'},
      'c.json': {properties: {p: {$ref: 'a.json#/default'}, q: {$ref: 'a.json#/x-meta/sub'}}},
    })
    expect(schema).toMatchObject(data)
  })

  test('an object in code that contains itself is an error', async () => {
    const schema: JSONSchema = {type: 'object', properties: {}}
    schema.properties!.self = schema
    await expect(compile(schema, 'Root', PLAIN)).rejects.toThrow('Unable to export a schema that contains itself')
    const colors: unknown[] = ['a']
    colors.push({colors})
    const byRef = {properties: {a: {enum: {$ref: '#/definitions/colors'}}}, definitions: {colors}}
    await expect(compile(byRef as unknown as JSONSchema, 'Root', PLAIN)).rejects.toThrow(
      'Unable to export a schema that',
    )
  })
})

suite('what a validator could not find is put into the definitions', () => {
  test('not from a file of another draft where a keyword means something else', async () => {
    const [OLD, SEVEN, NEW] = ['draft-04', 'draft-07', 'draft/2020-12'].map(_ => `https://json-schema.org/${_}/schema#`)
    const link = (from: string, to: string, b: object) =>
      exportedFromFile({
        'a.json': {$schema: from, properties: {b: {$ref: 'b.json#/definitions/b'}}},
        'b.json': {$schema: to, definitions: {b: {properties: {c: b}}}},
      })
    const cases: [string, string, object][] = [
      [SEVEN, OLD, {minimum: 1, exclusiveMinimum: true}],
      [OLD, SEVEN, {exclusiveMinimum: 1}],
      [OLD, SEVEN, {const: 1}],
      [NEW, SEVEN, {items: [{type: 'string'}]}],
      [SEVEN, NEW, {prefixItems: [{type: 'string'}]}],
      [SEVEN, NEW, {unevaluatedProperties: false}],
    ]
    for (const [from, to, b] of cases) {
      await expect(link(from, to, b)).rejects.toThrow(/b\.json", which a \$ref leads to, is written for another draft/)
      expect((await link(to, to, b)).properties.b.$ref).toBeDefined()
    }
    expect((await link(NEW, SEVEN, {items: {const: 1}, exclusiveMinimum: 1})).$defs.b).toBeDefined()
  })

  test('files, definitions in them, and files that lead back', async () => {
    const files = {
      'person.json': {
        ...PERSON,
        $schema: 'http://json-schema.org/draft-07/schema#',
        properties: {
          home: {$ref: 'common/address.json'},
          zip: {$ref: 'common/address.json#/definitions/zip', description: 'A'},
          self: {$ref: 'person.json'},
        },
        required: [],
      },
      'common/address.json': {
        $schema: 'http://json-schema.org/draft-07/schema#',
        $id: 'address',
        type: 'object',
        properties: {owner: {$ref: '../person.json'}, next: {$ref: '#'}, zip: {$ref: '#zip'}},
        definitions: {unused: {}, zip: {$id: '#zip', pattern: '^\\d+$'}},
      },
    }
    const schema = await exportedFromFile(files)
    expect(schema).toEqual({
      ...files['person.json'],
      properties: {
        home: {$ref: '#/definitions/address'},
        zip: {$ref: '#/definitions/zip', description: 'A'},
        self: {$ref: '#'},
      },
      definitions: {
        address: {
          type: 'object',
          properties: {
            owner: {$ref: '#'},
            next: {$ref: '#/definitions/address'},
            zip: {$ref: '#/definitions/zip'},
          },
        },
        zip: {pattern: '^\\d+$'},
      },
    })
    const isPerson = new Ajv({strictTypes: false}).compile(schema)
    expect(isPerson({home: {next: {owner: {zip: '1'}}}})).toBe(true)
    expect(isPerson({home: {next: {owner: {zip: 'x'}}}})).toBe(false)
  })

  test('under names that are free, and next to the definitions that are there', async () => {
    const schema = await exportedFromFile({
      'a.json': {
        $defs: {b: {type: 'number'}, any: true},
        properties: {b: {$ref: 'b.json'}, c: {$ref: 'c/b.json'}, own: {$ref: '#/$defs/b'}, any: {$ref: '#/$defs/any'}},
      },
      'b.json': {type: 'string'},
      'c/b.json': {type: 'boolean'},
    })
    expect(schema).toEqual({
      $defs: {b: {type: 'number'}, any: true, b1: {type: 'string'}, b2: {type: 'boolean'}},
      properties: {
        b: {$ref: '#/$defs/b1'},
        c: {$ref: '#/$defs/b2'},
        own: {$ref: '#/$defs/b'},
        any: {$ref: '#/$defs/any'},
      },
    })
  })

  test('in the definitions of its draft, if it has none', async () => {
    const $schema = 'https://json-schema.org/draft/2020-12/schema'
    const schema = await exportedFromFile({
      'a.json': {$schema, properties: {'a/b': {$ref: "b.json#/$defs/x~1y%20'z%25"}}},
      'b.json': {$defs: {"x/y 'z%": {type: 'string'}}},
    })
    expect(schema.properties).toEqual({'a/b': {$ref: "#/$defs/x~1y%20'z%25"}})
    const validate = new Ajv2020({strictTypes: false}).compile(schema)
    expect([validate({'a/b': 'x'}), validate({'a/b': 1})]).toEqual([true, false])
  })

  test('booleans, and lists and maps, which can have no $ref', async () => {
    const schema = await exportedFromFile({
      'a.json': {
        properties: {
          any: {$ref: 'b.json#/definitions/any'},
          none: {$ref: 'b.json#/definitions/none'},
          color: {enum: {$ref: 'b.json#/definitions/colors'}},
          map: {type: 'object', properties: {$ref: 'b.json#/definitions/map'}},
          list: {allOf: {$ref: 'b.json#/definitions/list'}},
        },
      },
      'b.json': {
        definitions: {
          any: true,
          none: false,
          colors: ['red'],
          map: {x: {$ref: '#/definitions/s'}},
          list: [{$ref: '#/definitions/s'}],
          s: {type: 'string'},
        },
      },
    })
    expect(schema).toEqual({
      properties: {
        any: {$ref: '#/definitions/any'},
        none: {$ref: '#/definitions/none'},
        color: {enum: ['red']},
        map: {type: 'object', properties: {x: {$ref: '#/definitions/s'}}},
        list: {allOf: [{$ref: '#/definitions/s'}]},
      },
      definitions: {any: true, none: false, s: {type: 'string'}},
    })
  })

  // By the specification, `#/definitions/Name` would be looked for under the nearest `$id`
  test('also where an $id is used as a plain name', async () => {
    const schema = await exported({
      $id: 'Root',
      properties: {a: {$id: 'A', properties: {name: {$ref: '#/definitions/Name'}}}},
      definitions: {Name: {type: 'string'}},
    })
    expect(schema).toEqual({
      $id: 'Root',
      properties: {a: {properties: {name: {$ref: '#/definitions/Name'}}}},
      definitions: {Name: {type: 'string'}},
    })
    expect(new Ajv({strictTypes: false}).compile(schema)({a: {name: 1}})).toBe(false)
  })

  test('what stands in for the value of a keyword', async () => {
    const schema = await exported({
      type: 'object',
      properties: {a: {type: 'string'}},
      required: {$ref: '#/definitions/names'},
      definitions: {names: ['a']},
    } as unknown as JSONSchema)
    expect(schema.required).toEqual(['a'])
    // (also by way of others)
    const properties = {a: {enum: {$ref: '#/definitions/c'}}, b: {allOf: {$ref: '#/definitions/d'}}}
    const chained = await exported({
      properties,
      dependentRequired: {a: {$ref: '#/definitions/names'}},
      definitions: {
        names: ['b'],
        c: {$ref: '#/definitions/colors'},
        colors: [{id: 'red'}],
        d: {$ref: '#/definitions/list'},
        list: [{type: 'string'}],
      },
    } as unknown as JSONSchema)
    expect(chained.properties).toEqual({a: {enum: [{id: 'red'}]}, b: {allOf: [{type: 'string'}]}})
    expect(chained.dependentRequired).toEqual({a: ['b']})
    const whole = {type: 'object', dependentRequired: {$ref: '#/$defs/all'}, $defs: {all: {a: ['b']}}}
    expect((await exported(whole as unknown as JSONSchema)).dependentRequired).toEqual({a: ['b']})
  })

  test('a $recursiveRef next to an empty $dynamicRef, as YAML can have', async () => {
    const $schema = 'https://json-schema.org/draft/2019-09/schema'
    const child = {$recursiveRef: '#', $dynamicRef: null}
    const schema = {$schema, type: 'object', properties: {child}} as unknown as JSONSchema
    expect(await compile(schema, 'Root', {exportSchema: false})).toContain('child?: Root')
  })

  test('what a $ref in data that is also used as a schema leads to', async () => {
    const schema = await exportedFromFile({
      'a.json': {default: {s: {properties: {q: {$ref: 'b.json'}}}}, properties: {a: {$ref: '#/default/s'}}},
      'b.json': {type: 'string'},
    })
    expect(schema.default).toEqual({s: {properties: {q: {$ref: '#/definitions/b'}}}})
  })

  test('not a copy of the schema itself in place of the schema, as its $refs lead elsewhere', async () => {
    const schema = {type: 'object', properties: {o: {$ref: 'other.json'}}}
    const validate = new Ajv().compile(
      await exportedFromFile({
        'm.json': schema,
        'other.json': {type: 'object', properties: {s: {$ref: 'sub/m.json'}}},
        'sub/m.json': schema,
        'sub/other.json': {type: 'string'},
      }),
    )
    expect([validate({o: {s: {o: 'text'}}}), validate({o: {s: {o: {}}}})]).toEqual([true, false])
  })

  // https://json-schema.org/draft/2020-12/json-schema-core#name-extending-recursive-schemas
  test('dynamic references, which lead to the exported schema, also if others are compiled with it', async () => {
    const $schema = 'https://json-schema.org/draft/2020-12/schema'
    const files = {
      'strict.json': {$schema, $dynamicAnchor: 'node', $ref: 'tree.json', unevaluatedProperties: false},
      'tree.json': {
        $schema,
        $dynamicAnchor: 'node',
        type: 'object',
        properties: {children: {type: 'array', items: {$dynamicRef: '#node'}}},
      },
    }
    const names = Object.keys(files)
    const [strict, tree] = await withFiles(files, dir =>
      compileFiles(
        names.map(_ => ({filename: _, outputPath: _.replace('json', 'ts')})),
        {...PLAIN, cwd: dir},
      ),
    )
    const data = {children: [{childen: []}]}
    for (const schema of [valuesOf(strict).StrictSchema, await exportedFromFile(files)]) {
      const validate = new Ajv2020().compile(schema)
      expect([validate({children: [{}]}), validate(data)]).toEqual([true, false])
    }
    expect(new Ajv2020().compile(valuesOf(tree).TreeSchema)(data)).toBe(true)
  })

  test('what a dynamic reference to another file leads to', async () => {
    const $schema = 'https://json-schema.org/draft/2020-12/schema'
    const schema = await exportedFromFile({
      'a.json': {$schema, $dynamicAnchor: 'node', type: 'object', properties: {a: {$dynamicRef: 'tree.json#node'}}},
      'tree.json': {$schema, $dynamicAnchor: 'node', type: 'array'},
    })
    expect(schema.properties).toEqual({a: {$ref: '#'}})
  })

  test('nothing for a dynamic reference to an $id in the same file', async () => {
    const node = (id: string) => ({$id: id, $dynamicAnchor: 'node', type: 'object'})
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: {x: {$dynamicRef: 'tree#node'}},
      'x-owner': {id: 'a', $id: 'b', title: 'B'},
      $defs: {
        leaf: {$id: 'leaf', $dynamicAnchor: 'l', properties: {l: {$dynamicRef: '#l'}}},
        tree: node('tree'),
        strict: {...node('strict'), properties: {}},
      },
    }
    expect(await exported(schema as JSONSchema)).toEqual(schema)
  })

  test('without names under unknown keywords, which would change where paths lead', async () => {
    const c = {id: 'C', $id: 'C', type: 'object', properties: {x: {$ref: '#/components/schemas/B'}}}
    const files = {
      'a.json': {
        properties: {x: {$ref: '#/components/schemas/C/properties/x'}, b: {$ref: 'b.json'}},
        components: {schemas: {C: c, B: {type: 'string'}}},
        'x-owner': {$id: 'team', id: 1, title: 'A'},
      },
      'b.json': {type: 'number', 'x-owner': {$id: 'team', id: 'b', title: 'B'}},
    }
    const schema = await exportedFromFile(files)
    expect(schema.components.schemas.C).toEqual({type: c.type, properties: c.properties})
    expect(schema.definitions.b['x-owner']).toEqual({id: 'b', title: 'B'})
    const validate = new Ajv({strict: false}).compile(schema)
    expect([{x: 'a', b: 1}, {x: 1}, {b: 'a'}].map(_ => validate(_))).toEqual([true, false, false])
  })

  test('without what looks like names where validators look for none', async () => {
    const kept = {
      errorMessage: {properties: {$id: 'bad id', c: 'bad c'}},
      'x-owners': [{$id: 'team', title: 'A'}],
      components: {schemas: {id: true, tsType: true, A: {type: 'string'}}},
    }
    const [a, b] = ['id', 'A'].map(_ => ({$ref: `#/components/schemas/${_}`}))
    const schema = await exportedFromFile({
      'a.json': {...kept, properties: {a, b, c: {$ref: 'b.json'}}},
      'b.json': {type: 'number'},
    })
    expect(schema).toMatchObject(kept)
    expect(new Ajv({strict: false}).compile(schema)({b: 1})).toBe(false)
  })

  test('with dynamic references as they were written where validators do not look', async () => {
    const $schema = 'https://json-schema.org/draft/2020-12/schema'
    const T = {type: 'array', items: {$dynamicRef: 'tree.json#node'}}
    const schema = await exportedFromFile({
      'a.json': {$schema, properties: {b: {$ref: 'b.json'}}, components: {schemas: {T}}, 'x-docs': {$ref: 'c.json'}},
      'b.json': {type: 'string'},
      'c.json': {$schema, properties: {t: {$ref: 'a.json#/components/schemas/T'}}},
      'tree.json': {$schema, $dynamicAnchor: 'node', type: 'number'},
    })
    expect(schema.components.schemas.T).toEqual(T)
  })

  test('without the $id of data that a path leads through', async () => {
    const q = {type: 'object', properties: {e: {$ref: '#/definitions/z'}}}
    for (const $ref of ['#/default/alias/properties/q', '#/default/s/properties/q']) {
      const schema = await exportedFromFile({
        'a.json': {
          properties: {c: {$ref: 'b.json'}, d: {$ref}},
          default: {alias: {$ref: '#/default/s'}, s: {$id: 'S', properties: {q}}},
          definitions: {z: {type: 'number'}},
        },
        'b.json': {type: 'string'},
      })
      expect(new Ajv({strict: false}).compile(schema)({d: {e: 'a'}})).toBe(false)
    }
  })

  test('but not what only an unknown keyword refers to', async () => {
    const schema = {type: 'string', 'x-docs': {$ref: 'b.json'}}
    expect(await exportedFromFile({'a.json': schema, 'b.json': {type: 'number'}})).toEqual(schema)
  })
})

suite('exportSchema for several files', () => {
  const FILES = {
    'person.json': {...PERSON, properties: {name: {type: 'string'}, home: {$ref: 'address.json'}}},
    'address.json': {title: 'Address', type: 'object', properties: {}, additionalProperties: false},
  }

  test('compileFiles', async () => {
    const [person] = await withFiles(FILES, dir =>
      compileFiles(
        Object.keys(FILES).map(_ => ({filename: _, outputPath: _.replace('json', 'ts')})),
        {bannerComment: '', cwd: dir, exportSchema: 'ajv'},
      ),
    )
    expect(person).toStartWith(`import type {JSONSchemaType} from "ajv";
import type {Address} from "./address.js";
`)
    expect(valuesOf(person).PersonSchema.definitions).toEqual({address: FILES['address.json']})
  })

  test('compileFiles needs an output that can hold a value', () => {
    expect(compileFiles([{filename: 'a.json', outputPath: 'a.d.ts'}], {exportSchema: true})).rejects.toThrow(
      '"a.d.ts" can\'t hold the schema that exportSchema adds',
    )
  })

  test('one output has the schema of each file, called after its type', async () => {
    const kind = (_: string) => ({title: 'Kind', enum: [_]})
    const files = {
      ...FILES,
      'a.json': kind('a'),
      'b.json': kind('b'),
      'copy/a.json': kind('a'),
      'home.json': {$ref: 'address.json'},
    }
    const text = await withFiles(files, dir =>
      compileToOneFile(
        Object.keys(files).map(_ => join(dir, _)),
        PLAIN,
      ),
    )
    const values = valuesOf(text)
    const names = Object.keys(values)
    expect(names.sort()).toEqual([
      'AKindSchema',
      'AddressSchema',
      'BKindSchema',
      'CopyAKindSchema',
      'HomeAddressSchema',
      'PersonSchema',
    ])
    names.forEach(_ =>
      expect(text).toMatch(new RegExp(`^export (type|interface) ${_.replace(/^Home|Schema$/g, '')} `, 'm')),
    )
    expect([values.AKindSchema.enum, values.BKindSchema.enum]).toEqual([['a'], ['b']])
  })
})

suite('schemas with one type and different rules are called after their files', () => {
  test('so that no import means another one once a file is added', async () => {
    const files = {'a.json': {title: 'Kind', type: 'string'}, 'b.json': {title: 'Kind', type: 'string', minLength: 9}}
    const text = await withFiles(files, dir =>
      compileToOneFile(
        ['a.json', 'b.json'].map(_ => join(dir, _)),
        {...PLAIN, exportSchema: 'ajv'},
      ),
    )
    expect(text.match(/^export .*?(?= =)/gm)).toEqual([
      'export type Kind',
      'export const AKindSchema: JSONSchemaType<Kind>',
      'export const BKindSchema: JSONSchemaType<Kind>',
    ])
    const more = {...files, 'c.json': {title: 'AKind', type: 'number'}}
    const values = valuesOf(
      await withFiles(more, dir =>
        compileToOneFile(
          Object.keys(more).map(_ => join(dir, _)),
          PLAIN,
        ),
      ),
    )
    expect(values.AKindSchema).toEqual(more['c.json'])
    expect(values.AKindSchema1).toEqual(more['a.json'])
  })
})

suite('exportSchema on the command line', () => {
  const run = (files: Record<string, unknown>, args: string[], outputs: string[]) =>
    withFiles(files, dir => {
      const {status, stderr, stdout} = spawnSync('node', [CLI, ...args], {cwd: dir, encoding: 'utf8', input: ''})
      const read = (_: string) => (existsSync(join(dir, _)) ? readFileSync(join(dir, _), 'utf8') : undefined)
      return {status, stderr: stderr.trim(), stdout, texts: outputs.map(read)}
    })
  const FILES = {'schemas/person.json': PERSON, 'schemas/sub/pet.json': {title: 'Pet', type: 'string'}}

  test('needs no value, and does not take the input for one', async () => {
    const {stdout} = await run(FILES, ['--exportSchema', 'schemas/person.json'], [])
    expect(stdout).toContain('PersonSchema: {')
    for (const args of [['--exportSchema=ajv'], ['--exportSchema', 'ajv']]) {
      expect((await run(FILES, [...args, 'schemas/person.json'], [])).stdout).toContain(
        'PersonSchema: JSONSchemaType<Person> = {',
      )
    }
    expect((await run(FILES, ['--no-exportSchema', 'schemas/person.json'], [])).stdout).not.toContain('PersonSchema')
  })

  test('a directory gets .ts files', async () => {
    const outputs = ['types/person.ts', 'types/sub/pet.ts', 'types/person.d.ts']
    for (const input of ['schemas', 'schemas/**/*.json']) {
      const {stderr, texts} = await run(FILES, ['-i', input, '-o', 'types', '--exportSchema'], outputs)
      expect(stderr).toBe('')
      expect(texts[0]).toContain('PersonSchema')
      expect(texts[1]).toContain('PetSchema')
      expect(texts[2]).toBeUndefined()
    }
  })

  test("a directory does not get types in place of somebody's code", async () => {
    const args = ['-i', 'schemas', '-o', 'src', '--exportSchema']
    for (const [mine, ...flags] of [
      ['export const mine = 1\n'],
      ['export const PersonSchema: z.ZodType = z.any()\n', '--bannerComment='],
      ['// Hi\nexport const PersonSchema: JSONSchemaType<Person> = {}\n', '--bannerComment=// Hi'],
    ]) {
      const files = {...FILES, 'src/person.ts': mine}
      const {status, stderr, texts} = await run(files, [...args, ...flags], ['src/person.ts', 'src/sub/pet.ts'])
      expect(status).toBe(1)
      expect(stderr).toContain('/person.ts" would be replaced, and it may be somebody\'s work')
      expect(texts).toEqual([mine, undefined])
    }
    // (with any banner, what it wrote itself is replaced)
    for (const banner of ['', '// Hi\n// you', undefined]) {
      const flags = banner === undefined ? {} : {bannerComment: banner}
      const old = await compile({title: 'Person', type: 'string'}, 'Person', {exportSchema: true, ...flags})
      const given = banner === undefined ? args : [...args, `--bannerComment=${banner}`]
      const again = await run({...FILES, 'src/person.ts': old.replace(/\n/g, '\r\n')}, given, ['src/person.ts'])
      expect(again).toMatchObject({status: 0, stderr: ''})
      expect(again.texts[0]).toContain('minLength')
    }
  })

  test('a new banner is no reason to leave a file alone', async () => {
    const args = ['-i', 'schemas', '-o', 'src', '--bannerComment=// New']
    for (const [type, mine] of [
      [true, ''],
      ['ajv', ''],
      [true, 'export const work = 1\n'],
      ['ajv', "import {work} from './work'\nwork()\n"],
    ] as const) {
      const old = await compile({...PERSON, required: []}, 'Person', {exportSchema: type, bannerComment: '// Old'})
      const file = old.replace('\n', `\n${mine}`)
      const {status, texts} = await run(
        {...FILES, 'schemas/person.json': PERSON, 'src/person.ts': file},
        [...args, `--exportSchema=${type}`],
        ['src/person.ts'],
      )
      expect(status).toBe(mine ? 1 : 0)
      expect(texts[0]).toStartWith(mine ? '// Old' : '// New')
    }
  })

  test("a config file without a banner does not get types in place of somebody's code", async () => {
    const mine = 'export const isSchema: boolean = check()\n'
    const config = "export default {input: 'schemas', output: 'src', exportSchema: true}"
    const files = {...FILES, 'json2ts.config.mjs': config, 'src/person.ts': mine}
    const {status, texts} = await run(files, [], ['src/person.ts'])
    expect(status).toBe(1)
    expect(texts).toEqual([mine])
  })

  test('a schema called .d.json gets a .ts file too', async () => {
    const files = {'schemas/a.d.json': PERSON}
    const {texts} = await run(files, ['-i', 'schemas', '-o', 'types', '--exportSchema'], ['types/a.ts', 'types/a.d.ts'])
    expect(texts[0]).toContain('PersonSchema')
    expect(texts[1]).toBeUndefined()
  })

  test('in a config file', async () => {
    const entries = [
      {input: 'schemas', output: 'types', exportSchema: 'ajv'},
      {input: 'schemas', output: 'all.ts', exportSchema: true},
    ]
    const files = {...FILES, 'json2ts.config.mjs': `export default ${JSON.stringify(entries)}`}
    const {status, texts} = await run(files, [], ['types/person.ts', 'all.ts'])
    expect(status).toBe(0)
    expect(texts[0]).toContain('export const PersonSchema: JSONSchemaType<Person> =')
    expect(texts[1]).toContain('export const PersonSchema: {[keyword: string]: any} =')
  })

  test('tells of files that are left once it is turned off', async () => {
    const old = await compile(PERSON, 'Person', {exportSchema: true})
    const {status, stderr} = await run({...FILES, 'types/person.ts': old}, ['-i', 'schemas', '-o', 'types'], [])
    expect(status).toBe(0)
    expect(stderr).toMatch(/^warning: "types\/+person.ts" is left from --exportSchema/)
  })

  test('tells of a file with validators that is left, whatever its banner', async () => {
    const old = await compile(PERSON, 'Person', {validators: true, bannerComment: ''})
    const {stderr} = await run({...FILES, 'types/person.ts': old}, ['-i', 'schemas', '-o', 'types'], [])
    expect(stderr).toMatch(/^warning: "types\/+person.ts" is left from/)
  })

  // The output is code that runs, and a schema may come from a stranger
  test('a tsType can only be a simple type', async () => {
    const withType = (tsType: string) => compile({type: 'object', properties: {a: {tsType}}}, 'A', {exportSchema: true})
    expect(await withType('Map<string, Date>')).toContain('a?: Map<string, Date>')
    await expect(withType('string}\nconsole.log(1)\ninterface X {b: string')).rejects.toThrow(
      'is not a type that the option exportSchema takes',
    )
  })

  test('a .d.ts file is an error, also in a config file', async () => {
    const message = `error: "person.d.ts" can't hold the schema that exportSchema adds, as a .d.ts file has no values. Use "person.ts" instead.`
    const args = ['-i', 'schemas/person.json', '-o', 'person.d.ts', '--exportSchema']
    expect(await run(FILES, args, ['person.d.ts'])).toMatchObject({status: 1, stderr: message, texts: [undefined]})
    const entry = (input: string) => `export default {input: ${input}, output: 'person.d.ts', exportSchema: true}`
    for (const input of ["'schemas/person.json'", '() => ({})']) {
      const files = {...FILES, 'json2ts.config.mjs': entry(input)}
      expect(await run(files, [], ['person.d.ts'])).toMatchObject({status: 1, stderr: message, texts: [undefined]})
    }
  })
})
