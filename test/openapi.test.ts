import {beforeAll, describe, expect, test} from 'bun:test'
import {spawnSync} from 'child_process'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {dirname, join, resolve} from 'path'
import ts from 'typescript'
import {compile, compileFiles, compileFromFile, compileToOneFile, JSONSchema, Options} from '../src'
import {hasOnly} from './e2eCases'
import {loadValidators} from './loadValidators'

const suite = hasOnly() ? describe.skip : describe

/*
 * The specifications: https://spec.openapis.org/oas/v3.0.4.html, https://spec.openapis.org/oas/v3.1.1.html and
 * https://spec.openapis.org/oas/v3.2.0.html. A link below is to the newest one that says it.
 */

const OK = {200: {description: 'OK'}}
const JSON_OF = (schema: object) => ({content: {'application/json': {schema}}})
const REF = (name: string, section = 'schemas') => ({$ref: `#/components/${section}/${name}`})

const documentOf = (parts: object, openapi: unknown = '3.1.1') => ({
  openapi,
  info: {title: 'Pets', version: '1'},
  ...parts,
})

const generate = (parts: object, options: Partial<Options> = {}, version?: unknown) =>
  compile(documentOf(parts, version) as JSONSchema, 'Api', {bannerComment: '', ...options})

/** What is in the output for a name: the text of its declaration */
function declarationOf(output: string, name: string): string {
  const file = ts.createSourceFile('a.ts', output, ts.ScriptTarget.Latest, true)
  const found = file.statements.find(
    _ => (ts.isInterfaceDeclaration(_) || ts.isTypeAliasDeclaration(_)) && _.name.text === name,
  )
  if (!found) {
    throw new Error(`There is no ${name} in:\n${output}`)
  }
  return found.getText()
}

/** The errors in `code`, which can import the output from './api' */
function errorsIn(output: string, code: string): string[] {
  const dir = resolve(__dirname, 'openapi-virtual')
  const files = new Map([
    [join(dir, 'api.ts'), output],
    [join(dir, 'use.ts'), code],
  ])
  const options: ts.CompilerOptions = {
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ESNext,
    types: [],
  }
  const host = ts.createCompilerHost(options)
  const {fileExists, getSourceFile, readFile} = host
  host.directoryExists = _ => resolve(_) === dir || ts.sys.directoryExists(_)
  host.fileExists = _ => files.has(resolve(_)) || fileExists(_)
  host.readFile = _ => files.get(resolve(_)) ?? readFile(_)
  host.getSourceFile = (name, ...rest) =>
    files.has(resolve(name))
      ? ts.createSourceFile(name, files.get(resolve(name))!, ts.ScriptTarget.ESNext)
      : getSourceFile(name, ...rest)
  const program = ts.createProgram([...files.keys()], options, host)
  return ts.getPreEmitDiagnostics(program).map(_ => ts.flattenDiagnosticMessageText(_.messageText, '\n'))
}

async function withFiles<T>(files: Record<string, string>, use: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'openapi-'))
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), {recursive: true})
      writeFileSync(join(dir, name), text)
    }
    return await use(dir)
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

const CLI = resolve(__dirname, '../dist/src/cli.js')
const run = (args: string[], cwd: string, input = '') => {
  const {status, stderr, stdout} = spawnSync('node', [CLI, ...args], {cwd, encoding: 'utf8', input})
  return {status, stderr, stdout}
}

const PETS = {
  paths: {
    '/pets/{id}': {
      parameters: [{name: 'id', in: 'path', required: true, schema: {type: 'string'}}],
      get: {
        operationId: 'getPet',
        summary: 'One pet',
        parameters: [
          {name: 'fields', in: 'query', schema: {type: 'array', items: {type: 'string'}}},
          {name: 'X-Trace', in: 'header', required: true, schema: {type: 'string'}},
        ],
        responses: {
          200: {description: 'The pet', ...JSON_OF(REF('Pet'))},
          default: REF('Problem', 'responses'),
        },
      },
      put: {
        requestBody: {required: true, ...JSON_OF(REF('Pet'))},
        responses: {204: {description: 'Done'}},
      },
    },
  },
  components: {
    schemas: {
      Pet: {
        type: 'object',
        required: ['name'],
        properties: {name: {type: 'string'}, age: {type: 'integer'}, tag: {type: 'string', default: 'new'}},
      },
    },
    responses: {
      Problem: {
        description: 'What went wrong',
        ...JSON_OF({type: 'object', required: ['message'], properties: {message: {type: 'string'}}}),
      },
    },
  },
}

suite('OpenAPI documents', () => {
  test('a whole document', async () => {
    expect(await generate(PETS)).toMatchSnapshot()
  })

  test('objects fit a `Record`, unless they are to be interfaces', async () => {
    const parts = {components: {schemas: {Pet: {type: 'object', properties: {name: {type: 'string'}}}}}}
    const use = `import type {Pet} from './api'\nexport const use = (_: Pet): Record<string, unknown> => _`
    const output = await generate(parts)
    expect(declarationOf(output, 'Pet')).toBe('export type Pet = {\n  name?: string;\n};')
    expect(errorsIn(output, use)).toEqual([])
    const asInterface = await generate(parts, {declarationStyle: 'interface'})
    expect(declarationOf(asInterface, 'Pet')).toBe('export interface Pet {\n  name?: string;\n}')
    expect(errorsIn(asInterface, use).join()).toContain('Index signature')
  })

  // https://spec.openapis.org/oas/v3.2.0.html#openapi-object
  test.each(['3.0.0', '3.0.4', '3.1.0', '3.1.1', '3.2.0', 3, 3.1])('version %p', async version => {
    expect(await generate(PETS, {}, version)).toBe(await generate(PETS))
  })

  // In 3.1, a document needs one of `paths`, `components` and `webhooks`: https://spec.openapis.org/oas/v3.1.1.html#openapi-object
  test('documents that have no paths', async () => {
    const schemas = {Pet: {type: 'string'}}
    expect(declarationOf(await generate({components: {schemas}}), 'Pet')).toBe('export type Pet = string;')
    const output = await generate({webhooks: {added: {post: {responses: OK}}}})
    expect(declarationOf(output, 'webhooks')).toContain('added: {')
    expect(declarationOf(output, 'paths')).toBe('export type paths = {\n  [k: string]: never;\n};')
  })

  test('other documents and schemas are what they were', async () => {
    const output = await compile({type: 'object', properties: {openapi: {type: 'string'}, info: {}, paths: {}}}, 'A')
    expect(output).toContain('export interface A {\n  openapi?: string;')
    // (our docs once said to add `definitions` for the types of the schemas alone)
    const definitions = {Pet: REF('Pet')}
    const old = await generate({...PETS, definitions}, {unreachableDefinitions: true})
    expect(old).toContain('export type Api = unknown;')
    expect(old).toContain('export interface Pet {')
  })

  test('the same output each time, and no change to the document', async () => {
    const document = documentOf(PETS)
    const before = JSON.stringify(document)
    const output = await compile(document as JSONSchema, 'Api', {bannerComment: ''})
    expect(JSON.stringify(document)).toBe(before)
    expect(await compile(document as JSONSchema, 'Other', {bannerComment: ''})).toBe(output)
  })
})

