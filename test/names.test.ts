import {describe, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {dirname, join} from 'path'
import {compile, compileFiles, compileFromFile, compileToOneFile, JSONSchema, Options} from '../src'
import {withoutCommonFolder} from '../src/origins'

/** Each declaration of `schema`'s output, by name: its lines, in alphabetical order */
async function typesOf(schema: object, options: Partial<Options> = {}): Promise<Record<string, string[]>> {
  const output = await compile(schema as JSONSchema, 'config', {
    additionalProperties: false,
    bannerComment: '',
    ...options,
  })
  return Object.fromEntries(
    output
      .split(/^(?=export |\/\*\*)/m)
      .filter(_ => _.startsWith('export'))
      .map(_ => [/^export (?:const )?\w+ ([^\s{]+)/.exec(_)![1], _.trim().split('\n').sort()]),
  )
}

async function namesOf(schema: object, options?: Partial<Options>): Promise<string[]> {
  return Object.keys(await typesOf(schema, options)).sort()
}

const object = (property: string, more: object = {}) => ({
  type: 'object',
  properties: {[property]: {type: 'string'}},
  ...more,
})
const address = (property: string) => object(property, {title: 'Address'})

describe('names', () => {
  test('different types with one title are named after their places', async () => {
    const properties = {home: address('street'), server: address('host')}
    const before = await typesOf({properties})
    expect(Object.keys(before).sort()).toEqual(['Config', 'HomeAddress', 'ServerAddress'])
    const after = await typesOf({properties: {proxy: address('port'), ...properties}})
    expect(after.HomeAddress).toEqual(before.HomeAddress)
    expect(after.ServerAddress).toEqual(before.ServerAddress)
  })

  test('the place says as much as it takes', async () => {
    const properties = {
      dev: {title: 'Dev', properties: {server: address('a')}},
      prod: {title: 'Prod', properties: {server: address('b'), address: address('c')}},
    }
    expect(await namesOf({properties})).toEqual([
      'Config',
      'Dev',
      'DevServerAddress',
      'Prod',
      'ProdAddress',
      'ProdServerAddress',
    ])
  })

  test('the same type with the same title is declared once (#510)', async () => {
    const properties = {
      p1: address('x'),
      p2: {...address('x'), description: 'The other end'},
      list: {type: 'array', items: address('x')},
    }
    const types = await typesOf({properties})
    expect(Object.keys(types).sort()).toEqual(['Address', 'Config'])
    expect(types.Config).toContain('   * The other end')
  })

  test('the same type under two names of the same title is one for each place', async () => {
    const properties = {home: address('street'), server: address('host')}
    const before = await typesOf({properties})
    const billed = {$ref: '#/properties/home'}
    const after = await typesOf({properties: {billing: address('street'), billed, ...properties}})
    expect(Object.keys(after).sort()).toEqual(['BillingAddress', 'Config', 'HomeAddress', 'ServerAddress'])
    expect(after.HomeAddress).toEqual(before.HomeAddress)
    expect(after.Config).toContain('  billed?: HomeAddress;')
  })

  test('a $ref into another schema gives no name that a title asks for', async () => {
    const properties = {x: object('b', {title: 'X', properties: {b: object('c')}}), other: object('d', {title: 'B'})}
    const before = await typesOf({properties})
    const after = await typesOf({properties: {a: {$ref: '#/properties/x/properties/b'}, ...properties}})
    expect(before.B).toContain('  d?: string;')
    expect(after.B).toEqual(before.B)
  })

  test('a definition keeps its key as its name, whatever a title says', async () => {
    const definitions = {Home: address('street'), Work: address('floor')}
    const properties = {a: {$ref: '#/definitions/Home'}, b: {$ref: '#/definitions/Work'}}
    const before = await typesOf({definitions, properties})
    expect(Object.keys(before).sort()).toEqual(['Config', 'Home', 'Work'])
    const after = await typesOf({definitions, properties: {...properties, c: object('z', {title: 'Home'})}})
    expect(after.Home).toEqual(before.Home)
    expect(Object.keys(after).sort()).toEqual(['CHome', 'Config', 'Home', 'Work'])
  })

  test('a definition whose key is a number is declared, used or not', async () => {
    const definitions = {200: {enum: ['a', 'b']}, 404: object('b')}
    const properties = {a: {$ref: '#/definitions/200'}, b: {$ref: '#/definitions/404'}}
    expect(await namesOf({definitions, properties})).toEqual(['Config', '_200', '_404'])
    expect(await namesOf({definitions, properties: {}}, {unreachableDefinitions: true})).toEqual([
      'Config',
      '_200',
      '_404',
    ])
  })

  test('an enum is declared, even if its title is a number', async () => {
    const level = {title: '1', enum: ['a', 'b'], tsEnumNames: ['A', 'B']}
    expect(await namesOf({properties: {a: {anyOf: [level, {type: 'number'}]}}})).toEqual(['Config', '_1'])
  })

  test('two definitions that customName calls the same keep that in their names', async () => {
    const customName = ({title}: {title?: string}) => title && `Api${title}`
    const definitions = {X: address('x'), Y: address('y')}
    const properties = {a: {$ref: '#/definitions/X'}, b: {$ref: '#/definitions/Y'}}
    expect(await namesOf({title: 'T', definitions, properties}, {customName})).toEqual([
      'ApiT',
      'XApiAddress',
      'YApiAddress',
    ])
  })

  test('a nullable enum that is a definition keeps its name', async () => {
    const Size = {type: 'string', enum: ['s', 'l'], nullable: true}
    const a = {$ref: '#/components/schemas/Size'}
    const properties = {a, b: object('x', {title: 'Size'})}
    const names = await namesOf({properties, components: {schemas: {Size}}}, {inferStringEnumKeysFromValues: true})
    expect(names).toEqual(['BSize', 'Config', 'Size'])
  })

  test('what is kept under a key of its own is a definition, whatever that is called', async () => {
    const id = {title: 'Id', type: 'object', properties: {inline: {type: 'string'}}}
    const properties = {a: {$ref: '#/types/Id'}, b: id}
    const types = await typesOf({properties, types: {Id: object('own')}})
    expect(types.Id).toContain('  own?: string;')
    expect(Object.keys(types).sort()).toEqual(['BId', 'Config', 'Id'])
  })

  test('the same recursive type is declared once', async () => {
    const tree = {title: 'Tree', properties: {children: {type: 'array', items: {$ref: '#/definitions/tree'}}}}
    const other = {title: 'Tree', properties: {children: {type: 'array', items: {$ref: '#/definitions/other'}}}}
    const leaf = {title: 'Tree', properties: {children: {type: 'array', items: {type: 'string'}}}}
    const properties = {a: {$ref: '#/definitions/tree'}, b: {$ref: '#/definitions/other'}}
    expect(await namesOf({definitions: {tree, other}, properties})).toEqual(['Config', 'Tree'])
    expect(await namesOf({definitions: {tree, other: leaf}, properties})).toEqual(['Config', 'Other', 'Tree'])
  })

  test('a definition keeps its name whatever else asks for it', async () => {
    const definitions = {Address: object('street')}
    const home = {$ref: '#/definitions/Address'}
    const types = await typesOf({definitions, properties: {home}})
    const crowded = await typesOf({
      definitions,
      properties: {
        server: address('host'),
        // a `$ref` with more beside it is a type of its own
        work: {...home, additionalProperties: true},
        home,
      },
    })
    expect(crowded.Address).toEqual(types.Address)
    expect(Object.keys(crowded).sort()).toEqual(['Address', 'Config', 'ServerAddress', 'WorkAddress'])
  })

  test('definitions with one title are named after their keys', async () => {
    const definitions = {home: address('street'), web: address('url')}
    const properties = {a: {$ref: '#/definitions/web'}, b: {$ref: '#/definitions/home'}}
    expect(await namesOf({definitions, properties})).toEqual(['Config', 'Home', 'Web'])
  })

  test('only what no place tells apart is numbered', async () => {
    const definitions = {'foo-bar': object('a'), fooBar: object('b'), FooBar: object('c')}
    const properties = {
      a: {$ref: '#/definitions/foo-bar'},
      b: {$ref: '#/definitions/fooBar'},
      c: {$ref: '#/definitions/FooBar'},
      either: {anyOf: [address('a'), address('b')]},
    }
    const types = await typesOf({definitions, properties})
    expect(Object.keys(types).sort()).toEqual(['Address', 'Address1', 'Config', 'FooBar', 'FooBar1', 'FooBar2'])
    expect(types.FooBar.join()).toContain('c?: string')
  })

  test('the title of a type that is a word or two is a comment (#373)', async () => {
    const properties = {
      surname: {type: 'string', title: 'Family name', description: 'As in the passport'},
      firstName: {type: 'string', title: 'First name'}, // which the property says already
      nick: {title: 'Nickname', anyOf: [{type: 'string'}, {type: 'null'}]},
      tags: {title: 'Labels', type: 'array', items: {type: 'string', title: 'Label'}, minItems: 1},
      color: {title: 'Color', enum: ['red', 'blue']},
      point: {title: 'Point', items: [{type: 'number'}, {type: 'number'}], minItems: 2, additionalItems: false},
      id: {$ref: '#/definitions/id'},
    }
    const types = await typesOf({properties, definitions: {id: {type: 'string', title: 'Identifier'}}})
    expect(Object.keys(types).sort()).toEqual(['Color', 'Config', 'Identifier', 'Point'])
    for (const line of ['   * Family name', '   * As in the passport', '   * Nickname', '  nick?: string | null;']) {
      expect(types.Config).toContain(line)
    }
    expect(types.Config.join()).not.toContain('First name')
    // unless `customName` says so
    const customName: Options['customName'] = ({title}) => title && `My${title}`
    expect(await namesOf({properties: {surname: properties.surname}}, {customName})).toEqual(['Config', 'MyFamilyName'])
  })

  test('punctuation is not in names', async () => {
    expect(await namesOf({title: 'Settings · General‿Tab', type: 'object'})).toEqual(['SettingsGeneralTab'])
  })

  test('keys that start with a digit are places too', async () => {
    const properties = {200: address('a'), 404: address('b'), '2fa': address('c'), '3fa': address('d')}
    expect(await namesOf({properties})).toEqual(['Config', '_200Address', '_2FaAddress', '_3FaAddress', '_404Address'])
    const inType = (key: string) => ({title: 'Error', properties: {[key]: address(key)}})
    expect(await namesOf({properties: {a: inType('200'), b: inType('404')}})).toEqual([
      'AError',
      'BError',
      'Config',
      '_200Address',
      '_404Address',
    ])
  })

  test('one more $ref to a type does not rename it', async () => {
    const properties = {
      home: address('street'),
      server: address('host'),
      z: {type: 'object', properties: {deep: address('d')}},
    }
    const names = ['Config', 'DeepAddress', 'HomeAddress', 'ServerAddress']
    expect(await namesOf({properties})).toEqual(names)
    const refs = {
      backup: {$ref: '#/properties/home'},
      copy: {$ref: '#/properties/server', description: 'Another one'},
      a: {$ref: '#/properties/z/properties/deep'},
      list: {type: 'array', items: {$ref: '#/properties/z/properties/deep'}},
    }
    expect(await namesOf({properties: {...properties, ...refs}})).toEqual(names)
  })

  test('a $ref to a string with its type beside it uses its name', async () => {
    const schema = {
      properties: {a: {$ref: '#/definitions/Id', type: 'string'}},
      definitions: {Id: {title: 'User id', type: 'string'}},
    }
    expect(await namesOf(schema)).toEqual(['Config', 'UserId'])
  })

  test('customName can name a string after its title', async () => {
    const schema = {properties: {u: {title: 'UserId', type: 'string'}}}
    expect(await namesOf(schema)).toEqual(['Config'])
    expect(await namesOf(schema, {customName: _ => _.title})).toEqual(['Config', 'UserId'])
  })

  test('titles in any script are names (#279)', async () => {
    const properties = {a: {...object('x'), title: '住所'}, b: {...object('y'), title: '2024'}}
    expect(await namesOf({title: 'Настройки', properties})).toEqual(['Настройки', '住所'])
  })

  test('a key that ends in the title is told apart from one that does not', async () => {
    const properties = {homeAddress: address('street'), server: address('host')}
    expect(await namesOf({properties})).toEqual(['Config', 'HomeAddress', 'ServerAddress'])
    expect((await typesOf({properties: {...properties, home: address('planet')}})).HomeAddress).toBeUndefined()
  })

  test('definitions can be anywhere', async () => {
    const schemas = {Address: address('street'), UserId: {type: 'string', title: 'User id'}}
    const properties = {
      a: {$ref: '#/components/schemas/Address'},
      id: {$ref: '#/components/schemas/UserId'},
      server: address('host'),
    }
    const types = await typesOf({components: {schemas}, properties})
    expect(Object.keys(types).sort()).toEqual(['Address', 'Config', 'ServerAddress', 'UserId'])
    expect(types.Address).toContain('  street?: string;')
  })

  test('a $ref to a property gives its type no better claim', async () => {
    const properties = {home: address('street'), server: address('host'), work: {$ref: '#/properties/home'}}
    expect(await namesOf({properties})).toEqual(['Config', 'HomeAddress', 'ServerAddress'])
  })

  test('declaring unused definitions changes no other name', async () => {
    const schema = {definitions: {Address: object('street')}, properties: {server: address('host')}}
    const types = await typesOf(schema)
    expect(types.Address).toContain('  host?: string;')
    expect(await typesOf(schema, {unreachableDefinitions: true})).toMatchObject(types)
  })

  test('so does declaring some that refer to a type with a title', async () => {
    const definitions = {Id: {type: 'string', title: 'User id'}}
    const id = {type: 'string', title: 'The id'}
    const schema = {
      properties: {a: {type: 'object', properties: {id}}},
      definitions: {...definitions, Unused: {anyOf: [{$ref: '#/properties/a/properties/id'}, {type: 'number'}]}},
    }
    const before = await typesOf(schema)
    expect(await typesOf(schema, {unreachableDefinitions: true})).toMatchObject(before)
  })

  test('an unused definition that is the same as another type keeps its name too', async () => {
    const schema = {
      definitions: {Address: object('a')},
      properties: {home: {...object('a'), title: 'Address'}, server: address('b')},
    }
    expect(await namesOf(schema, {unreachableDefinitions: false})).toEqual(['Config', 'HomeAddress', 'ServerAddress'])
    const options = {unreachableDefinitions: true}
    expect(await namesOf(schema, options)).toEqual(['Address', 'Config', 'HomeAddress', 'ServerAddress'])
    const {home} = schema.properties
    expect(await namesOf({...schema, properties: {home}}, options)).toEqual(['Address', 'Config'])
  })

  test('the definitions in types that are the same are all declared', async () => {
    const withPart = (more: object) => ({
      title: 'Address',
      type: 'object',
      properties: {part: {anyOf: [{...object('x'), ...more}, {type: 'null'}]}},
    })
    const properties = {a: withPart({}), b: withPart({definitions: {Inner: object('i', {title: 'Inner'})}})}
    expect(await namesOf({properties}, {unreachableDefinitions: true})).toEqual(['Address', 'Config', 'Inner'])
  })

  test('a type is declared once if it is both a property and extended', async () => {
    const thing = () => ({title: 'Thing', anyOf: [{}, object('a')]})
    const schema: object = {type: 'object', properties: {q: thing()}, extends: thing()}
    const output = await compile(schema as JSONSchema, 'config')
    expect(output.match(/export type Thing\b/g)).toHaveLength(1)
    const list = {type: 'array', minItems: 1, items: thing()}
    const withTuple = await compile({type: 'object', properties: {q: thing(), list}} as object as JSONSchema, 'config')
    expect(withTuple.match(/export type Thing\b/g)).toHaveLength(1)
  })

  test('a definition can be anything if nothing refers to it', async () => {
    const definitions = {Empty: null, Number: 5, List: [1], Names: {enum: ['a'], tsEnumNames: {a: 'A'}}}
    expect(await namesOf({properties: {a: object('a')}, definitions})).toEqual(['Config'])
    expect(await namesOf({properties: {a: object('a')}, definitions}, {unreachableDefinitions: false})).toEqual([
      'Config',
    ])
    const meta: Record<string, unknown> = {}
    meta.self = {meta}
    expect(await namesOf({properties: {a: object('a')}, 'x-meta': meta})).toEqual(['Config'])
  })

  test('no type takes the name of a definition by its place', async () => {
    const schema = {
      definitions: {HomeAddress: object('zz')},
      properties: {home: address('a'), server: address('b')},
    }
    const names = await namesOf(schema, {unreachableDefinitions: false})
    expect(names).not.toContain('HomeAddress')
    const types = await typesOf(schema, {unreachableDefinitions: true})
    expect(types.HomeAddress).toContain('  zz?: string;')
    expect(Object.keys(types)).toEqual(expect.arrayContaining(names))
  })

  test('nor with a number', async () => {
    const either = {anyOf: [address('a'), address('b')]}
    const schema = {properties: {either}, definitions: {EitherAddress1: object('c')}}
    expect(await namesOf(schema, {unreachableDefinitions: false})).not.toContain('EitherAddress1')
    expect((await typesOf(schema)).EitherAddress1).toContain('  c?: string;')
  })

  test('nor by the key of its property', async () => {
    const kind = {enum: ['a'], tsEnumNames: ['A']}
    const schema = {properties: {kind}, definitions: {Kind: object('a')}}
    for (const unreachableDefinitions of [false, true]) {
      expect(await namesOf(schema, {unreachableDefinitions})).toContain('ConfigKind')
      // (which is the same one here)
      expect(await namesOf({...schema, definitions: {Kind: kind}}, {unreachableDefinitions})).toEqual([
        'Config',
        'Kind',
      ])
    }
    // The key of a nullable property is no better
    const nullable = {properties: {kind: {...kind, nullable: true}, other: object('b', {title: 'Kind'})}}
    expect(await namesOf(nullable)).toEqual(['Config', 'ConfigKind', 'Kind'])
  })

  test('lists of definitions tell their types apart', async () => {
    const schema = {
      properties: {
        a: {$ref: '#/components/schemas/Error'},
        b: {$ref: '#/components/responses/Error'},
      },
      components: {schemas: {Error: object('a')}, responses: {Error: object('b')}},
    }
    expect(await namesOf(schema)).toEqual(['Config', 'ResponsesError', 'SchemasError'])
  })

  test('nested definitions make no other type of the one they are in', async () => {
    const a = {...address('x'), definitions: {Inner: object('i', {title: 'Inner'})}}
    const schema = {properties: {a, b: address('x')}}
    expect(await namesOf(schema, {unreachableDefinitions: false})).toEqual(['Address', 'Config'])
    expect(await namesOf(schema, {unreachableDefinitions: true})).toEqual(['Address', 'Config', 'Inner'])
  })

  test('an unused definition is declared whatever its key', async () => {
    const schema = {title: 'Main', type: 'array', definitions: {200: object('ok'), 404: object('no')}}
    expect(await namesOf(schema, {unreachableDefinitions: true})).toEqual(['Main', '_200', '_404'])
  })

  test('a definition can be a $ref with more beside it, and be called like a keyword', async () => {
    const schemas = {
      id: {type: 'string'},
      UserId: {$ref: '#/components/schemas/id', title: 'User id', type: 'string'},
      items: {title: 'Item list', type: 'string'},
    }
    const properties = {a: {$ref: '#/components/schemas/UserId'}, b: {$ref: '#/components/schemas/items'}}
    expect(await namesOf({components: {schemas}, properties})).toEqual(['Config', 'ItemList', 'UserId'])
  })

  test('a title stays a name where there is no room for a comment', async () => {
    const number = (title: string) => ({title, type: 'number'})
    const properties = {
      position: {type: 'array', items: [number('Latitude'), number('Longitude')], minItems: 2, additionalItems: false},
      list: {type: 'array', items: number('Size in cm')},
    }
    const {Config, ...types} = await typesOf({properties})
    expect(Object.keys(types).sort()).toEqual(['Latitude', 'Longitude'])
    expect(Config).toContain('  position?: [Latitude, Longitude];')
    expect(Config).toContain('   * Items: Size in cm')
  })

  test('a title stays a name if the comment on an array would not have it', async () => {
    for (const more of [{deprecated: true}, {description: 'Use @other instead'}]) {
      const items = {type: 'string', title: 'Tag', ...more}
      expect(await namesOf({properties: {tags: {type: 'array', items}}})).toEqual(['Config', 'Tag'])
    }
  })

  test('a title stays a name for a list that is long to write out', async () => {
    const tags = (more: object) => ({title: 'Tag list', type: 'array', items: {type: 'string'}, ...more})
    expect(await namesOf({properties: {a: tags({maxItems: 20})}})).toEqual(['Config', 'TagList'])
    expect(await namesOf({properties: {a: tags({minItems: 20})}})).toEqual(['Config', 'TagList'])
    expect(await namesOf({properties: {a: tags({minItems: 1})}})).toEqual(['Config'])
  })

  test('a title that is no name leaves an enum its key', async () => {
    const kind = {enum: ['a'], tsEnumNames: ['A']}
    expect(await namesOf({properties: {status: {...kind, title: '404', nullable: true}}})).toEqual(['Config', 'Status'])
    expect(await namesOf({properties: {'1': kind}})).toEqual(['Config', '_1'])
  })

  test('customName is asked about an enum with more beside it', async () => {
    const kind = {enum: ['a'], tsEnumNames: ['A'], allOf: [{type: 'string'}]}
    const customName = (_: JSONSchema, key?: string) => key && `My${key}`
    expect(await namesOf({properties: {kind}}, {customName})).toEqual(['Config', 'Mykind'])
    const schema = {properties: {a: {$ref: '#/definitions/Kind'}}, definitions: {Kind: kind}}
    expect(await namesOf(schema, {customName})).toEqual(['Config', 'MyKind', 'MyKindEnum'])
  })

  test('only what is deprecated in every place is a deprecated type', async () => {
    const properties = {old: {$ref: '#/definitions/Address'}, fresh: address('street')}
    const schema = {definitions: {Address: {...object('street'), deprecated: true}}, properties}
    const output = await compile(schema as JSONSchema, 'config', {bannerComment: ''})
    expect(output.match(/@deprecated\n.*\n.*/g)).toEqual([expect.stringContaining('old?: Address;')])
  })

  test('what to use instead of deprecated types stays', async () => {
    const of = (deprecated: string, description: string) => object('a', {title: 'Address', description, deprecated})
    const compiled = (a: string, b: string) =>
      compile({type: 'object', properties: {x: of(a, 'one'), y: of(b, 'two')}} as JSONSchema, 'config')
    expect((await compiled('Use B', 'Use B')).match(/@deprecated.*/g)).toEqual(['@deprecated Use B'])
    expect((await compiled('Use B', 'Use C')).match(/@deprecated.*/g)?.sort()).toEqual([
      '@deprecated',
      '@deprecated Use B',
      '@deprecated Use C',
    ])
  })

  test('the description of an unused definition stays if the root is a list', async () => {
    const definitions = {
      Home: object('a', {title: 'Address', description: 'Where they live'}),
      Work: object('a', {title: 'Address', description: 'Where they work'}),
    }
    const schema = {title: 'Root', type: 'array', items: {type: 'string'}, definitions}
    const output = await compile(schema as JSONSchema, 'config', {unreachableDefinitions: true})
    expect(output).toContain('Where they live')
    expect(output).toContain('Where they work')
  })

  test('the comment about a pattern names a definition whose key is a number', async () => {
    const patternProperties = {'^x-[a-z]+$': object('v', {title: 'Extension'})}
    const schema = {
      properties: {ok: {$ref: '#/definitions/200'}},
      definitions: {200: {type: 'object', patternProperties}},
    }
    expect((await typesOf(schema)).Extension).toBeDefined()
    const output = await compile({type: 'object', ...schema} as JSONSchema, 'config')
    expect(output).toContain("This interface was referenced by `_200`'s")
  })

  test('a deprecated type is one of its own where only it can say so', async () => {
    const items = {...address('a'), deprecated: true}
    const schema = {type: 'object', properties: {list: {type: 'array', items}, b: address('a')}}
    expect(await namesOf(schema)).toEqual(['BAddress', 'Config', 'ListAddress'])
    expect(await compile(schema as JSONSchema, 'config')).toMatch(/@deprecated\n \*\/\nexport interface ListAddress/)
  })

  test('a description stays when types are merged', async () => {
    const corner = {...address('x'), description: 'The corner'}
    const {Config, ...types} = await typesOf({properties: {list: {type: 'array', items: corner}, one: address('x')}})
    expect(Config).toContain('  list?: Address[];')
    expect(Object.keys(types)).toEqual(['Address'])
    const schema = {properties: {list: {type: 'array', items: corner}, one: address('x')}}
    const output = await compile(schema as JSONSchema, 'config')
    expect(output).toContain('/**\n * The corner\n */\nexport interface Address {')
  })

  test('built-in types are not shadowed', async () => {
    const map = (property: string) => object(property, {title: 'Map'})
    expect(await namesOf({properties: {home: map('a')}})).toEqual(['Config', 'Map1'])
    expect(await namesOf({properties: {home: map('a'), server: map('b')}})).toEqual(['Config', 'HomeMap', 'ServerMap'])
    const exp = (property: string) => object(property, {title: 'Exp'})
    expect(await namesOf({properties: {reg: exp('a'), x: exp('b')}})).toEqual(['Config', 'RegExp1', 'XExp'])
  })

  test('what has no name gets no placeholder', async () => {
    const extending = {...object('x'), extends: object('b', {title: 'Base'}), allOf: [object('q', {title: 'Q'})]}
    expect(await namesOf({anyOf: [extending, {type: 'string'}]})).toEqual(['Base', 'Config', 'Q'])
  })

  test('the title of a longer tsType is a name', async () => {
    const properties = {
      save: {title: 'Save handler', tsType: '(id: string) => void'},
      at: {title: 'Moment', tsType: 'Date'},
    }
    expect(await namesOf({properties})).toEqual(['Config', 'SaveHandler'])
  })

  describe('of a schema with a URL as its $id', () => {
    const url = 'https://example.com/v1/order.json'
    const first = async (schema: object, name: string, options: Partial<Options> = {}) =>
      /^export \w+ (\w+)/m.exec(await compile(schema as JSONSchema, name, {bannerComment: '', ...options}))![1]

    test('the root is named after its title, else what `compile` is given, else its $id', async () => {
      expect(await first({title: 'Purchase', $id: url, ...object('a')}, 'Person')).toBe('Purchase')
      expect(await first({$id: url, ...object('a')}, 'Person')).toBe('Person')
      expect(await first({id: url, ...object('a')}, 'schemas/person.json')).toBe('Person')
      for (const name of ['', '2024.json', 'NoName']) {
        expect(await first({$id: url, ...object('a')}, name)).toBe('Order')
      }
      expect(await first({$id: 'Order', ...object('a')}, 'Person')).toBe('Order')
    })

    test('any other one is named after the last part', async () => {
      const names = {
        [url]: 'Order',
        // (as a file is, so that it has one name when it is part of another)
        'https://example.com/order.schema.json': 'OrderSchema',
        'https://example.com/order': 'Order',
        'https://example.com/v1/order/#': 'Order',
        'https://example.com/order%20item.json?v=1': 'OrderItem',
        'https://example.com/kestra-0.18.json': 'Kestra018',
        'https://example.com/schemas.json#order': 'Order',
        'https://example.com/schemas.json#/definitions/order': 'Order',
        'order.json': 'Order',
        '../order.yaml': 'Order',
        // These say too little
        'https://example.com/order/schema#': 'HttpsExampleComOrderSchema',
        'https://example.com/date.json': 'HttpsExampleComDateJson',
        'https://example.com/order/v1.json': 'HttpsExampleComOrderV1Json',
        'https://example.com/order/2019-04-02': 'HttpsExampleComOrder20190402',
        'https://example.com': 'HttpsExampleCom',
        // These are no URLs
        Order: 'Order',
        'Microsoft.Order': 'MicrosoftOrder',
        '#/properties/order': 'PropertiesOrder',
        'urn:example:order': 'UrnExampleOrder',
      }
      for (const [$id, name] of Object.entries(names)) {
        expect([$id, await namesOf({properties: {a: {$id, ...object('a')}}})]).toEqual([$id, ['Config', name].sort()])
      }
    })

    test('`compile` can be given the $id for a name', async () => {
      const names = {
        'https://example.com/order.json': 'Order',
        'https://example.com/order.json?v=1': 'Order',
        'https://example.com/order/v1.json': 'HttpsExampleComOrderV1Json',
        'https://example.com/order/schema#': 'HttpsExampleComOrderSchema',
      }
      for (const [$id, name] of Object.entries(names)) {
        expect([$id, await first({$id, ...object('a')}, $id)]).toEqual([$id, name])
      }
      expect(await first({$id: 'v1.json', ...object('a')}, 'v1')).toBe('V1')
    })

    test('one that wants the same name as another type has all of its URL in it', async () => {
      const event = (version: string) => ({$id: `https://example.com/${version}/event`, ...object(version)})
      const names = (...versions: string[]) => namesOf({properties: {a: {anyOf: versions.map(event)}}})
      expect(await names('v1', 'v2')).toEqual(['Config', 'HttpsExampleComV1Event', 'HttpsExampleComV2Event'])
      expect(await names('v0', 'v1', 'v2')).toEqual([
        'Config',
        'HttpsExampleComV0Event',
        'HttpsExampleComV1Event',
        'HttpsExampleComV2Event',
      ])
      // A definition has its key
      const {V1, V2} = {V1: event('v1'), V2: event('v2')}
      const used = {properties: {a: {$ref: '#/$defs/V1'}, b: {$ref: '#/$defs/V2'}}, $defs: {V1, V2}}
      expect(await namesOf(used)).toEqual(['Config', 'V1', 'V2'])
      const types = await typesOf({properties: {a: event('v2'), b: {$ref: '#/$defs/Event'}}, $defs: {Event: V1}})
      expect(Object.keys(types).sort()).toEqual(['Config', 'Event', 'HttpsExampleComV2Event'])
      expect(types.Event).toContain('  v1?: string;')
      // No other type gets the name that neither has
      const size = {enum: ['a'], tsEnumNames: ['A']}
      const {a, b, c} = {a: event('v1'), b: event('v2'), c: {type: 'object', properties: {event: size}}}
      expect(await namesOf({properties: {a, b, c}})).toEqual(
        ['CEvent', 'Config', 'HttpsExampleComV1Event', 'HttpsExampleComV2Event'].sort(),
      )
      // What adds to a definition is named after its place, as ever
      const more = {b: {$ref: '#/$defs/V1'}, work: {$ref: '#/$defs/V1', additionalProperties: true}}
      expect(await namesOf({properties: more, $defs: {V1}})).toEqual(['Config', 'Event', 'WorkEvent'])
      // One schema that is there twice is one type
      const twice = {properties: {a: event('v1'), b: event('v1'), c: {...event('v1'), $id: V2.$id}, d: event('v3')}}
      expect(await namesOf(twice)).toEqual([
        'Config',
        'HttpsExampleComV1Event',
        'HttpsExampleComV2Event',
        'HttpsExampleComV3Event',
      ])
    })

    test('what refers to the root has its name, also with more beside the $ref', async () => {
      const properties = {a: {$ref: '#'}, b: {$ref: '#', description: 'B'}, c: {$ref: url, description: 'C'}}
      expect(await namesOf({$id: url, properties})).toEqual(['Config'])
    })

    test('`customName` gets the $id as it is, and that names a type like the $id of any other', async () => {
      const ids: unknown[] = []
      const customName: Options['customName'] = schema => {
        ids.push(schema.$id)
        return schema.$id
      }
      expect(await first({$id: url, ...object('a')}, 'Person', {customName})).toBe('Order')
      expect(new Set(ids)).toEqual(new Set([url, undefined]))
      expect(await first({$id: url, ...object('a')}, 'Person', {customName: _ => (_.$id ? 'Mine' : undefined)})).toBe(
        'Mine',
      )
    })

    test('the key of a nullable `enum` is no URL', async () => {
      const size = {enum: ['a', 'b'], tsEnumNames: ['A', 'B']}
      for (const nullable of [true, false]) {
        const names = await namesOf({properties: {'config.json': {...size, nullable}}})
        expect(names).toEqual(['Config', 'ConfigJson'])
      }
    })

    test('one beside a $ref counts, and that of the target only without', async () => {
      const definitions = {x: {$id: url, ...object('a')}}
      const own = {$id: 'https://example.com/employee.json', $ref: '#/definitions/x', additionalProperties: false}
      expect(await namesOf({properties: {a: own, x: {$ref: '#/definitions/x'}}, definitions})).toEqual([
        'Config',
        'Employee',
        'Order',
      ])
    })

    test('a definition that is all there is to the root keeps its name', async () => {
      const $defs = {
        Order: {$id: url, ...object('a'), properties: {item: {$ref: '#/$defs/Item'}}},
        Item: {type: 'object', properties: {order: {$ref: '#/$defs/Order'}}},
      }
      expect(await namesOf({$ref: '#/$defs/Order', $defs})).toEqual(['Item', 'Order'])
    })

    test('a nullable `enum` is what has the name, not that or null', async () => {
      const size = {$id: 'https://example.com/size.json', enum: ['a', 'b'], tsEnumNames: ['A', 'B'], nullable: true}
      const types = await typesOf({properties: {dimension: size, list: {type: 'array', items: size}}})
      expect(Object.keys(types).sort()).toEqual(['Config', 'Size'])
      expect(types.Config).toContain('  dimension?: Size | null;')
      expect(types.Config).toContain('  list?: (Size | null)[];')
    })

    test('what is at a URL is not named after a version', async () => {
      const read = ({url}: {url: string}) => ({$id: url, ...object(url.split('/')[3])})
      const properties = {
        a: {$ref: 'https://example.com/order/v1.json'},
        b: {$ref: 'https://example.com/user/schema'},
        c: {$ref: 'https://example.com/item.json'},
      }
      expect(
        await namesOf({properties}, {$refOptions: {resolve: {mine: {order: 1, canRead: /^https:/, read}}}}),
      ).toEqual(['Config', 'HttpsExampleComOrderV1Json', 'HttpsExampleComUserSchema', 'Item'])
      const $refOptions: Options['$refOptions'] = {resolve: {mine: {order: 1, canRead: /^https:/, read}}}
      expect(await namesOf({properties}, {$refOptions, declareExternallyReferenced: false})).toEqual(['Config'])
    })

    test('a long one takes no time', async () => {
      const start = Date.now()
      await namesOf({properties: {a: {$id: `${url}${'?'.repeat(200_000)}\n`, ...object('a')}}})
      expect(Date.now() - start).toBeLessThan(2_000)
    })

    test('a file has the same name wherever it is referred to', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'names-'))
      const files = {
        'person.json': {
          $id: 'https://example.com/v1/person-record.json',
          ...object('name'),
          properties: {friend: {$ref: '#', description: 'A friend'}, order: {$ref: '#/definitions/x'}},
          definitions: {x: {$id: url, ...object('a')}},
        },
        'user.json': {
          $id: 'https://example.com/v1/schema',
          properties: {
            a: {$ref: 'person.json'},
            b: {$ref: 'person.json', description: 'Beside it'},
            c: {$ref: 'https://example.com/v1/person-record.json'},
          },
        },
      }
      try {
        Object.entries(files).forEach(([name, schema]) => writeFileSync(join(dir, name), JSON.stringify(schema)))
        const paths = Object.keys(files).map(_ => join(dir, _))
        const declared = (text: string) => [...text.matchAll(/^export interface (\w+)/gm)].map(_ => _[1]).sort()
        expect(declared(await compileFromFile(paths[0]))).toEqual(['Order', 'Person'])
        expect(declared(await compileFromFile(paths[1]))).toEqual(['Order', 'Person', 'User'])
        expect(declared(await compileToOneFile(paths))).toEqual(['Order', 'Person', 'User'])
        const modules = await compileFiles(paths.map(_ => ({filename: _, outputPath: _.replace('.json', '.d.ts')})))
        expect(modules.map(declared)).toEqual([['Order', 'Person'], ['User']])
        expect(modules[1]).toContain('import type {Person} from "./person.js"')

        // A file called v1.json says as little as such a URL
        writeFileSync(join(dir, 'v1.json'), JSON.stringify({$id: 'https://example.com/order/v1.json', ...object('a')}))
        expect(declared(await compileFromFile(join(dir, 'v1.json')))).toEqual(['HttpsExampleComOrderV1Json'])

        // A file called schema.json says less than its $id
        writeFileSync(join(dir, 'schema.json'), JSON.stringify({$id: url, ...object('a')}))
        writeFileSync(join(dir, 'uses.json'), JSON.stringify({properties: {a: {$ref: 'schema.json'}}}))
        expect(declared(await compileFromFile(join(dir, 'schema.json')))).toEqual(['Order'])
        writeFileSync(join(dir, 'v1.schema.json'), JSON.stringify({$id: url, ...object('a')}))
        expect(declared(await compileFromFile(join(dir, 'v1.schema.json')))).toEqual(['Order'])
        writeFileSync(join(dir, 'user.schema.json'), JSON.stringify({$id: url, ...object('a')}))
        expect(declared(await compileFromFile(join(dir, 'user.schema.json')))).toEqual(['UserSchema'])
        expect(declared(await compileFromFile(join(dir, 'uses.json')))).toEqual(['Order', 'Uses'])
        expect(await first({$id: url, ...object('a')}, 'Schema')).toBe('Schema')

        // Through a definition that is only a $ref, and with an $id that is copied from another file
        const others = {
          'alias.json': {definitions: {P: {$ref: 'person.json'}}, properties: {a: {$ref: '#/definitions/P'}}},
          'copied.json': {
            $id: files['person.json'].$id,
            properties: {p: {$ref: 'person.json'}, self: {$ref: '#', description: 'Itself'}},
          },
        }
        Object.entries(others).forEach(([name, schema]) => writeFileSync(join(dir, name), JSON.stringify(schema)))
        expect(declared(await compileFromFile(join(dir, 'alias.json')))).toEqual(['Alias', 'Order', 'Person'])
        const alone = await compileFromFile(join(dir, 'alias.json'), {declareExternallyReferenced: false})
        expect(declared(alone)).toEqual(['Alias'])
        expect(declared(await compileFromFile(join(dir, 'copied.json')))).toEqual(['Copied', 'Order', 'Person'])
      } finally {
        rmSync(dir, {recursive: true})
      }
    })
  })

  describe('of several files', () => {
    async function inFolder<T>(files: Record<string, object>, run: (folder: string) => Promise<T>): Promise<T> {
      const folder = mkdtempSync(join(tmpdir(), 'names-'))
      try {
        for (const [name, schema] of Object.entries(files)) {
          mkdirSync(dirname(join(folder, name)), {recursive: true})
          writeFileSync(join(folder, name), JSON.stringify(schema))
        }
        return await run(folder)
      } finally {
        rmSync(folder, {recursive: true})
      }
    }
    const compileAll = (folder: string, files: string[]) =>
      compileFiles(
        files.map(_ => ({filename: join(folder, _), outputPath: join(folder, _.replace(/\.\w+$/, '.d.ts'))})),
      )
    const inFile = (property: string) => ({
      type: 'object',
      definitions: {Address: address(property)},
      properties: {address: {$ref: '#/definitions/Address'}},
    })

    test('definitions are named after their file, or key', async () => {
      const files = {
        'billing.json': inFile('iban'),
        'shipping.json': inFile('street'),
        'other.json': {definitions: {home: address('a'), web: address('b')}},
      }
      await inFolder(files, async cwd => {
        const whole = {properties: {b: {$ref: 'billing.json'}, s: {$ref: 'shipping.json'}}}
        expect(await namesOf(whole, {cwd})).toEqual([
          'Billing',
          'BillingAddress',
          'Config',
          'Shipping',
          'ShippingAddress',
        ])
        const parts = {
          properties: {h: {$ref: 'other.json#/definitions/home'}, w: {$ref: 'other.json#/definitions/web'}},
        }
        expect(await namesOf(parts, {cwd})).toEqual(['Config', 'Home', 'Web'])
      })
    })

    test('a file can be a map of schemas', async () => {
      const files = {'common.json': {Zip: {type: 'string', title: 'Zip code'}, Address: address('street')}}
      await inFolder(files, async cwd => {
        const properties = {
          zip: {$ref: 'common.json#/Zip'},
          home: {$ref: 'common.json#/Address'},
          server: address('host'),
        }
        expect(await namesOf({properties}, {cwd})).toEqual(['Address', 'Config', 'ServerAddress', 'ZipCode'])
      })
    })

    test('a definition keeps its name if it is a $ref to a file', async () => {
      const files = {'a.json': {title: 'Address', ...object('a')}}
      await inFolder(files, async cwd => {
        const schema = {
          definitions: {Address: {$ref: 'a.json'}, home: address('b')},
          properties: {a: {$ref: '#/definitions/Address'}, b: {$ref: '#/definitions/home'}},
        }
        const types = await typesOf(schema, {cwd})
        expect(Object.keys(types).sort()).toEqual(['Address', 'Config', 'Home'])
        expect(types.Address.join()).toContain('a?: string')
      })
    })

    test('what a definition without a name refers to is named after its key', async () => {
      const holder = (property: string) => ({anyOf: [{type: 'null'}, address(property)]})
      const files = {'a.json': {definitions: {404: holder('a')}}, 'b.json': {definitions: {404: holder('b')}}}
      await inFolder(files, async cwd => {
        const schema = {properties: {a: {$ref: 'a.json#/definitions/404'}, b: {$ref: 'b.json#/definitions/404'}}}
        expect(await namesOf(schema, {cwd})).toEqual(['A404Address', 'B404Address', 'Config'])
      })
    })

    test('a type is only external under the name it has in its file', async () => {
      const withZip = {title: 'Address', type: 'object', properties: {zip: {$ref: '#/definitions/Zip'}}}
      const files = {
        'other.json': {definitions: {addr: address('street'), Address: object('host')}},
        'two.json': {properties: {home: address('a'), server: address('b')}},
        'named.json': {
          properties: {home: object('a', {'x-name': 'Addr'}), server: object('b', {'x-name': 'Addr'})},
        },
        'three.json': {properties: {home: address('a'), z: {$ref: 'other.json#/definitions/Address'}}},
        // Its definition is not in use there, so that `server` has the name
        'unused.json': {definitions: {Address: object('street')}, properties: {server: address('host')}},
        // `Foo` is the first one, whose title can't be a name
        'foo.json': {
          definitions: {Foo: object('a', {title: '404'}), 'x-y': object('b', {title: 'Foo'})},
          properties: {a: {$ref: '#/definitions/Foo'}, b: {$ref: '#/definitions/x-y'}},
        },
        // These two read the same, but not what they refer to
        'four.json': {
          properties: {home: withZip, five: {$ref: 'five.json'}},
          definitions: {Zip: {type: 'object', properties: {code: {type: 'string'}}}},
        },
        'five.json': {properties: {home: withZip}, definitions: {Zip: {type: 'object'}}},
        'post.json': {
          definitions: {kind: {title: 'Sort', ...object('a')}},
          properties: {
            k: {$ref: '#/definitions/kind'},
            kind: {enum: ['a'], tsEnumNames: ['A']},
            tags: {title: 'Tags', type: 'array', items: {type: 'string'}},
          },
        },
        'dog.json': {title: 'Dog', 'x-name': 'Hound', ...object('a'), allOf: [object('b')]},
      }
      await inFolder(files, async cwd => {
        const options = {
          cwd,
          declareExternallyReferenced: false,
          customName: (_: JSONSchema) => (_ as Record<string, string>)['x-name'],
        }
        const namesOfRef = ($ref: string) => namesOf({properties: {a: {anyOf: [{$ref}, {type: 'null'}]}}}, options)
        expect(await namesOfRef('other.json#/definitions/addr')).toEqual(['Address', 'Config'])
        expect(await namesOfRef('other.json#/definitions/Address')).toEqual(['Config'])
        expect(await namesOfRef('two.json#/properties/home')).toEqual(['Address', 'Config'])
        expect(await namesOfRef('dog.json')).toEqual(['Config'])
        expect(await namesOfRef('unused.json#/definitions/Address')).toEqual(['Address', 'Config'])
        expect(await namesOfRef('foo.json#/definitions/x-y')).toEqual(['Config', 'Foo'])
        // A title that is a comment there, and the key of a definition
        expect(await namesOfRef('post.json#/properties/tags')).toEqual(['Config', 'Tags'])
        const kind = {$ref: 'post.json#/properties/kind'}
        expect(await namesOf({properties: {kind}}, options)).toEqual(['Config', 'Kind'])
        // `home` is `HomeAddr` or `HomeAddress` in these
        expect(await namesOfRef('named.json#/properties/home')).toEqual(['Addr', 'Config'])
        expect(await namesOfRef('three.json#/properties/home')).toEqual(['Address', 'Config'])
        expect(await namesOfRef('four.json#/properties/home')).toEqual(['Address', 'Config'])
      })
    })

    test('the extension of a file is not in its name', async () => {
      const files = {
        'person.jsonschema': {type: 'object', properties: {a: {$ref: 'address.jsonschema'}}},
        'address.jsonschema': object('street'),
        'user.v1.json': {definitions: {Item: object('a')}, properties: {i: {$ref: 'user.v1.json#/definitions/Item'}}},
      }
      await inFolder(files, async cwd => {
        const output = await compileFromFile(join(cwd, 'person.jsonschema'))
        expect(output).toContain('export interface Person {')
        expect(output).toContain('export interface Address {')
        const user = await compile(files['user.v1.json'] as JSONSchema, 'user.v1', {
          cwd,
          declareExternallyReferenced: false,
        })
        expect(user).toContain('export interface UserV1 {')
        expect(user).toContain('export interface Item {')
      })
    })

    test('definitions that are a $ref with more beside it, too', async () => {
      const file = (property: string) => ({
        type: 'object',
        definitions: {Address: {$ref: '#/definitions/Base', additionalProperties: true}, Base: object(property)},
        properties: {address: {$ref: '#/definitions/Address'}},
      })
      await inFolder({'billing.json': file('iban'), 'shipping.json': file('street')}, async cwd => {
        const names = await namesOf({properties: {b: {$ref: 'billing.json'}, s: {$ref: 'shipping.json'}}}, {cwd})
        expect(names).toEqual(expect.arrayContaining(['BillingAddress', 'ShippingAddress']))
        expect(names).not.toContain('Address')
      })
    })

    test('names do not have the folder in them that the files are in', async () => {
      const definitions = (a: string, b: string) => ({definitions: {Address: address(a), home: address(b)}})
      const files = {'v1/common.json': definitions('a', 'b'), 'v2/common.json': definitions('c', 'd')}
      await inFolder(files, async cwd => {
        const refs = ['v1', 'v2'].flatMap(_ => ['Address', 'home'].map(key => `${_}/common.json#/definitions/${key}`))
        const properties = Object.fromEntries(refs.map(($ref, i) => [`p${i}`, {$ref}]))
        const names = await namesOf({properties}, {cwd})
        expect(names).toEqual(['CommonV1Address', 'CommonV1Home', 'CommonV2Address', 'CommonV2Home', 'Config'])
      })
    })

    test('a website is told apart by its name', () => {
      expect(withoutCommonFolder(['https://a.example/v1/x.json', 'https://a.example/v1/y.json'])).toEqual([
        'x.json',
        'y.json',
      ])
      expect(
        withoutCommonFolder(['https://a.example/v1/x.json', 'http://b.example/x.json', '/home/me/x.json']),
      ).toEqual(['a.example/x.json', 'b.example/x.json', 'x.json'])
    })

    test('a file is called the same wherever it is referred to', async () => {
      const files = {
        'main.json': {properties: {a: {$ref: 'person.shape'}, b: {$ref: 'foo.ts.json'}}},
        'person.shape': object('a'),
        'foo.ts.json': object('b'),
      }
      await inFolder(files, async folder => {
        const [main] = await compileAll(folder, Object.keys(files))
        expect(main).toContain('import type {FooTs} from')
        expect(main).toContain('import type {Person} from')
        expect(await compileFromFile(join(folder, 'foo.ts.json'))).toContain('export interface FooTs {')
        const external = await compileFromFile(join(folder, 'main.json'), {declareExternallyReferenced: false})
        expect(external.match(/export interface \w+/g)).toEqual(['export interface Main'])
      })
    })

    test('a file declares its own definition, also if it only uses the same one of another', async () => {
      const files = {
        'main.json': {
          definitions: {Thing: object('x')},
          properties: {a: {$ref: 'other.json#/definitions/Thing'}},
        },
        'other.json': {definitions: {Thing: object('x')}},
      }
      await inFolder(files, async folder => {
        expect((await compileAll(folder, Object.keys(files)))[0]).toContain('export interface Thing {')
        const options = {declareExternallyReferenced: false, unreachableDefinitions: true}
        expect(await compileFromFile(join(folder, 'main.json'), options)).toContain('export interface Thing {')
      })
    })

    test('a definition can be imported if it is the same as another type of its file', async () => {
      const files = {
        'b.json': {definitions: {Address: object('a')}, properties: {home: {title: 'Address', ...object('a')}}},
        'main.json': {properties: {a: {$ref: 'b.json#/definitions/Address'}}},
      }
      await inFolder(files, async folder => {
        const [main] = await compileAll(folder, ['main.json', 'b.json'])
        expect(main).toContain('import type {Address} from "./b.js"')
      })
    })

    test('equal enums of two files are two types', async () => {
      const Level = {title: 'Level', enum: ['a'], tsEnumNames: ['A']}
      const files = {
        'a.json': {definitions: {Level}},
        'b.json': {definitions: {Level}},
        'main.json': {properties: {a: {$ref: 'a.json#/definitions/Level'}, b: {$ref: 'b.json#/definitions/Level'}}},
      }
      await inFolder(files, async folder => {
        const [main] = await compileAll(folder, ['main.json', 'a.json', 'b.json'])
        expect(main).toContain('import type {Level as ALevel} from "./a.js"')
        expect(main).toContain('import type {Level as BLevel} from "./b.js"')
      })
    })

    test('a file whose title is no name is imported', async () => {
      const files = {'report.json': object('x', {title: '2024'}), 'main.json': {properties: {r: {$ref: 'report.json'}}}}
      await inFolder(files, async folder => {
        const [main] = await compileAll(folder, ['main.json', 'report.json'])
        expect(main).toContain('import type {Report} from "./report.js"')
      })
    })

    test('customName can count on having no $ref left', async () => {
      const files = {'b.json': {definitions: {B: {type: 'object', properties: {b: {$ref: '#/definitions/B'}}}}}}
      await inFolder(files, async cwd => {
        const customName = ({properties = {}}: JSONSchema) =>
          Object.values(properties).some(_ => _.type!.includes('null')) ? 'Nullish' : undefined
        const schema = {properties: {b: {$ref: 'b.json#/definitions/B'}}}
        expect(await namesOf(schema, {cwd, customName, declareExternallyReferenced: false})).toEqual(['B', 'Config'])
      })
    })

    test('declareExternallyReferenced does not change what a file defines', async () => {
      const files = {
        'api.json': {
          components: {
            schemas: {items: {title: 'Item list', type: 'string'}, Error: object('a')},
            responses: {Error: object('b')},
          },
        },
      }
      await inFolder(files, async cwd => {
        const refs = ['schemas/items', 'schemas/Error', 'responses/Error'].map(_ => ({
          $ref: `api.json#/components/${_}`,
        }))
        const schema = {type: 'object', properties: {...refs}}
        const outputs = [true, false].map(declareExternallyReferenced =>
          compile(schema as object as JSONSchema, 'config', {cwd, declareExternallyReferenced}),
        )
        for (const output of await Promise.all(outputs)) {
          expect(output).toContain('"0"?: ItemList')
          expect(output).toContain('"2"?: ResponsesError')
        }
      })
    })

    test('a type of this file can take a name in the one that refers back to it', async () => {
      const files = {
        'customer.json': {
          properties: {address: address('street'), warehouse: {$ref: 'order.json#/definitions/Shipping'}},
        },
        'order.json': {
          properties: {billTo: {$ref: 'customer.json#/properties/address'}},
          definitions: {Shipping: address('dock')},
        },
      }
      await inFolder(files, async cwd => {
        const output = await compileFromFile(join(cwd, 'order.json'), {declareExternallyReferenced: false})
        expect(output).toContain('export interface Address')
      })
    })

    // (Windows has no such paths)
    test.skipIf(process.platform === 'win32')('the path of a file can have a colon in it', async () => {
      const files = {'g:h/main.json': {properties: {a: {$ref: 'b.json'}}}, 'g:h/b.json': object('b')}
      await inFolder(files, async folder => {
        const before = process.cwd()
        process.chdir(folder)
        try {
          expect(await compileFromFile('g:h/main.json')).toContain('export interface B')
        } finally {
          process.chdir(before)
        }
      })
    })

    test('one type can be imported under two names', async () => {
      const kind = {type: 'object', properties: {kind: {enum: ['a', 'b'], tsEnumNames: ['A', 'B']}}}
      const files = {
        'main.json': {
          properties: {
            x: {$ref: 'other.json#/properties/a/properties/kind'},
            y: {$ref: 'other.json#/properties/b/properties/kind'},
          },
        },
        'other.json': {properties: {a: kind, b: kind}},
      }
      const [main] = await inFolder(files, folder => compileAll(folder, Object.keys(files)))
      expect(main).toContain('import type {Kind as X, Kind as Y} from "./other.js";')
    })

    test('only what a file uses is imported', async () => {
      const branch = {type: 'object', properties: {inner: {$ref: '#/definitions/Inner'}}}
      const files = {
        'main.json': {type: 'object', properties: {other: {$ref: 'other.json'}}},
        'other.json': {
          type: 'object',
          definitions: {Inner: object('a')},
          properties: {u: {oneOf: [branch, structuredClone(branch)]}},
        },
      }
      const [main] = await inFolder(files, folder => compileAll(folder, Object.keys(files)))
      expect(main).toContain('import type {Other} from "./other.js";')
    })
  })

  test('the root type keeps its name', async () => {
    expect(await namesOf({title: 'Address', properties: {a: address('x')}})).toEqual(['AAddress', 'Address'])
  })

  // Random schemas with few titles, so that many types ask for the same names
  describe('an edit leaves unrelated names alone', () => {
    const TITLES = ['Address', 'Item', 'Server']
    const KEYS = ['home', 'homeAddress', 'item', 'server', 'work']

    function random(seed: number): <T>(options: readonly T[]) => T {
      return options => {
        seed = (seed * 48271) % 2147483647
        return options[seed % options.length]
      }
    }

    type Pick = ReturnType<typeof random>
    type Schema = Record<string, any>

    function randomSchema(pick: Pick, depth: number): Schema {
      const kind =
        depth === 0
          ? 'string'
          : pick(['object', 'object', 'object', 'array', 'anyOf', 'ref', 'variation', 'component', 'x'])
      switch (kind) {
        case 'object': {
          const properties = Object.fromEntries([1, 2, 3].map(() => [pick(KEYS), randomSchema(pick, depth - 1)]))
          return {type: 'object', ...pick([{}, {title: pick(TITLES)}, {title: pick(TITLES)}]), properties}
        }
        case 'array':
          return {type: 'array', items: randomSchema(pick, depth - 1)}
        case 'anyOf':
          return {anyOf: [randomSchema(pick, depth - 1), randomSchema(pick, depth - 1)]}
        case 'ref':
          return {$ref: `#/definitions/${pick(KEYS)}`}
        case 'component':
          return {$ref: `#/components/schemas/${pick(KEYS)}`}
        case 'x':
          return {$ref: '#/properties/x'}
        case 'variation':
          return {$ref: `#/definitions/${pick(KEYS)}`, required: [pick(KEYS)]}
        default:
          return {type: pick(['string', 'number', 'boolean'])}
      }
    }

    function randomRoot(seed: number): Schema {
      const pick = random(seed)
      const definitions = () =>
        Object.fromEntries(
          KEYS.map(_ => [
            _,
            {
              type: 'object',
              ...pick([{}, {title: pick(TITLES)}]),
              properties: {a: randomSchema(pick, 2)},
            },
          ]),
        )
      return {
        type: 'object',
        definitions: definitions(),
        components: {schemas: definitions()},
        properties: {x: {type: 'object', properties: {b: randomSchema(pick, 2)}}, y: randomSchema(pick, 3)},
      }
    }

    function eachObject(value: unknown, visit: (schema: Schema) => void): void {
      if (typeof value === 'object' && value !== null) {
        Object.values(value).forEach(_ => eachObject(_, visit))
        if ('properties' in value && typeof (value as Schema).type === 'string') {
          visit(value)
        }
      }
    }

    const SEEDS = Array.from({length: 150}, (_, i) => i + 1)

    test('putting properties and definitions in another order', async () => {
      for (const seed of SEEDS) {
        const schema = randomRoot(seed)
        const reversed = structuredClone(schema)
        const reverse = (map: object) => Object.fromEntries(Object.entries(map).reverse())
        eachObject(reversed, _ => (_.properties = reverse(_.properties)))
        reversed.definitions = reverse(reversed.definitions)
        expect(await typesOf(reversed)).toEqual(await typesOf(schema))
      }
    })

    test('adding a property first', async () => {
      for (const seed of SEEDS) {
        const schema = randomRoot(seed)
        const before = await typesOf(schema)
        const edited = {...schema, properties: {extra: object('a', {title: 'Extra'}), ...schema.properties}}
        const after = await typesOf(edited)
        expect(after.Extra).toBeDefined()
        delete after.Extra
        after.Config = after.Config.filter(_ => !_.includes('extra?: Extra'))
        expect(after).toEqual(before)
      }
    })

    test('adding a $ref to a type', async () => {
      for (const seed of SEEDS) {
        const schema = randomRoot(seed)
        const edited = {...schema, properties: {a: {$ref: '#/properties/x/properties/b'}, ...schema.properties}}
        // (it gives a type without a name one)
        const added = (await namesOf(edited)).filter(_ => _ !== 'B')
        expect((await namesOf(schema)).filter(_ => !added.includes(_))).toEqual([])
      }
    })

    test('adding a type with a title that others have', async () => {
      for (const seed of SEEDS) {
        const schema = randomRoot(seed)
        const before = await typesOf(schema)
        const extra = {[random(seed)(['extra', 'home', 'homeAddress'])]: object('unlike', {title: 'Address'})}
        const edited = {...schema, properties: {...extra, ...schema.properties}}
        const after = await typesOf(edited)
        const inUse = await typesOf(schema, {unreachableDefinitions: false})
        // A name may go, so that code which imports it stops compiling. It never comes to mean another type.
        // (that of a definition which nothing refers to may, as types in use come first)
        for (const [name, lines] of Object.entries(before)) {
          if (name !== 'Config' && inUse[name] && after[name]) {
            expect(after[name].filter(_ => _.includes('unlike'))).toEqual([])
            const shape = (_: string) => _.replace(/\b[A-Z]\w*/g, 'Name')
            expect(after[name].map(shape).sort()).toEqual(lines.map(shape).sort())
          }
        }
      }
    })
  })

  test('one more property swaps no names of what an object extends and its other properties', async () => {
    const schema = {
      type: 'object',
      extends: [object('a', {title: 'Foo'})],
      additionalProperties: object('b', {title: 'Foo'}),
    }
    const before = await typesOf(schema)
    const after = await typesOf({...schema, properties: {z: {type: 'string'}}})
    expect(before.Foo.join()).toContain('a?: string')
    expect([after.Foo, after.Foo1]).toEqual([before.Foo, before.Foo1])
  })

  test('types with different deprecation messages are different, whatever those end in', async () => {
    const keys = Array.from({length: 11}, (_, i) => i)
    const definitions = Object.fromEntries(keys.map(_ => [`v${_}`, object(`field${_}`, {title: 'Foo'})]))
    Object.assign(definitions.v0, {deprecated: 'since 1.11'})
    Object.assign(definitions.v10, {deprecated: 'since 1.1'})
    const properties = Object.fromEntries(
      keys.map(_ => [`p${_}`, {type: 'array', items: {$ref: `#/definitions/v${_}`}}]),
    )
    const types = await typesOf({properties, definitions})
    expect(types.V10.join()).toContain('field10?: string')
    expect(types.Config).toContain('  p10?: V10[];')
  })

  test('a deprecation message is told apart from the members of a type', async () => {
    const foo = (p: object) => ({title: 'Foo', type: 'object', properties: {p}})
    const [text, number] = [{type: 'string'}, {type: 'number'}]
    const x = foo({deprecated: 'since 2', anyOf: [text, number]})
    const y = foo({deprecated: 'since 2,1', anyOf: [number]})
    expect(await namesOf({properties: {x, y}})).toEqual(['Config', 'XFoo', 'YFoo'])
  })
})