suite('operations', () => {
  const operationOf = async (operation: object, more: object = {}, options?: Partial<Options>, version?: string) =>
    declarationOf(
      await generate({paths: {'/a': {post: {operationId: 'a', ...operation}}}, ...more}, options, version),
      'operations',
    )

  // https://spec.openapis.org/oas/v3.2.0.html#path-item-object
  test('a parameter of an operation replaces that of its path with the same name and place', async () => {
    const id = (type: string, place = 'query') => ({name: 'id', in: place, schema: {type}})
    const output = await generate({
      paths: {
        '/a': {
          parameters: [id('string'), id('string', 'header')],
          get: {parameters: [id('integer')], responses: OK},
        },
      },
    })
    expect(output).toContain('    get: {\n      parameters: {\n        query?: {\n          id?: number;\n        };')
    expect(output).toContain('        header?: {\n          id?: string;\n        };')
  })

  // https://spec.openapis.org/oas/v3.2.0.html#parameter-object
  test('path parameters are always required', async () => {
    const parameters = [{name: 'id', in: 'path', schema: {type: 'string'}}]
    expect(await operationOf({parameters})).toContain('    path: {\n        id: string;')
  })

  test('Accept, Content-Type and Authorization are not asked for as headers, which the specification says to ignore', async () => {
    const parameters = ['accept', 'Content-Type', 'Authorization', 'X-A'].map(name => ({
      name,
      in: 'header',
      required: true,
      schema: {type: 'string'},
    }))
    const output = await operationOf({parameters})
    expect(output).toContain('accept?: string;\n        "Content-Type"?: string;\n        Authorization?: string;')
    expect(output).toContain('"X-A": string;')
  })

  test('parameters with `content` in place of a `schema`', async () => {
    const parameters = [{name: 'filter', in: 'query', ...JSON_OF({type: 'array', items: {type: 'number'}})}]
    expect(await operationOf({parameters})).toContain('filter?: number[];')
  })

  test('schemas within parameters can refer to others', async () => {
    const schema = {oneOf: [{type: 'array', items: REF('Id')}, {type: 'null'}]}
    const output = await operationOf(
      {parameters: [{name: 'ids', in: 'query', schema}]},
      {components: {schemas: {Id: {type: 'string', pattern: '^a'}}}},
    )
    expect(output).toContain('ids?: Id[] | null;')
  })

  // One can leave it out, as the server knows what it is then
  test('what one sends stays optional if it has a default, also with removeOptionalIfDefaultExists', async () => {
    const schema = () => ({type: 'object', properties: {size: {type: 'number', default: 1}}})
    const nullable = {...schema(), nullable: true}
    const output = await operationOf(
      {
        parameters: [{name: 'page', in: 'query', schema: {type: 'number', default: 1}}],
        requestBody: JSON_OF({type: 'object', properties: {deep: {type: 'array', items: schema()}, nullable}}),
        responses: {200: {description: 'OK', ...JSON_OF(schema())}},
      },
      {},
      {removeOptionalIfDefaultExists: true},
      '3.0.4',
    )
    expect(output).toContain('page?: number;')
    expect(output.match(/size\?: number;/g)).toHaveLength(2)
    expect(output.match(/size: number;/g)).toHaveLength(1)
  })

  test('the default of a property counts if it can be null, but not that of what it refers to', async () => {
    const schemas = {
      Codec: {type: 'string', default: 'a'},
      Call: {type: 'object', properties: {codec: REF('Codec'), size: {type: 'number', nullable: true, default: 1}}},
    }
    const output = await generate({components: {schemas}}, {removeOptionalIfDefaultExists: true}, '3.0.3')
    expect(declarationOf(output, 'Call')).toContain('codec?: Codec;')
    expect(declarationOf(output, 'Call')).toContain('size: number | null;')
    expect(output).toContain('@default "a"')
  })

  test('nor that of a property that it refers to, but one that is called `default` is no default', async () => {
    const text = await generate(
      {
        components: {
          schemas: {
            Pet: {
              type: 'object',
              properties: {
                size: {type: 'string', default: 'm'},
                other: {$ref: '#/components/schemas/Pet/properties/size'},
              },
            },
            More: {...REF('Pet'), minProperties: 1, required: ['size']},
            Address: {type: 'object', properties: {$ref: '#/components/schemas/Shared/$defs/fields'}},
            Shared: {$defs: {fields: {street: {type: 'string'}, default: {type: 'boolean'}}}},
          },
        },
      },
      {removeOptionalIfDefaultExists: true},
    )
    expect(errorsIn(text, `import type {Pet} from './api'\nexport const a: Pet = {size: 's'}`)).toEqual([])
    expect(errorsIn(text, `import type {Pet} from './api'\nexport const a: Pet = {other: 's'}`)).toHaveLength(1)
    expect(declarationOf(text, 'Address')).toContain('default?: boolean')

    expect(text).not.toMatch(/other: string/)
    // (so what another one asks for still counts)
    const rules = await generate(
      {
        components: {
          schemas: {
            Pet: {type: 'object', properties: {size: {type: 'string', default: 'm'}}},
            Toy: {
              type: 'object',
              properties: {size: {$ref: '#/components/schemas/Pet/properties/size'}, unit: {type: 'string'}},
              dependentRequired: {size: ['unit']},
            },
          },
        },
      },
      {removeOptionalIfDefaultExists: true},
    )
    expect(errorsIn(rules, `import type {Toy} from './api'\nexport const a: Toy = {size: 's'}`)).toHaveLength(1)
  })

  test('nor in a copy, or for rules between properties', async () => {
    const properties = {codec: REF('Codec'), rate: {type: 'number'}}
    const output = await generate(
      {
        components: {
          schemas: {
            Codec: {type: 'string', default: 'a'},
            Call: {type: 'object', properties: {codec: REF('Codec')}},
            Copy: {type: 'object', properties: {call: {...REF('Call'), maxProperties: 3}}},
            Need: {type: 'object', properties, dependentRequired: {codec: ['rate']}},
          },
        },
      },
      {removeOptionalIfDefaultExists: true},
    )
    expect(output).not.toContain('codec: Codec')
    const use = (need: string) => `import type {Need} from './api'\nexport const n: Need = ${need}`
    expect(errorsIn(output, use(`{codec: 'a'}`))).toHaveLength(1)
    expect(errorsIn(output, use('{rate: 1}'))).toEqual([])
  })

  test('that also goes for a schema that leads back to itself', async () => {
    const schema = {
      type: 'object',
      properties: {
        size: {type: 'number', default: 1},
        child: {$ref: '#/paths/~1a/post/requestBody/content/application~1json/schema'},
      },
    }
    const output = await generate(
      {paths: {'/a': {post: {requestBody: JSON_OF(schema), responses: OK}}}},
      {removeOptionalIfDefaultExists: true},
    )
    expect(output).toContain('size?: number;')
    expect(output).not.toContain('size: number;')
    expect(errorsIn(output, 'export {}')).toEqual([])
  })

  // (as YAML can have it: `schema: *Pet`)
  test('a component keeps its name if a body has the same object', async () => {
    const Pet = {type: 'object', properties: {size: {type: 'number', default: 1}}}
    const post = (schema: object) => ({post: {requestBody: JSON_OF(schema), responses: OK}})
    const output = await generate(
      {paths: {'/a': post(Pet), '/b': post(REF('Pet'))}, components: {schemas: {Pet}}},
      {removeOptionalIfDefaultExists: true},
    )
    expect(output.match(/"application\/json": Pet;/g)).toHaveLength(2)
  })

  test('that also goes for parameters, streams, and what is beside a reference, but not for what comes back', async () => {
    const schema = {type: 'object', properties: {size: {type: 'number', default: 1}}}
    const output = await generate(
      {
        paths: {
          '/a': {
            post: {
              parameters: [
                {name: 'filter', in: 'query', schema},
                {name: 'q', in: 'cookie', content: {'application/json': {schema}}},
              ],
              requestBody: {
                content: {'a/stream': {itemSchema: schema}, 'a/beside': {schema: {...REF('Id'), ...schema}}},
              },
              responses: {
                200: {
                  description: 'OK',
                  headers: {'X-Size': {schema}},
                  content: {'a/b': {schema}},
                },
              },
            },
          },
        },
        components: {schemas: {Id: {type: 'object', properties: {id: {type: 'string'}}}}},
      },
      {removeOptionalIfDefaultExists: true},
      '3.2.0',
    )
    expect(output.match(/size\?: number;/g)).toHaveLength(4)
    expect(output.match(/size: number;/g)).toHaveLength(2)
  })

  // https://spec.openapis.org/oas/v3.2.0.html#request-body-object
  test('a request body is optional unless it says that it is required', async () => {
    const body = JSON_OF({type: 'string'})
    expect(await operationOf({requestBody: body})).toContain('requestBody?: {')
    expect(await operationOf({requestBody: {...body, required: true}})).toContain('requestBody: {')
    expect(await operationOf({})).toContain('requestBody?: never;')
    const requestBodies = {Body: {...body, required: true}}
    expect(await operationOf({requestBody: REF('Body', 'requestBodies')}, {components: {requestBodies}})).toContain(
      'requestBody: components["requestBodies"]["Body"];',
    )
  })

  // https://spec.openapis.org/oas/v3.2.0.html#responses-object
  test('responses by their status', async () => {
    const responses = {200: {description: 'a'}, '4XX': {description: 'b'}, default: {description: 'c'}, 'x-a': {}}
    const output = await operationOf({responses})
    // (openapi-fetch compares the keys with numbers)
    expect(output.match(/^ {6}\S+: \{$/gm)).toEqual(['      200: {', '      "4XX": {', '      default: {'])
  })

  // https://spec.openapis.org/oas/v3.2.0.html#header-object
  test('response headers', async () => {
    const schema = {type: 'integer'}
    const headers = {'X-Limit': {required: true, schema}, 'X-Left': REF('Left', 'headers')}
    const components = {headers: {Left: {description: 'how many', schema}}}
    const output = await operationOf({responses: {200: {description: 'OK', headers}}}, {components})
    expect(output).toContain('"X-Limit": number;')
    expect(output).toContain('"X-Left"?: components["headers"]["Left"];')
  })

  // https://spec.openapis.org/oas/v3.2.0.html#callback-object
  test('callbacks', async () => {
    const callbacks = {done: {'{$request.body#/url}': {post: {requestBody: JSON_OF({type: 'string'}), responses: OK}}}}
    const output = await operationOf({callbacks})
    expect(output).toContain('callbacks: {\n      done: {\n        "{$request.body#/url}": {')
  })

  test('two operations with one id, which is a mistake, still have their own types', async () => {
    const operation = (type: string) => ({operationId: 'a', requestBody: JSON_OF({type}), responses: OK})
    const output = await generate({paths: {'/a': {get: operation('string'), post: operation('number')}}})
    expect(output).toContain('get: operations["a"];')
    expect(declarationOf(output, 'paths')).toContain('"application/json": number;')
    expect(declarationOf(output, 'operations')).toContain('"application/json": string;')
  })

  test('comments say what the document says, and what is deprecated', async () => {
    const output = await generate({
      paths: {'/a': {get: {operationId: 'a', summary: 'Short', description: 'Long', deprecated: true, responses: OK}}},
    })
    expect(output).toContain('    /**\n     * Short\n     *\n     * Long\n     * @deprecated\n     */\n    get: ')
  })

  // https://spec.openapis.org/oas/v3.2.0.html#fixed-fields-6
  test('the methods of 3.2: query, and additionalOperations', async () => {
    const operation = {responses: OK}
    const output = await generate(
      {paths: {'/a': {query: operation, additionalOperations: {LINK: operation}}}},
      {},
      '3.2.0',
    )
    expect(declarationOf(output, 'paths')).toMatch(/\n {4}query: \{\n[^]*\n {4}LINK: \{\n/)
    expect(await generate({paths: {'/a': {get: operation}}})).not.toContain('LINK')
  })

  // https://spec.openapis.org/oas/v3.2.0.html#sequential-media-types
  test('the itemSchema of 3.2, for streams', async () => {
    const content = {'text/event-stream': {itemSchema: {type: 'object', properties: {data: {type: 'string'}}}}}
    const output = await operationOf({responses: {200: {description: 'OK', content}}}, {}, {}, '3.2.0')
    expect(output).toContain('"text/event-stream": {\n            data?: string;\n          }[];')
  })

  // https://spec.openapis.org/oas/v3.2.0.html#parameter-locations
  test('the querystring parameters of 3.2', async () => {
    const schema = {type: 'object', required: ['q'], properties: {q: {type: 'string'}}}
    const form = {'application/x-www-form-urlencoded': {schema}}
    const parameters = (content: object) => [{name: 'any', in: 'querystring', required: true, content}]
    const output = await operationOf({parameters: parameters(form)}, {}, {}, '3.2.0')
    expect(output).toContain('query: {\n        q: string;\n      };')
    const other = await operationOf({parameters: parameters(JSON_OF(schema).content)}, {}, {}, '3.2.0')
    expect(other).toContain('querystring: {\n        q: string;\n      };')
  })
})

suite('components', () => {
  const schemasOf = (schemas: object, options?: Partial<Options>, version?: string) =>
    generate({components: {schemas}}, options, version)

  test('each schema has a type of its own, by its key', async () => {
    const output = await schemasOf({
      'user-name': {type: 'string', title: 'Name of a user'},
      Tree: {type: 'object', title: 'Tree', properties: {next: REF('Tree'), who: REF('user-name')}},
      paths: {type: 'number'},
      Error: {$id: 'https://example.com/problem', type: 'boolean'},
    })
    expect(declarationOf(output, 'components')).toContain(
      'schemas: {\n    "user-name": UserName;\n    Tree: Tree;\n    paths: Paths;\n    Error: Error;\n  };',
    )
    // (a title is no name here: many tools write one for every property)
    expect(output).toContain('/**\n * Name of a user\n */\nexport type UserName = string;')
    expect(declarationOf(output, 'Tree')).toBe('export type Tree = {\n  next?: Tree;\n  who?: UserName;\n};')
    expect(output).toContain('export type Paths = number;')
    expect(output).toContain('export type Error = boolean;')
  })

  test('its name is its key, also if it has an `id`', async () => {
    const text = await generate({components: {schemas: {Pet: {id: 'pet-model', type: 'object', properties: {}}}}})
    expect(text).toContain('export type Pet = {')
  })

  // Such documents often come from somebody else
  test('a tsType can only be a type', async () => {
    const withType = (tsType: string) =>
      generate({components: {schemas: {A: {type: 'object', properties: {a: {tsType}}}}}})
    expect(await withType('Map<string, Date>')).toContain('a?: Map<string, Date>')
    await expect(withType('string}; alert(1); type B = {')).rejects.toThrow(
      'is not a type that an OpenAPI document may have',
    )
    const tsType = 'string}; alert(1); type B = {'
    const responses = {R: {description: 'OK', tsType}}
    await expect(generate({components: {responses, schemas: {A: REF('R', 'responses')}}})).rejects.toThrow('may have')
    // (as is a name that could be taken for code)
    const get = {operationId: '\u2028`${alert(1)}`', responses: OK}
    expect(errorsIn(await generate({paths: {'/a': {get}}}, {validators: true}), 'export {}')).toEqual([])
  })

  test('objects are closed unless the document or the options say otherwise', async () => {
    const schemas = {
      A: {type: 'object', properties: {a: {type: 'string'}}},
      B: {type: 'object', properties: {a: {type: 'string'}}, additionalProperties: true},
      C: {type: 'object'},
    }
    const output = await schemasOf(schemas)
    expect(['A', 'B', 'C'].map(_ => declarationOf(output, _).includes('[k: string]: unknown;'))).toEqual([
      false,
      true,
      true,
    ])
    expect(declarationOf(await schemasOf(schemas, {additionalProperties: true}), 'A')).toContain('[k: string]: unknown')
  })

  test('an object of a list of objects', async () => {
    const schemas = {
      Game: {type: 'object', enum: [{id: 1}, {id: 2}]},
      Only: {type: 'object', const: {id: 1}},
      Empty: {type: 'object', enum: [{}]},
      EmptyOrText: {type: ['object', 'string'], enum: [{}, 'x']},
    }
    const output = await schemasOf(schemas)
    const code = `import type {Empty, Game, Only} from './api'
      export const all: [Game, Only, Empty] = [{id: 2}, {id: 1}, {}]`
    expect(errorsIn(output, code)).toEqual([])
    expect(declarationOf(output, 'Empty')).toContain('[k: string]: never;')
    expect(
      errorsIn(output, `import type {EmptyOrText} from './api'\nexport const x: EmptyOrText = {a: 1}`),
    ).toHaveLength(1)
  })

  test('an empty list of properties is none', async () => {
    const schemas = {
      Any: {type: 'object', properties: {}},
      Untyped: {properties: {}},
      None: {type: 'object', properties: {}, additionalProperties: false},
      Part: {
        allOf: [
          {type: 'object', properties: {}},
          {type: 'object', properties: {a: {type: 'string'}}},
        ],
      },
      Either: {properties: {}, oneOf: [{type: 'string'}, {type: 'number'}]},
      List: {properties: {}, prefixItems: [{type: 'string'}]},
      Text: {properties: {}, default: 'x'},
      Status: {type: 'string', enum: ['on', 'off']},
      Ids: {type: 'array', items: {type: 'number'}},
      StatusPart: {allOf: [REF('Status'), {description: 'Is it on?', properties: {}}]},
      IdsPart: {allOf: [REF('Ids'), {properties: {}}]},
    }
    const output = await schemasOf(schemas)
    expect(declarationOf(output, 'Any')).toBe('export type Any = {\n  [k: string]: unknown;\n};')
    expect(declarationOf(output, 'Untyped')).toBe('export type Untyped = {\n  [k: string]: unknown;\n};')
    expect(declarationOf(output, 'None')).toBe('export type None = {\n  [k: string]: never;\n};')
    expect(declarationOf(output, 'Part')).toContain('a?: string;')
    expect(declarationOf(output, 'Either')).toBe('export type Either = string | number;')
    const code = `import type {components} from './api'\ntype Schemas = components['schemas']
      export const list: Schemas['List'] = ['a'], text: Schemas['Text'] = 'x'
      export const status: Schemas['StatusPart'] = 'on', ids: Schemas['IdsPart'] = [1]`
    expect(errorsIn(output, code)).toEqual([])
  })

  // https://spec.openapis.org/oas/v3.0.4.html#fixed-fields-20 and https://spec.openapis.org/oas/v3.1.1.html#schema-object
  test('null in 3.0 and in 3.1', async () => {
    const old = {A: {type: 'string', nullable: true}, B: {type: 'object', properties: {a: REF('A')}}}
    expect(await schemasOf(old, {}, '3.0.4')).toContain('export type A = string | null;')
    expect(await schemasOf({A: {type: ['string', 'null']}})).toContain('export type A = string | null;')
  })

  // https://spec.openapis.org/oas/v3.1.1.html#reference-object
  test('references to every kind of component, and what is beside them', async () => {
    const output = await generate({
      paths: {
        '/a': REF('Item', 'pathItems'),
        '/b': {
          post: {
            parameters: [REF('Page', 'parameters')],
            requestBody: REF('Body', 'requestBodies'),
            responses: {200: {...REF('Done', 'responses'), description: 'Other words'}},
            callbacks: {done: REF('Call', 'callbacks')},
          },
        },
      },
      components: {
        parameters: {Page: {name: 'page', in: 'query', required: true, schema: {type: 'integer'}}},
        requestBodies: {Body: JSON_OF({type: 'string'}), Same: REF('Body', 'requestBodies')},
        responses: {Done: {description: 'Done'}},
        pathItems: {Item: {get: {responses: OK}}},
        callbacks: {Call: {'{$url}': {post: {responses: OK}}}},
      },
    })
    const paths = declarationOf(output, 'paths')
    expect(paths).toContain('"/a": components["pathItems"]["Item"];')
    expect(paths).toContain('page: components["parameters"]["Page"];')
    expect(paths).toContain('requestBody?: components["requestBodies"]["Body"];')
    expect(paths).toContain('* Other words\n         */\n        200: components["responses"]["Done"];')
    expect(paths).toContain('done: components["callbacks"]["Call"];')
    expect(declarationOf(output, 'components')).toContain('Same: components["requestBodies"]["Body"];')
    expect(errorsIn(output, 'export {}')).toEqual([])
  })

  test('all mistakes are reported at once, with their lines', () => {
    const paths = {
      '/a': {get: {parameters: [{name: 'a', in: 'query', schema: {type: 'strin'}}], responses: {200: REF('Nope')}}},
    }
    const schemas = {A: {type: 'array', minItems: 3, maxItems: 1}}
    const {status, stderr} = run([], '.', JSON.stringify(documentOf({paths, components: {schemas}}), null, 2))
    expect(status).toBe(1)
    expect(stderr).toContain('Did you mean "string"?\n\n  <stdin>:15:23')
    expect(stderr).toContain('leads nowhere: there is no "Nope" in "schemas".\n\n  <stdin>:21:21')
    expect(stderr).toContain('maxItems must not be less than minItems\n\n  <stdin>:')
  })

  test('a reference to nowhere is an error', async () => {
    const paths = {'/a': {get: {responses: {200: REF('Nope', 'responses')}}}}
    await expect(generate({paths})).rejects.toThrow('#/components/responses/Nope')
  })

  test('one operation for two paths, whose parameters differ', async () => {
    const operation = {operationId: 'getOne', responses: OK}
    const parameters = [{name: 'id', in: 'path', required: true, schema: {type: 'string'}}]
    const output = await generate({
      paths: {'/a/{id}': {parameters, get: operation}, '/b': {get: operation}, '/c/{id}': {parameters, get: operation}},
    })
    expect(
      errorsIn(
        output,
        `import type {operations, paths} from './api'
         export const a: operations['getOne']['parameters']['path'] = {id: 'a'}
         export const b: paths['/b']['get']['parameters']['path'] = undefined
         export const c: paths['/c/{id}']['get'] = {} as operations['getOne']`,
      ),
    ).toEqual([])
  })

  test('an example is data, whatever is in it', async () => {
    const example = {$ref: '#/nowhere', type: 1, properties: 'none'}
    const output = await generate({
      components: {
        schemas: {A: {type: 'object', example, properties: {example: {type: 'string', example}}}, B: {example}},
      },
    })
    expect(declarationOf(output, 'A')).toContain('example?: string;')
  })

  test('a schema that was left empty', async () => {
    const Pet = {type: 'object', properties: {any: REF('Any')}}
    const output = await generate({components: {schemas: {Any: null, Pet}}})
    expect(declarationOf(output, 'Any')).toBe('export type Any = unknown;')
    expect(errorsIn(output, 'export {}')).toEqual([])
  })

  // DigitalOcean's document does that for all of them, and Spotify's refers to a file that it doesn't have
  test('an operation that is a reference, and extensions of schemas', async () => {
    const get = {
      operationId: 'getOne',
      parameters: [{name: 'page', in: 'query', schema: {type: 'integer', 'x-policy': [{$ref: './nowhere.yaml'}]}}],
      responses: OK,
    }
    const output = await generate({'x-operations': {one: get}, paths: {'/a': {get: {$ref: '#/x-operations/one'}}}})
    expect(output).toContain('get: operations["getOne"];')
    expect(output).toContain('page?: number;')
  })

  // https://spec.openapis.org/oas/v3.0.4.html#reference-object
  test('3.0 ignores what is beside a reference, but for nullable', async () => {
    const schemas = {
      Kind: {type: 'string', enum: ['a', 'b']},
      More: {...REF('Kind'), properties: {b: {type: 'integer'}}},
      Pet: {
        type: 'object',
        properties: {
          kind: {type: 'object', ...REF('Kind')},
          other: {nullable: true, enum: ['c'], ...REF('Kind')},
          own: {tsType: 'MyKind', ...REF('Kind')},
          part: {$ref: '#/components/schemas/More/properties/b'},
        },
      },
    }
    const output = await generate({components: {schemas}}, {}, '3.0.3')
    expect(declarationOf(output, 'Pet')).toContain('kind?: Kind;')
    expect(declarationOf(output, 'Pet')).toContain('other?: Kind | null;')
    expect(declarationOf(output, 'Pet')).toContain('own?: MyKind;')
    expect(declarationOf(output, 'Pet')).toContain('part?: number;')
  })

  test('a path that refers to an extension', async () => {
    const text = await generate({
      paths: {'x-health': {get: {responses: OK}}, '/health': {$ref: '#/paths/x-health'}},
    })
    expect(
      errorsIn(text, `import type {paths} from './api'\nexport type A = paths['/health']['get']['responses'][200]`),
    ).toEqual([])
  })

  test('a path that leads back to itself', async () => {
    const callbacks = {again: {'{$url}': {$ref: '#/paths/~1a'}}}
    const output = await generate({paths: {'/a': {post: {callbacks, responses: OK}}}})
    expect(output).toContain('"{$url}": paths["/a"];')
    expect(errorsIn(output, 'export {}')).toEqual([])
  })
})

// https://spec.openapis.org/oas/v3.2.0.html#discriminator-object
suite('discriminators', () => {
  const kind = (type: object = {type: 'string'}) => ({type: 'object', required: ['kind'], properties: {kind: type}})
  const typesOf = (schemas: object, version?: string) => generate({components: {schemas}}, {}, version)

  test('the names of the schemas, for a union', async () => {
    const output = await typesOf({
      Cat: kind(),
      Dog: {type: 'object', properties: {kind: {type: 'string'}}},
      Pet: {oneOf: [REF('Cat'), REF('Dog')], discriminator: {propertyName: 'kind'}},
    })
    expect(declarationOf(output, 'Cat')).toContain('kind: "Cat";')
    expect(declarationOf(output, 'Dog')).toContain('kind: "Dog";')
    expect(
      errorsIn(
        output,
        `import type {Pet, Dog} from './api'\nexport const f = (_: Pet): Dog | 0 => _.kind === 'Dog' ? _ : 0`,
      ),
    ).toEqual([])
  })

  test('a mapping, by name or by reference', async () => {
    const mapping = {cat: '#/components/schemas/Cat', kitten: 'Cat', dog: 'Dog'}
    const output = await typesOf({
      Cat: kind(),
      Dog: kind(),
      Pet: {anyOf: [REF('Cat'), REF('Dog')], discriminator: {propertyName: 'kind', mapping}},
    })
    expect(declarationOf(output, 'Cat')).toContain('kind: "cat" | "kitten";')
    expect(declarationOf(output, 'Dog')).toContain('kind: "dog";')
  })

  test('schemas that extend the one with the discriminator', async () => {
    const output = await typesOf({
      Pet: {...kind(), discriminator: {propertyName: 'kind', mapping: {cat: '#/components/schemas/Cat'}}},
      Cat: {allOf: [REF('Pet'), {type: 'object', properties: {lives: {type: 'integer'}}}]},
      Lion: {allOf: [REF('Cat')]},
    })
    expect(
      errorsIn(
        output,
        `import type {Cat, Lion} from './api'\nexport const c: Cat['kind'][] = ['cat', 'Lion'], l: Lion['kind'] = 'Lion'`,
      ),
    ).toEqual([])
    expect(errorsIn(output, `import type {Lion} from './api'\nexport const l: Lion['kind'] = 'cat'`)).toHaveLength(1)
  })

  // https://github.com/Azure/autorest/blob/main/docs/extensions/readme.md#x-ms-discriminator-value
  test('the value that a schema says is its own, as in the documents of Azure', async () => {
    const value = (_: string) => ({'x-ms-discriminator-value': _})
    const schemas = {
      Event: {...kind(), discriminator: {propertyName: 'kind'}},
      Started: {allOf: [REF('Event')], ...value('App/Started')},
      Failed: {allOf: [REF('Started')], ...value('App/Failed')},
      Other: {allOf: [REF('Event')]},
      Cat: {...kind(), ...value('#cat')},
      Dog: {...kind(), ...value('#dog')},
      Pet: {
        oneOf: [REF('Cat'), REF('Dog')],
        discriminator: {propertyName: 'kind', mapping: {dog: '#/components/schemas/Dog'}},
      },
    }
    const output = await typesOf(schemas)
    const code = `import type {Cat, Dog, Failed, Other, Started} from './api'
      type Same<A, B> = [A, B] extends [B, A] ? true : false
      export const all: [
        Same<Started['kind'], 'App/Started' | 'App/Failed'>,
        Same<Failed['kind'], 'App/Failed'>,
        Same<Other['kind'], 'Other'>,
        Same<Cat['kind'], '#cat'>,
        Same<Dog['kind'], 'dog'>,
      ] = [true, true, true, true, true]`
    expect(errorsIn(output, code)).toEqual([])
    const {Failed} = loadValidators(await generate({components: {schemas}}, {validators: true}))
    expect(['App/Failed', 'Failed'].map(kind => Failed.is({kind}))).toEqual([true, false])
  })

  test('a reference that leads nowhere, beside one', async () => {
    const Base = {type: 'object', discriminator: {propertyName: 'kind'}, properties: {kind: {type: 'string'}}}
    const childOf = (part: object) => generate({components: {schemas: {Base, Child: {allOf: [REF('Base'), part]}}}})
    await expect(childOf(REF('Nope'))).rejects.toThrow('#/components/schemas/Nope')
    await expect(childOf({$ref: 5})).rejects.toThrow('Failed to resolve $ref "5"')
    await expect(childOf({properties: {kind: REF('Nope')}})).rejects.toThrow('#/components/schemas/Nope')
  })

  test('one for a property that is no string has no values', async () => {
    const output = await typesOf({
      Page: {
        type: 'object',
        required: ['content'],
        properties: {content: {type: 'array', items: {}}},
        discriminator: {propertyName: 'content'},
      },
      Pets: {allOf: [REF('Page'), {type: 'object', properties: {content: {type: 'array', items: {type: 'number'}}}}]},
    })
    expect(errorsIn(output, `import type {Pets} from './api'\nexport const _: Pets = {content: [1]}`)).toEqual([])
    expect(output).not.toContain('"Pets"')
  })

  test.each([
    ['in an `allOf`', {description: 'The brand', allOf: [REF('Brand')]}],
    ['in a `oneOf`', {oneOf: [REF('Brand'), {type: 'number'}]}],
    ['in an `anyOf` of an `allOf`', {anyOf: [{allOf: [REF('Brand')]}]}],
    ['without a `type`', {properties: {name: {type: 'string'}}}],
    ['with a type for all properties', {additionalProperties: {type: 'string'}}],
    ['that has more beside a reference', {...REF('Brand'), minProperties: 1}],
  ])('nor has one for an object %s', async (_, brand) => {
    const Brand = {type: 'object', properties: {name: {type: 'string'}}}
    const discriminator = {propertyName: 'brand'}
    const output = await typesOf({
      Brand,
      Base: {type: 'object', properties: {brand}, discriminator},
      Car: {allOf: [REF('Base'), {type: 'object', properties: {wheels: {type: 'number'}}}]},
      Bike: {type: 'object', required: ['brand'], properties: {brand}},
      Any: {oneOf: [REF('Bike')], discriminator},
    })
    const code = `import type {Bike, Car} from './api'
      export const all: [Car, Bike] = [{brand: {name: 'x'}}, {brand: {name: 'x'}}]`
    expect(errorsIn(output, code)).toEqual([])
    expect(output).not.toMatch(/"(Car|Bike)";/)
    // (the type of both requires it all the same, as for any other discriminator)
    expect(errorsIn(output, `import type {Car} from './api'\nexport const car: Car = {wheels: 4}`)).toHaveLength(1)
  })

  test.each([
    {allOf: [REF('Kind')], properties: {}},
    {...REF('Kind'), additionalProperties: {}},
    {enum: ['Car', 'Bike'], properties: {}},
    {allOf: [REF('Kind')], properties: {name: {type: 'string'}}},
    {anyOf: [REF('Kind'), {type: 'object'}], additionalProperties: {type: 'string'}},
  ])('a list of properties beside what allows a string makes it no object: %j', async kind => {
    const output = await typesOf({
      Kind: {type: 'string'},
      Base: {type: 'object', properties: {kind}, discriminator: {propertyName: 'kind'}},
      Car: {allOf: [REF('Base'), {type: 'object', properties: {wheels: {type: 'number'}}}]},
      Bike: {allOf: [REF('Base')]},
    })
    expect(declarationOf(output, 'Car')).toContain('kind: "Car";')
  })

  test('one that can be a string among others has values', async () => {
    const output = await typesOf({
      Kind: {type: 'string'},
      Base: {
        type: 'object',
        properties: {kind: {oneOf: [{type: 'number'}, {description: 'Its kind', allOf: [REF('Kind')]}]}},
        discriminator: {propertyName: 'kind'},
      },
      Car: {allOf: [REF('Base'), {type: 'object', properties: {wheels: {type: 'number'}}}]},
    })
    expect(declarationOf(output, 'Car')).toContain('kind: "Car";')
  })

  test('what a schema says itself comes first', async () => {
    const output = await typesOf({
      Const: kind({const: 'c'}),
      Own: kind({type: 'string', enum: ['own', 'Shared', 'Const']}),
      Shared: {allOf: [kind({const: 'shared'}), {type: 'object', properties: {a: {type: 'string'}}}]},
      Number: kind({type: 'integer'}),
      Pet: {
        oneOf: [REF('Const'), REF('Own'), REF('Shared'), REF('Number')],
        discriminator: {propertyName: 'kind'},
      },
    })
    expect(declarationOf(output, 'Const')).toContain('kind: "c";')
    expect(declarationOf(output, 'Own')).toContain('kind: "own";')
    expect(declarationOf(output, 'Shared')).not.toContain('"Shared"')
    expect(declarationOf(output, 'Number')).toContain('kind: number;')
  })

  test('members with something beside their reference, and several names for one schema', async () => {
    const output = await typesOf({
      Feline: REF('Cat'),
      Cat: kind({type: 'string', readOnly: true, default: 'Cat'}),
      Dog: kind(),
      Pet: {
        oneOf: [
          {...REF('Cat'), description: 'Meows'},
          {...REF('Dog'), required: ['name'], properties: {name: {type: 'string'}}},
        ],
        discriminator: {propertyName: 'kind'},
      },
    })
    expect(declarationOf(output, 'Cat')).toContain('kind: "Cat";')
    expect(declarationOf(output, 'Dog')).toContain('kind: "Dog";')
  })

  test('values in a list of schemas, and those that another union uses', async () => {
    const mapping = {card: '#/components/schemas/Card', gift: '#/components/schemas/Card'}
    const output = await typesOf({
      Reference: kind({anyOf: [{type: 'string', enum: ['reference']}, {type: 'null'}]}),
      Item: {oneOf: [REF('Reference')], discriminator: {propertyName: 'kind'}},
      Card: kind(),
      Payment: {oneOf: [REF('Card')], discriminator: {propertyName: 'kind', mapping}},
      Donated: kind({type: 'string', enum: ['card', 'gift', 'cash']}),
      Donation: {oneOf: [REF('Donated')], discriminator: {propertyName: 'kind'}},
    })
    expect(declarationOf(output, 'Reference')).toContain('kind: "reference" | null;')
    expect(declarationOf(output, 'Donated')).toContain('kind: "card" | "gift" | "cash";')
  })

  test('one list of values for several unions, and one that has null', async () => {
    const mapping = {cat: '#/components/schemas/Cat', dog: '#/components/schemas/Dog'}
    const orNull = {anyOf: [{type: 'string', enum: ['cat', 'dog', 'fish']}, {type: 'null'}]}
    const text = await generate(
      {
        components: {
          schemas: {
            Kind: {type: 'string', enum: ['cat', 'dog', 'fish']},
            Cat: kind(REF('Kind')),
            Dog: kind(orNull),
            Fish: kind(REF('Kind')),
            Furry: {oneOf: [REF('Cat'), REF('Dog')], discriminator: {propertyName: 'kind', mapping}},
            Wet: {
              oneOf: [REF('Fish')],
              discriminator: {propertyName: 'kind', mapping: {fish: '#/components/schemas/Fish'}},
            },
            Either: {type: 'object', required: ['kind'], properties: {kind: orNull}},
            Any: {
              oneOf: [REF('Either'), REF('Furred')],
              discriminator: {propertyName: 'kind', mapping: {cat: 'Furred'}},
            },
            Furred: kind({type: 'string', enum: ['cat']}),
          },
        },
      },
      {validators: true},
    )
    expect(declarationOf(text, 'Cat')).toContain('kind: "cat";')
    expect(declarationOf(text, 'Fish')).toContain('kind: "fish";')
    expect(declarationOf(text, 'Either')).toContain('kind: "dog" | "fish" | null;')
    expect((loadValidators(text) as any).Either.is({kind: null})).toBe(true)
  })

  test('one that extends it with more beside a reference', async () => {
    const output = await typesOf({
      Pet: {...kind({type: 'string', enum: ['cat', 'dog']}), discriminator: {propertyName: 'kind'}},
      Cat: {...REF('Pet'), properties: {lives: {type: 'integer'}}},
    })
    expect(errorsIn(output, `import type {Cat} from './api'\nexport const c: Cat = {kind: 'cat', lives: 9}`)).toEqual(
      [],
    )
  })

  test('one that extends both a union and the one with the discriminator', async () => {
    const discriminator = {propertyName: 'kind'}
    const output = await typesOf({
      Leaf: {allOf: [REF('Extended'), {type: 'object', properties: {leaf: {type: 'string'}}}]},
      Extended: {allOf: [REF('Pet'), {type: 'object', properties: {name: {type: 'string'}}}], discriminator},
      Pet: {oneOf: [REF('Cat'), REF('Dog')], discriminator},
      Cat: kind(),
      Dog: kind(),
    })
    const use = `import type {Leaf} from './api'\nexport const l: Leaf = {kind: 'Cat', leaf: 'a'}`
    expect(errorsIn(output, use)).toEqual([])
  })

  test('one schema by two of its names', async () => {
    const output = await typesOf({
      Cat: kind(),
      Feline: REF('Cat'),
      Pet: {oneOf: [REF('Cat'), REF('Feline')], discriminator: {propertyName: 'kind'}},
    })
    expect(declarationOf(output, 'Cat')).toContain('kind: "Cat" | "Feline";')
  })

  const lives = {type: 'object', required: ['lives'], properties: {lives: {type: 'integer'}}}

  test.each([
    [
      'on two levels, children first',
      {
        Cat: {allOf: [REF('Pet'), lives]},
        Pet: {allOf: [REF('Animal'), {type: 'object', properties: {name: {type: 'string'}}}], oneOf: [REF('Cat')]},
        Animal: {...kind(), oneOf: [REF('Pet')], discriminator: {propertyName: 'kind'}},
      },
    ],
    [
      'with something beside the references',
      {
        Pet: {type: 'object', properties: {kind: {type: 'string'}}, oneOf: [{...REF('Cat'), required: ['lives']}]},
        Cat: {allOf: [{...REF('Pet'), required: ['kind']}, lives]},
      },
    ],
    [
      'with a reference in place of allOf',
      {
        Pet: {...kind(), oneOf: [REF('Cat')], discriminator: {propertyName: 'kind'}},
        Cat: {...REF('Pet'), ...lives},
      },
    ],
    [
      'that has nothing else',
      {
        Pet: {type: 'object', oneOf: [REF('Cat')], discriminator: {propertyName: 'kind'}},
        Cat: {allOf: [REF('Pet'), lives]},
      },
    ],
  ])('one that lists what extends it, %s', async (_, schemas) => {
    const output = await typesOf(schemas)
    const use = (cat: string) => errorsIn(output, `import type {Cat} from './api'\nexport const c: Cat = ${cat}`)
    expect(use(`{kind: 'Cat', lives: 9}`)).toEqual([])
    expect(use(`{lives: 9}`)).toHaveLength(1)
    expect(use(`{kind: 'Cat', lives: 9, livess: 9}`)).toHaveLength(1)
  })

  test('what extends one that lists it keeps the rest of what that says', async () => {
    const text = await generate(
      {
        components: {
          schemas: {
            Pet: {...kind(), anyOf: [{required: ['a']}, {required: ['b']}], oneOf: [REF('Cat')]},
            Cat: {allOf: [REF('Pet'), lives]},
          },
        },
      },
      {validators: true},
    )
    const {Cat} = loadValidators(text) as any
    expect([{a: 1}, {}].map(_ => Cat.is({kind: 'Cat', lives: 9, ..._}))).toEqual([true, false])
  })

  test('and what that has from another', async () => {
    const output = await typesOf({
      Base: {type: 'object', required: ['id'], properties: {id: {type: 'string'}}},
      Pet: {...REF('Base'), oneOf: [REF('Cat')], discriminator: {propertyName: 'kind'}},
      Cat: {allOf: [REF('Pet'), lives]},
    })
    const use = `import type {Cat} from './api'\nexport const c: Cat = `
    expect(errorsIn(output, `${use}{id: 'a', kind: 'Cat', lives: 9}`)).toEqual([])
    expect(errorsIn(output, `${use}{kind: 'Cat', lives: 9}`)).toHaveLength(1)
  })

  test('one that lists the schemas that extend it', async () => {
    const output = await typesOf({
      Pet: {...kind(), oneOf: [REF('Cat'), REF('Lion')], discriminator: {propertyName: 'kind'}},
      Cat: {allOf: [REF('Pet'), {type: 'object', required: ['lives'], properties: {lives: {type: 'integer'}}}]},
      Lion: {allOf: [REF('Cat'), {type: 'object', properties: {mane: {type: 'string'}}}]},
    })
    expect(
      errorsIn(
        output,
        `import type {Cat, Lion, Pet} from './api'
         export const c: Cat = {kind: 'Cat', lives: 9}, l: Lion = {kind: 'Lion', lives: 1, mane: 'a'}, p: Pet = c`,
      ),
    ).toEqual([])
  })

  // https://spec.openapis.org/oas/v3.2.0.html#fixed-fields-21
  test('the defaultMapping of 3.2, for what has another value or none', async () => {
    const discriminator = {propertyName: 'kind', defaultMapping: 'Other'}
    const other = {type: 'object', properties: {kind: {type: 'string'}}}
    const output = await typesOf(
      {Cat: kind(), Other: other, Pet: {oneOf: [REF('Cat'), REF('Other')], discriminator}},
      '3.2.0',
    )
    expect(declarationOf(output, 'Cat')).toContain('kind: "Cat";')
    expect(declarationOf(output, 'Other')).toContain('kind?: string;')
  })
})

suite('clients', () => {
  let output = ''
  beforeAll(async () => {
    output = await generate(PETS)
  })
  const errorsWith = (code: string) =>
    errorsIn(
      output,
      `import createClient from 'openapi-fetch'
       import type {components, operations, paths, Pet} from './api'
       const client = createClient<paths>({baseUrl: 'https://example.com'})
       const params = {path: {id: 'a'}, header: {'X-Trace': 'a'}}
       export async function f() { ${code} }
       export type {components, operations, Pet}`,
    )

  test('openapi-fetch knows what to send and what comes back', () => {
    expect(
      errorsWith(`
        const {data, error} = await client.GET('/pets/{id}', {params: {...params, query: {fields: ['name']}}})
        if (data) { const pet: Pet = data; const name: string = data.name }
        else { const message: string = error.message }
        await client.PUT('/pets/{id}', {params: {path: {id: 'a'}}, body: {name: 'a'}})
        const schema: components['schemas']['Pet'] = {name: 'a'}
        const status: keyof operations['getPet']['responses'] = 200`),
    ).toEqual([])
  })

  // openapi-fetch goes through all that a response holds, and takes `string & {}` for an object
  test('openapi-fetch gives a string for any string of which the document lists some', async () => {
    const open = {anyOf: [{type: 'string', enum: ['a', 'b']}, {type: 'string'}]}
    const schema = {type: 'object', required: ['open'], properties: {open}, additionalProperties: open}
    const responses = {200: {description: 'OK', content: {'application/json': {schema}}}}
    const code = `
      import createClient from 'openapi-fetch'
      import type {paths} from './api'
      const {data} = await createClient<paths>().GET('/a')
      export const all: string[] = data ? [data.open, data.other] : []`
    expect(errorsIn(await generate({paths: {'/a': {get: {responses}}}}), code)).toEqual([])
  })

  test.each([
    `await client.GET('/pets')`,
    `await client.POST('/pets/{id}', {params})`,
    `await client.GET('/pets/{id}', {params: {path: {id: 'a'}}})`,
    `await client.GET('/pets/{id}', {params: {...params, query: {field: []}}})`,
    `await client.PUT('/pets/{id}', {params: {path: {id: 'a'}}, body: {name: 'a', age: '1'}})`,
    `await client.PUT('/pets/{id}', {params: {path: {id: 'a'}}})`,
    `(await client.GET('/pets/{id}', {params})).data?.nope`,
  ])('openapi-fetch finds the mistake in %s', code => {
    expect(errorsWith(code)).not.toEqual([])
  })
})

const FILES = {
  'api.yaml': `
    openapi: 3.0
    info: {title: Pets, version: 1.0.0}
    paths:
      /pets/{id}: {$ref: paths/pet.yaml}
    components:
      schemas:
        Pet: {$ref: schemas/Pet.yaml}`,
  'paths/pet.yaml': `
    parameters: [{$ref: ../shared.yaml#/Id}]
    get:
      responses:
        200: {description: OK, content: {application/json: {schema: {$ref: ../schemas/Pet.yaml}}}}
        404: {$ref: ../shared.yaml#/NotFound}`,
  'schemas/Pet.yaml': `
    type: object
    properties: {owner: {$ref: Owner.yaml}, friends: {type: array, items: {$ref: Pet.yaml}}}`,
  'schemas/Owner.yaml': 'type: object\ntitle: Who owns it\nproperties: {name: {type: string}}',
  'shared.yaml': `
    Id: {name: id, in: path, required: true, schema: {type: string}}
    NotFound: {description: Gone, content: {application/json: {schema: {type: object, properties: {id: {type: string}}}}}}`,
}

suite('files', () => {
  test('a document in several files', () =>
    withFiles(FILES, async dir => {
      const output = await compileFromFile(join(dir, 'api.yaml'), {bannerComment: '', cwd: dir})
      expect(output).toMatchSnapshot()
      expect(errorsIn(output, 'export {}')).toEqual([])
    }))

  test('whole sections, and a mapping, in files of their own', () =>
    withFiles(
      {
        'api.yaml': `
          openapi: 3.1.0
          info: {title: Pets, version: 1.0.0}
          paths: {$ref: paths.yaml, /more: {get: {operationId: more, responses: {200: {description: OK}}}}}
          components: {$ref: parts/components.yaml, schemas: {Own: {type: string}, Empty: }}`,
        'paths.yaml': `
          /pets:
            parameters: {$ref: 'parts/lists.yaml#/parameters'}
            get:
              responses: {$ref: 'parts/lists.yaml#/responses'}`,
        'parts/components.yaml': 'schemas: {$ref: schemas.yaml}',
        'parts/lists.yaml': `
          parameters: [{name: page, in: query, schema: {type: integer}}]
          responses: {200: {description: OK, content: {application/json: {schema: {$ref: '../api.yaml#/components/schemas/Own'}}}}}`,
        'parts/schemas.yaml': `
          Pet:
            oneOf: [{$ref: cat.yaml}, {$ref: dog.yaml}]
            discriminator: {propertyName: kind, mapping: {meow: cat.yaml, woof: ./dog.yaml}}`,
        'parts/cat.yaml': 'type: object\nrequired: [kind]\nproperties: {kind: {type: string}}',
        'parts/dog.yaml': 'type: object\nrequired: [kind]\nproperties: {kind: {type: string}, age: {type: integer}}',
      },
      async dir => {
        const output = await compileFromFile(join(dir, 'api.yaml'), {bannerComment: '', cwd: dir})
        expect(output).toContain('page?: number;')
        expect(output).toContain('get: operations["more"];')
        expect(output).toContain('"application/json": Own;')
        expect(output).not.toContain('Own1')
        expect(output).toContain('Pet: Pet;')
        expect(declarationOf(output, 'Cat')).toContain('kind: "meow";')
        expect(declarationOf(output, 'Dog')).toContain('kind: "woof";')
      },
    ))

  test('a mapping that was right before the document was split, and names from another file', () =>
    withFiles(
      {
        'api.yaml': `
          openapi: 3.1.0
          info: {title: Pets, version: 1.0.0}
          components:
            schemas:
              Pet: {$ref: Pet.yaml}
              Other: {$ref: Other.yaml}
              Cat: {type: object, required: [kind], properties: {kind: {type: string}}}
              Dog: {type: object, required: [kind], properties: {kind: {type: string}, age: {type: integer}}}
              Hound: {$ref: '#/components/schemas/Dog'}`,
        'Pet.yaml': `
          oneOf: [{$ref: 'api.yaml#/components/schemas/Cat'}]
          discriminator: {propertyName: kind, mapping: {meow: '#/components/schemas/Cat'}}`,
        'Other.yaml': `
          oneOf: [{$ref: 'api.yaml#/components/schemas/Hound'}]
          discriminator: {propertyName: kind}`,
      },
      async dir => {
        const output = await compileFromFile(join(dir, 'api.yaml'), {bannerComment: '', cwd: dir})
        expect(declarationOf(output, 'Cat')).toContain('kind: "meow";')
        expect(declarationOf(output, 'Dog')).toContain('kind: "Hound";')
      },
    ))

  // https://spec.openapis.org/oas/v3.0.4.html#reference-object
  test('a file with a $schema goes by that, also if an API of 3.0 refers to it', () =>
    withFiles(
      {
        'api.yaml': `
          openapi: 3.0.3
          info: {title: Pets, version: 1.0.0}
          components: {schemas: {Pet: {$ref: pet.json}}}`,
        'pet.json': JSON.stringify({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          $ref: '#/$defs/Base',
          required: ['name'],
          $defs: {Base: {type: 'object', properties: {name: {type: 'string'}}}},
        }),
      },
      async dir => {
        const output = await compileFromFile(join(dir, 'api.yaml'), {bannerComment: '', cwd: dir})
        expect(
          errorsIn(output, `import type {components} from './api'\nexport const p: components['schemas']['Pet'] = {}`),
        ).toHaveLength(1)
      },
    ))

  test('the names in a document that others share', () =>
    withFiles(
      {
        'api.yaml': `
          openapi: 3.1.0
          info: {title: Pets, version: 1.0.0}
          components:
            schemas:
              Pet: {$ref: 'common.yaml#/components/schemas/Pet'}
              Kitty: {$ref: 'common.yaml#/components/schemas/Cat'}`,
        'common.yaml': `
          openapi: 3.1.0
          info: {title: Common, version: 1.0.0}
          components:
            schemas:
              Cat: {type: object, required: [kind], properties: {kind: {type: string}}}
              Pet: {oneOf: [{$ref: '#/components/schemas/Cat'}], discriminator: {propertyName: kind}}`,
      },
      async dir => {
        const output = await compileFromFile(join(dir, 'api.yaml'), {bannerComment: '', cwd: dir})
        expect(output).toContain('kind: "Cat";')
      },
    ))

  test('a file has the name of the component that refers to it, not that of an alias for that', () =>
    withFiles(
      {
        'api.yaml': `
          openapi: 3.1.0
          info: {title: Pets, version: 1.0.0}
          components:
            schemas:
              Animal: {$ref: '#/components/schemas/Cat'}
              BigCat: {$ref: ./Cat.yaml, required: [size]}
              Cat: {$ref: ./Cat.yaml}
              Pet: {$ref: ./Pet.yaml}`,
        'Pet.yaml': 'oneOf: [{$ref: ./Cat.yaml}]\ndiscriminator: {propertyName: kind}',
        'Cat.yaml': 'type: object\nrequired: [kind]\nproperties: {kind: {type: string}}',
      },
      async dir => {
        const output = await compileFromFile(join(dir, 'api.yaml'), {bannerComment: '', cwd: dir})
        expect(output).toContain('kind: "Cat";')
      },
    ))

  test('what is data stays so in a file with several paths', () =>
    withFiles(
      {
        'api.yaml': `
          openapi: 3.1.0
          info: {title: Pets, version: 1.0.0}
          paths: {/a: {$ref: 'paths.yaml#/a'}}`,
        'paths.yaml': `
          a:
            get:
              responses:
                200:
                  description: OK
                  links: {x: {requestBody: {$ref: nowhere.yaml}}}
                  content:
                    application/json: {schema: {type: string}, example: {$ref: nowhere.yaml}, x-a: {$ref: nowhere.yaml}}`,
      },
      async dir => {
        const output = await compileFromFile(join(dir, 'api.yaml'), {bannerComment: '', cwd: dir})
        expect(output).toContain('"application/json": string;')
      },
    ))

  test('a schema that is called like something with data, by its $anchor', () =>
    withFiles(
      {
        'api.yaml': `
          openapi: 3.1.0
          info: {title: Pets, version: 1.0.0}
          components: {schemas: {L: {$ref: 'parts.yaml#link'}}}`,
        'parts.yaml':
          'components: {schemas: {links: {properties: {self: {$anchor: link, type: object, properties: {a: {type: string}}}}}}}',
      },
      async dir => {
        const output = await compileFromFile(join(dir, 'api.yaml'), {bannerComment: '', cwd: dir})
        expect(output).toContain('a?: string;')
      },
    ))

  test('a schema next to an API is read as a schema, whichever is read first', async () => {
    const files: Record<string, unknown> = {
      'api.json': documentOf({components: {schemas: {A: {type: 'string'}}}}),
      'other.json': {type: 'object', properties: {y: {type: 'string', 'x-a': {$ref: './nowhere.json'}}}},
    }
    const schema = {
      type: 'object',
      properties: {a: {$ref: 'api.json#/components/schemas/A'}, b: {$ref: 'other.json'}},
    } as JSONSchema
    const errors = await Promise.all(
      Object.keys(files).map(slow => {
        const read = async ({url}: {url: string}) => {
          const name = url.split('/').pop()!
          if (name === slow) {
            await new Promise(_ => setTimeout(_, 50))
          }
          if (!files[name]) {
            throw new Error(`No ${name}`)
          }
          return structuredClone(files[name])
        }
        const resolver = {order: 1, canRead: /\.json$/, read}
        return compile(schema, 'Root', {$refOptions: {resolve: {file: resolver as any}}}).then(
          () => 'none',
          () => 'nowhere',
        )
      }),
    )
    expect(errors[0]).toBe(errors[1])
  })

  test('an example is data in every file', () =>
    withFiles(
      {
        'api.yaml': `
          openapi: 3.1.0
          info: {title: Pets, version: 1.0.0}
          components: {schemas: {Pet: {$ref: 'all.yaml#/Pet'}, Example: {$ref: 'all.yaml#/example'}}}`,
        'all.yaml': `
          Pet: {type: object, properties: {name: {type: string}}, example: {$ref: ./nowhere.json, $id: a}}
          example: {type: object, properties: {pet: {$ref: '#/Pet'}}}`,
        'order.json': '{"properties": {"pet": {"$ref": "api.yaml#/components/schemas/Pet"}}}',
      },
      async dir => {
        const options = {bannerComment: '', cwd: dir}
        expect(await compileFromFile(join(dir, 'api.yaml'), options)).toContain('pet?: Pet;')
        expect(await compileFromFile(join(dir, 'order.json'), options)).toContain('name?: string;')
      },
    ))

  // https://spec.openapis.org/oas/v3.2.0.html#oas-self
  test('references by the $self of 3.2', async () => {
    const parts = {
      $self: 'https://example.com/api',
      components: {
        schemas: {
          A: {type: 'string'},
          B: {type: 'array', items: {$ref: 'https://example.com/api#/components/schemas/A'}},
        },
      },
    }
    expect(declarationOf(await generate(parts, {}, '3.2.0'), 'B')).toBe('export type B = A[];')
  })

  test('a file finds another by its $self', () =>
    withFiles(
      {
        'api.yaml': `
          openapi: 3.2.0
          $self: https://example.com/pets
          info: {title: Pets, version: 1.0.0}
          components: {schemas: {Pet: {type: object, properties: {name: {type: string}}}}}`,
        'order.json': '{"properties": {"pet": {"$ref": "https://example.com/pets#/components/schemas/Pet"}}}',
      },
      async dir => {
        const files = ['api.yaml', 'order.json'].map(_ => ({filename: join(dir, _), outputPath: join(dir, `${_}.ts`)}))
        const [, order] = await compileFiles(files, {bannerComment: ''})
        expect(order).toContain('pet?: Pet;')
      },
    ))

  test('the command line and a config file', () =>
    withFiles(FILES, async dir => {
      const direct = run(['api.yaml'], dir)
      expect(direct.stderr).toBe('')
      expect(direct.stdout).toContain('"/pets/{id}": {')
      expect(direct.stdout).not.toContain('friends?: Pet[];\n  [k: string]: unknown;')
      expect(run(['api.yaml', '--additionalProperties'], dir).stdout).toContain(
        'friends?: Pet[];\n  [k: string]: unknown;',
      )
      writeFileSync(join(dir, 'json2ts.config.js'), `module.exports = [{input: 'api.yaml', output: 'api.ts'}]`)
      expect(run([], dir)).toMatchObject({status: 0, stderr: ''})
      expect(readFileSync(join(dir, 'api.ts'), 'utf8')).toBe(direct.stdout)
      expect(run(['--check'], dir).status).toBe(0)
    }))

  test('one of several schemas in one output only has its schemas in there', () =>
    withFiles({...FILES, 'order.json': '{"properties": {"pet": {"$ref": "schemas/Pet.yaml"}}}'}, async dir => {
      const files = ['api.yaml', 'order.json'].map(_ => join(dir, _))
      const output = await compileToOneFile(files, {bannerComment: ''})
      expect(output).toContain('export interface Order {')
      expect(output).not.toContain('interface paths')
      expect(run(['-i', '{api.yaml,order.json}', '-o', 'all.d.ts'], dir).stderr).toContain(
        'To get types for its endpoints, give it an --output of its own.',
      )
    }))

  test('other files can import its types', () =>
    withFiles({...FILES, 'order.json': '{"properties": {"pet": {"$ref": "schemas/Pet.yaml"}}}'}, async dir => {
      const names = ['api.yaml', 'order.json', 'schemas/Pet.yaml']
      const files = names.map(_ => ({filename: join(dir, _), outputPath: join(dir, 'out', `${_}.ts`)}))
      const [api] = await compileFiles(files, {additionalProperties: false, bannerComment: ''})
      expect(api).toMatch(/import type \{.*\bPet\b.*\} from ".\/schemas\/Pet.yaml.js"/)
      expect(api).toContain('export type paths = {')
    }))

  test('an empty list of properties is none in the files of an API too', async () => {
    const responses = {
      200: {description: '', content: {'application/json': {schema: {type: 'object', properties: {}}}}},
    }
    const api = {openapi: '3.1.1', info: {title: 'a', version: '1'}, paths: {'/a': {$ref: './a.json'}}}
    await withFiles({'api.json': JSON.stringify(api), 'a.json': JSON.stringify({get: {responses}})}, async dir => {
      const files = ['api', 'a'].map(_ => ({filename: join(dir, `${_}.json`), outputPath: join(dir, 'out', `${_}.ts`)}))
      const [output] = await compileFiles(files, {bannerComment: ''})
      expect(output).toMatch(/"application\/json": \{\s+\[k: string\]: unknown;/)
    })
  })
})

suite('validators', () => {
  test('exportSchema is an error that leads here', async () => {
    await expect(generate(PETS, {exportSchema: true})).rejects.toThrow('use the option validators')
  })

  // https://spec.openapis.org/oas/v3.2.0.html#data-type-format
  test('formats are only checked if asked for, or if the dialect wants it', async () => {
    const schemas = {Pet: {type: 'object', properties: {mail: {type: 'string', format: 'email'}}}}
    const isChecked = async (version: string, parts: object, options: Partial<Options>) => {
      const text = await generate({components: {schemas}, ...parts}, {validators: true, ...options}, version)
      return !(loadValidators(text) as any).Pet.is({mail: 'nobody'})
    }
    const jsonSchemaDialect = 'http://json-schema.org/draft-07/schema#'
    expect(await isChecked('3.0.4', {}, {})).toBe(false)
    expect(await isChecked('3.1.1', {}, {})).toBe(false)
    expect(await isChecked('3.1.1', {}, {validateFormats: true})).toBe(true)
    expect(await isChecked('3.1.1', {jsonSchemaDialect}, {})).toBe(true)
  })

  test('a schema that adds to another, and one that others give a type again', async () => {
    const UserV1 = {type: 'object', properties: {name: {type: 'string'}}}
    const typed = {type: 'object', description: 'Again', ...REF('UserV1')}
    const text = await generate(
      {
        components: {
          schemas: {
            UserV1,
            UserV2: {...REF('UserV1'), required: ['name']},
            Both: {type: 'object', properties: {a: typed, b: REF('UserV1')}},
          },
        },
      },
      {validators: true},
    )
    const {UserV1: first, UserV2: second} = loadValidators(text) as any
    expect([first.is({}), second.is({}), second.is({name: 'a'})]).toEqual([true, false, true])
  })

  test('the validator of a type is for its own schema, also where a list lost one that extends it', async () => {
    const tag = (key: string) => ({
      type: 'object',
      properties: {tag: {type: 'object', required: [key], properties: {[key]: {type: 'string'}}}},
    })
    const text = await generate(
      {
        components: {
          schemas: {
            Pet: {oneOf: [REF('Cat'), REF('Dog')], discriminator: {propertyName: 'kind'}},
            Cat: {allOf: [REF('Pet'), tag('a'), tag('b')]},
            Dog: {type: 'object', properties: {tag: {$ref: '#/components/schemas/Cat/allOf/1/properties/tag'}}},
          },
        },
      },
      {validators: true},
    )
    expect(declarationOf(text, 'Tag')).toContain('a: string')
    const {Tag} = loadValidators(text) as any
    expect([Tag.is({a: 'x'}), Tag.is({b: 'x'})]).toEqual([true, false])
  })

  test('a status that is no number', async () => {
    const response = {description: 'OK', ...JSON_OF({type: 'string'})}
    const get = {operationId: 'a', responses: {'007': response, 200: response}}
    const text = await generate({paths: {'/a': {get}}}, {validators: true})
    expect(errorsIn(text, 'export {}')).toEqual([])
    expect(Object.keys((loadValidators(text) as any).operations.a.responses)).toEqual(['200', '007'])
  })

  test('for the schemas, and for the JSON bodies of operations', async () => {
    const text = await generate(
      {
        paths: {
          '/a': {
            post: {
              operationId: '__proto__',
              requestBody: JSON_OF({type: 'object', required: ['a'], properties: {a: {type: 'string', minLength: 2}}}),
              responses: {
                200: {description: 'OK', ...JSON_OF({type: 'array', items: REF('Pet')})},
                default: REF('Problem', 'responses'),
              },
            },
            get: {
              operationId: 'none',
              responses: {200: {description: 'OK', content: {'text/plain': {schema: {type: 'string'}}}}},
            },
            put: {
              operationId: 'nullable',
              responses: {200: {description: 'OK', ...JSON_OF({type: ['string', 'null']})}},
            },
          },
        },
        components: {
          ...PETS.components,
          responses: {Problem: {description: 'a', content: {'application/problem+json': {schema: REF('Pet')}}}},
        },
      },
      {validators: true},
    )
    expect(
      errorsIn(
        text,
        `import {operations, Pet} from './api'\nexport const s: string | null = operations.nullable.responses[200].content['application/json'].parse(''), p: Pet = Pet.parse('')`,
      ),
    ).toEqual([])
    const {operations, Pet, ...others} = loadValidators(text) as any
    expect(Object.keys(others)).toEqual([])
    expect(Pet.is({name: 'Rex'})).toBe(true)
    expect(Object.keys(operations)).toEqual(['nullable', '__proto__'])
    const {requestBody, responses} = Object.getOwnPropertyDescriptor(operations, '__proto__')!.value
    expect(() => requestBody.content['application/json'].parse({a: 'a'})).toThrow(
      'Not a valid request body of __proto__: a must have at least 2 characters',
    )
    expect(responses[200].content['application/json'].errors([{name: 1}])).toEqual([
      {message: 'must be a string', path: [0, 'name']},
    ])
    expect(responses.default.content['application/problem+json'].is({name: 'a'})).toBe(true)
  })
})