describe('names of items that would be written many times', () => {
  const list = (items: object, more: object = {maxItems: 5}) => ({type: 'array', items, ...more})
  const string = {type: 'string'}
  const item = (property: string, more: object = {}) => ({
    type: 'object',
    properties: {[property]: string, aPropertyWithALongName: string, anotherOneOfThose: string, ...more},
  })

  test('after the type and property that they are in, from the outside in', async () => {
    const types = await typesOf({properties: {friends: list(item('name', {links: list(item('url'))}))}})
    expect(Object.keys(types).sort()).toEqual(['Config', 'ConfigFriendsItem', 'ConfigFriendsItemLinksItem'])
    expect(types.ConfigFriendsItemLinksItem).toContain('  url?: string;')
  })

  test('the same whatever else is in the schema', async () => {
    const definitions = {Unused: {type: 'object', properties: {friends: list(item('a'))}}}
    const properties = {friends: list(item('name')), team: {title: 'Team', properties: {friends: list(item('b'))}}}
    expect(await namesOf({properties, definitions}, {unreachableDefinitions: true})).toEqual([
      'Config',
      'ConfigFriendsItem',
      'Team',
      'TeamFriendsItem',
      'Unused',
      'UnusedFriendsItem',
    ])
  })

  test('a name that another type has is left to that', async () => {
    const properties = {friends: list(item('name')), other: {title: 'ConfigFriendsItem', ...item('a')}}
    expect((await typesOf({properties})).ConfigFriendsItem).toContain('  a?: string;')
    expect(await namesOf({properties})).toEqual(['Config', 'ConfigFriendsItem', 'ConfigFriendsItem1'])
  })

  test.each(['ConfigFriendsItem', 'सेटिंगFriendsItem'])(
    'a name that a `tsType` or the banner mentions: %s',
    async name => {
      const schema = {title: name.replace('FriendsItem', ''), properties: {friends: list(item('name'))}}
      const names = [schema.title, `${name}1`]
      const other = {tsType: `Partial<${name}>`}
      expect(await namesOf({...schema, properties: {...schema.properties, other}})).toEqual(names)
      const bannerComment = `import type {${name}} from './mine'`
      expect(await namesOf(schema, {bannerComment})).toEqual(names)
    },
  )

  test('a name that a definition has is left to that, used or not', async () => {
    const definitions = {ConfigFriendsItem: item('a')}
    expect(await namesOf({properties: {friends: list(item('name'))}, definitions})).toEqual([
      'Config',
      'ConfigFriendsItem',
      'ConfigFriendsItem1',
    ])
  })

  test('the same in any order, and whether or not the items around it have a name', async () => {
    const definitions = {A: list({enum: ['north', 'east', 'south', 'west']}), B: list({$ref: '#/definitions/A/items'})}
    const [a, b] = [{$ref: '#/definitions/A'}, {$ref: '#/definitions/B'}]
    expect(await namesOf({properties: {a, b}, definitions})).toEqual(['A', 'AItem', 'B', 'Config'])
    expect(await namesOf({properties: {b, a}, definitions})).toEqual(['A', 'AItem', 'B', 'Config'])
    const friends = list(item('name', {links: list(item('url'))}), {maxItems: 1})
    expect(await namesOf({properties: {friends}})).toEqual(['Config', 'ConfigFriendsItemLinksItem'])
  })

  test('one more `$ref` to the items makes no difference, nor does the order of the lists that want one name', async () => {
    const directions = {enum: ['north', 'east', 'south', 'west']}
    const seasons = {enum: ['spring', 'summer', 'autumn', 'winter']}
    const best = {$ref: '#/properties/friends/items'}
    expect(await namesOf({properties: {best, friends: list(directions)}})).toEqual(['Config', 'ConfigFriendsItem'])
    const [a, b] = [{'foo-bar': list(directions)}, {fooBar: list(seasons)}]
    const types = await typesOf({properties: {...a, ...b}})
    expect(types.ConfigFooBarItem1).toEqual(['export type ConfigFooBarItem1 = "north" | "east" | "south" | "west";'])
    expect((await typesOf({properties: {...b, ...a}})).ConfigFooBarItem1).toEqual(types.ConfigFooBarItem1)
  })

  test('a property that the items refer to keeps its comment', async () => {
    const best = {description: 'The best', deprecated: true, enum: ['north', 'east', 'south', 'west']}
    const output = await compile(
      {properties: {best, friends: list({$ref: '#/properties/best'})}} as JSONSchema,
      'Config',
    )
    expect(output).toMatch(/\* The best\n[ *]*@deprecated\n[ *]*\/\n  best\?: ConfigBestItem;/)
  })

  // (JavaScript callers, and `--no-bannerComment`)
  test('without a banner', async () => {
    const schema = {properties: {friends: list(item('name'))}}
    expect(await namesOf(schema, {bannerComment: false as unknown as string})).toEqual(['Config', 'ConfigFriendsItem'])
  })

  test.each([
    ['an object', {type: 'object', properties: {friends: list(item('name'))}}, ['Config', 'ConfigFriendsItem']],
    ['an array', list(item('name')), ['Config', 'ConfigItem']],
    [
      'an object that refers to another',
      {
        type: 'object',
        properties: {friends: list(item('name')), pet: {$ref: '#/definitions/Pet'}},
        definitions: {Pet: {type: 'object', properties: {toys: list(item('name'))}}},
      },
      ['Config', 'Pet', 'ConfigFriendsItem', 'PetToysItem'],
    ],
  ])(
    'declared after the types that use them, so that the type of the schema stays first: %s',
    async (_, schema, names) => {
      expect(Object.keys(await typesOf(schema))).toEqual(names)
    },
  )

  test('none of several items that want one name gets it', async () => {
    const properties = {
      'foo-bar': list(item('a')),
      fooBar: list(item('b')),
      either: {anyOf: [list(item('c')), list(item('d'))]},
    }
    expect(await namesOf({properties})).toEqual([
      'Config',
      'ConfigEitherItem1',
      'ConfigEitherItem2',
      'ConfigFooBarItem1',
      'ConfigFooBarItem2',
    ])
  })

  test('the items of an array in the array', async () => {
    const types = await typesOf({properties: {rows: list(list(item('a'), {}))}})
    expect(types.ConfigRowsItemItem).toContain('  a?: string;')
  })

  test.each([
    ['two copies', list(item('a'), {minItems: 1})],
    ['one copy', list(item('a'), {maxItems: 1})],
    ['a keyword', list(string, {maxItems: 20})],
    ['a type with null', list({type: ['string', 'null']}, {maxItems: 20})],
    ['what is shorter than the name', list({enum: ['a', 'b']}, {maxItems: 20})],
    ['anything', list({anyOf: [item('a'), {}]}, {maxItems: 20})],
    ['a type with a name', list({title: 'Friend', ...item('a')}, {maxItems: 20})],
    ['a type that extends another one', list({...item('a'), extends: {title: 'Friend', ...item('b')}})],
    ['positions that share a type', {type: 'array', items: Array(5).fill(item('a')), additionalItems: false}],
    ['a list with a type for each position', {type: 'array', items: [item('a'), item('b'), item('c')]}],
  ])('none for %s', async (_, friends) => {
    const names = await namesOf({properties: {friends}})
    expect(names.filter(_ => _.includes('Item'))).toEqual([])
  })

  test('none for a list that is not printed', async () => {
    const patternProperties = {'^[a-z]{3}$': list(item('a'))}
    expect(await namesOf({properties: {b: {}}, patternProperties, additionalProperties: true})).toEqual(['Config'])
    // `[k: string]: unknown`, as that is also for `b`
    expect(await namesOf({properties: {b: {}}, additionalProperties: list(item('a'))})).toEqual(['Config'])
    const b = {type: 'array', items: [string], maxItems: 1, additionalItems: list(item('a'))}
    expect(await namesOf({properties: {b}})).toEqual(['Config'])
  })

  test('none in an object whose index signature repeats its properties', async () => {
    const properties = {a: list(item('a')), b: list(item('a'))}
    expect(await namesOf({properties, additionalProperties: {type: 'string'}})).toEqual(['Config'])
    const extended = {
      extends: {title: 'Base', properties: {}},
      properties,
      additionalProperties: {tsType: 'ConfigAItem'},
    }
    expect(await namesOf(extended)).toEqual(['Base', 'Config'])
  })

  test('a long `enum`', async () => {
    const friends = list({enum: ['north', 'east', 'south', 'west']})
    expect(await namesOf({properties: {friends}})).toEqual(['Config', 'ConfigFriendsItem'])
  })

  // It has to be the last step, or the optimizer takes these for different types
  test('lists that are the same are still one member of a union', async () => {
    const either = {anyOf: [list(item('a')), list(item('a'))]}
    expect(await namesOf({properties: {either}})).toEqual(['Config', 'ConfigEitherItem'])
  })
})
