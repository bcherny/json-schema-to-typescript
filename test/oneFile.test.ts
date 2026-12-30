import {expect, test, describe} from 'bun:test'
import {spawnSync} from 'child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {dirname, join, resolve} from 'path'
import {compileFromFile, compileToOneFile, Options} from '../src'
import {getTestCases, hasOnly} from './e2eCases'
import {withoutSuccess} from './successLine'

const suite = hasOnly() ? describe.skip : describe

const CLI = resolve('dist/src/cli.js')

async function withFiles<T>(files: Record<string, unknown>, run: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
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

/** The types for all of `files`, in one text */
const compile = (files: Record<string, unknown>, options: Partial<Options> = {}) =>
  withFiles(files, dir =>
    compileToOneFile(
      Object.keys(files).map(_ => join(dir, _)),
      {additionalProperties: false, bannerComment: '', ...options},
    ),
  )

const object = (properties: object, rest: object = {}) => ({type: 'object', properties, ...rest})

suite('one output for several files', () => {
  test('a list of values that allows any other string is referred to by its name', async () => {
    const shell = {type: 'string', anyOf: [{enum: ['a', 'b']}, {minLength: 5}]}
    const text = await compile({
      'common.json': {definitions: {Shell: shell}},
      'one.json': object({
        shell: {$ref: 'common.json#/definitions/Shell'},
        either: {anyOf: [{$ref: 'common.json#/definitions/Shell'}, {type: 'number'}]},
      }),
    })
    expect(text).toContain('export type Shell = "a" | "b" | (string & {});')
    expect(text).toContain('shell?: Shell;')
    expect(text).toContain('either?: Shell | number;')
  })

  test('a definition whose members exclude each other has one type, wherever it is used', async () => {
    const keys = [...'abcdefgh']
    const members = keys.map(_ => ({$ref: `common.json#/definitions/${_}`}))
    const parts = Object.fromEntries(
      keys.map(_ => [_, object({[`of_${_}`]: {}}, {required: [`of_${_}`], additionalProperties: false})]),
    )
    const either = {oneOf: [{required: ['a']}, {required: ['b']}]}
    const text = await compile(
      {
        'common.json': object(
          {
            either: {$ref: '#/definitions/Either'},
            holder: {$ref: '#/definitions/Holder'},
            orNull: {type: ['object', 'null'], allOf: [{$ref: '#/definitions/Either'}]},
            ...Object.fromEntries(keys.map(_ => [_, {oneOf: members}])),
            ...Object.fromEntries(keys.map(_ => [`${_}2`, {oneOf: members}])),
          },
          {definitions: {...parts, Any: {oneOf: members}, Holder: object({x: {oneOf: members}}), Either: either}},
        ),
        'one.json': object({
          any: {$ref: 'common.json#/definitions/Any'},
          either: {$ref: 'common.json#/definitions/Either'},
          holder: {$ref: 'common.json#/definitions/Holder'},
        }),
      },
      {unreachableDefinitions: true},
    )
    expect(text).toMatch(/interface One {\n  any\?: Any;\n  either\?: Either;\n  holder\?: Holder;\n}/)
  })

  test('the items that a type would repeat get a name once all other types have theirs', async () => {
    const lines = {
      type: 'array',
      maxItems: 5,
      items: object({text: {type: 'string'}, language: {type: 'string'}, script: {}}),
    }
    const Address = object({lines})
    const Lines = {anyOf: [{type: 'null'}, lines]}
    const definitions = {Address, AddressLinesItem: object({other: {}})}
    const types = await compile({
      'a.json': object(
        {home: {$ref: '#/definitions/Address'}, all: {$ref: '#/definitions/Lines'}},
        {definitions: {Address, Lines}},
      ),
      'b.json': object(
        {home: {$ref: '#/definitions/Address'}, x: {$ref: '#/definitions/AddressLinesItem'}},
        {definitions},
      ),
      'c.json': object({all: {$ref: 'a.json#/definitions/Lines'}}),
      // (an alias of an `enum`, which is printed after all else)
      'lines-item.json': {$ref: 'd.json#/definitions/Kind'},
      'd.json': {definitions: {Kind: {enum: [1, 2], tsEnumNames: ['One', 'Two']}}},
    })
    expect(types.match(/^export (const )?\w+ \w+/gm)!.sort()).toEqual([
      'export const enum Kind',
      'export import LinesItem',
      'export interface A',
      'export interface Address',
      'export interface AddressLinesItem',
      'export interface B',
      'export interface C',
      'export type AddressLinesItem1',
      'export type D',
      'export type Lines',
      'export type LinesItem1',
    ])
    expect(types).toContain('all?: Lines;')
  })

  test('declares a type once that several files use, also by its `$id`', async () => {
    const types = await compile({
      'address.json': object({city: {type: 'string'}}, {$id: 'https://example.com/address', title: 'Address'}),
      'company.json': object({office: {$ref: 'https://example.com/address'}}),
      'person.json': object({home: {$ref: 'address.json'}, boss: {$ref: '#'}}),
    })
    expect(types).toBe(`export interface Address {
  city?: string;
}
export interface Company {
  office?: Address;
}
export interface Person {
  home?: Address;
  boss?: Person;
}
`)
  })

  test('tells different types with the same name apart, whatever the order of the files', async () => {
    const files = {
      'a/person.json': object({kind: {$ref: '#/definitions/Kind'}}, {definitions: {Kind: {enum: ['x']}}}),
      'a/pet.json': object({kind: {$ref: '#/definitions/Kind'}}, {definitions: {Kind: {enum: ['y']}}}),
      'b/person.json': object({name: {type: 'string'}}),
    }
    const types = await compile(files)
    expect([...types.matchAll(/^export \w+ (\w+)/gm)].map(_ => _[1]).sort()).toEqual([
      'APerson',
      'APersonKind',
      'BPerson',
      'Pet',
      'PetKind',
    ])
    const reversed = await compile(Object.fromEntries(Object.entries(files).reverse()))
    const lines = (text: string) => text.split('\n').sort().join('\n')
    expect(lines(reversed)).toBe(lines(types))
  })

  test('shares definitions that are the same, enums too', async () => {
    const Color = {enum: [1, 2], tsEnumNames: ['Red', 'Green']}
    const file = object({color: {$ref: '#/$defs/Color'}}, {$defs: {Color}})
    expect(await compile({'a.json': file, 'b.json': file})).toBe(`export interface A {
  color?: Color;
}
export interface B {
  color?: Color;
}

export const enum Color {
  Red = 1,
  Green = 2
}
`)
  })

  test('has a type for every file, whatever is in it', async () => {
    const types = await compile({
      'any.json': 'true',
      'none.json': 'false',
      'list.yaml': 'title: List of names\ntype: array\nitems: {type: string}',
      'a #1%.json': {const: 1},
      'same.json': {type: 'string'},
      'same.yaml': 'type: number',
    })
    expect(types).toBe(`export type Any = unknown;
export type None = never;
export type ListOfNames = string[];
export type A1 = 1;
export type SameJson = string;
export type SameYaml = number;
`)
    const inFolder = {'x/a.json': {const: 1}, 'x/a.yaml': 'const: 2', 'x/b/a.json': {const: 3}}
    expect(await compile(inFolder)).toBe('export type AJson = 1;\nexport type AYaml = 2;\nexport type BA = 3;\n')
    // (the made-up names can be there too)
    const files = {'a.json': {const: 1}, 'a.yaml': 'const: 2', 'a.yaml.json': {const: 3}}
    expect((await compile(files)).match(/= [123];/g)).toHaveLength(3)
  })

  test('has a type with the name of a file that only refers to another', async () => {
    const files = {
      'a.json': {$ref: 'b.json'},
      'b.json': object({x: {type: 'object', title: 'Ex'}}),
      'c.json': {$ref: 'd.json#/definitions/Dee'},
      'd.json': {type: 'string', definitions: {Dee: {enum: [1, 2]}}},
      'e.json': object({x: {$ref: 'd.json#/definitions/Dee'}}),
      'titled.json': {$ref: 'b.json#/properties/x'},
    }
    const types = await compile(files)
    expect(types).toContain('export type A = B;')
    expect(types).toContain('export type C = Dee;')
    expect(types).toContain('x?: Dee;')
    expect(types.match(/Dee = 1 \| 2;/g)).toHaveLength(1)
    // (as when it is compiled alone, a title is the name)
    expect(types).not.toContain('Titled')
  })

  test('a file elsewhere does not rename those with the same name', async () => {
    const files = {'x/v1/a.json': {const: 1}, 'x/v2/a.json': {const: 2}}
    const types = 'export type V1A = 1;\nexport type V2A = 2;\n'
    expect(await compile(files)).toBe(types)
    expect(await compile({...files, 'other.json': {const: 3}})).toBe(`${types}export type Other = 3;\n`)
  })

  test('takes the files themselves as `compileFromFile` does, whatever the options for `$ref`s', async () => {
    const files = {'a.txt': '{"const": 1}', 'b.json': {const: 2}}
    const types = 'export type A = 1;\nexport type B = 2;\n'
    expect(await compile(files)).toBe(types)
    expect(await compile(files, {$refOptions: {resolve: {external: false}}})).toBe(types)
    const withRef = {...files, 'c.json': {$ref: 'b.json'}}
    expect(compile(withRef, {$refOptions: {resolve: {external: false}}})).rejects.toThrow('external is off')
  })

  test('compiles thousands of files in no time', async () => {
    const files = Object.fromEntries(
      [...Array(11_000)].map((_, i) => [i % 2 ? `f${i}.json` : `v${i}/index.json`, `{"const": ${i}}`]),
    )
    const start = Date.now()
    expect((await compile(files)).match(/^export/gm)).toHaveLength(11_000)
    expect(compile({...files, 'wrong.json': {type: 'strng'}})).rejects.toThrow('"strng" is not a type')
    expect(Date.now() - start).toBeLessThan(30_000)
  }, 60_000)

  test('gives each file the types that it has alone, whatever is next to it', async () => {
    const levels = {type: 'string', nullable: true, enum: ['low', 'high'], tsEnumNames: ['Low', 'High']}
    const files = {
      'status.json': {type: 'string', nullable: true, enum: ['active'], tsEnumNames: ['Active']},
      'level.json': object({level: {$ref: '#/definitions/Level'}}, {definitions: {Level: levels}}),
      // (the key of the definition is the name of another file)
      'zed.json': object({k: {$ref: '#/definitions/status'}}, {definitions: {status: {enum: ['x', 'y']}}}),
      'colors.json': object({colors: {type: 'array', items: {type: 'string', enum: ['r'], tsEnumNames: ['R']}}}),
      'base.json': {type: 'object'},
      'cat.json': {type: 'object', extends: {$ref: 'base.json'}, properties: {name: {type: 'string'}}},
    }
    const types = await compile(files)
    for (const [name, alone] of await withFiles(files, dir =>
      Promise.all(
        Object.keys(files).map(
          async _ =>
            [_, await compileFromFile(join(dir, _), {additionalProperties: false, bannerComment: ''})] as const,
        ),
      ),
    )) {
      // (a base is open where it is one)
      const expected =
        name === 'zed.json'
          ? alone.replace(/\bStatus\b/g, 'ZedStatus')
          : name === 'cat.json'
            ? alone.replace(/\bBase\b/g, 'CatBase')
            : alone
      expected
        .split(/^(?=export)/m)
        .filter(_ => _.trim())
        .forEach(_ => expect(types).toContain(_.trim()))
    }
  })

  test('gives every e2e schema the types that it has alone, next to another one', async () => {
    const cases = [...getTestCases()].filter(([, {error, input, options}]) => {
      const text = JSON.stringify(input)
      return !error && !options?.cwd && !options?.$refOptions && !/"\$ref":"(?!#)/.test(text)
    })
    expect(cases.length).toBeGreaterThan(200)
    const lines = (text: string) => text.split('\n').filter(Boolean).sort().join('\n')
    await withFiles({'another-one.json': {const: 1}}, async dir => {
      for (const [name, {input, options}] of cases) {
        const file = join(dir, `${name.replace(/\.ts$/, '')}.json`)
        writeFileSync(file, JSON.stringify(input))
        const alone = await compileFromFile(file, options)
        const other = await compileFromFile(join(dir, 'another-one.json'), {...options, bannerComment: ''})
        const together = await compileToOneFile([file, join(dir, 'another-one.json')], options)
        expect(`${name}\n${lines(together)}`).toBe(`${name}\n${lines(alone + other)}`)
      }
    })
  })

  test('declares a file once whose name can not be that of a type, or that is there twice', async () => {
    const files = {
      '404.json': {enum: ['a']},
      '500.json': object({me: {$ref: '#'}}),
      'user.json': object({a: {type: 'string'}}),
      'user.yaml': 'type: object\nproperties: {b: {type: string}}',
      'x.json': object({a: {$ref: '404.json'}, b: {$ref: '500.json'}, u: {$ref: 'user.json'}}),
    }
    const types = await compile(files)
    expect([...types.matchAll(/^export \w+ (\w+)/gm)].map(_ => _[1])).toEqual([
      '_404',
      '_500',
      'UserJson',
      'UserYaml',
      'X',
    ])
    expect(types).toContain('  a?: _404;\n  b?: _500;\n  u?: UserJson;\n')
  })

  test('declares unused definitions only if asked to', async () => {
    const files = {
      'a.json': object({}, {definitions: {Unused: {enum: ['a']}}}),
      'b.json': {type: 'string', definitions: {UnusedToo: {enum: ['b']}}},
    }
    expect(await compile(files)).not.toContain('Unused')
    const types = await compile(files, {unreachableDefinitions: true})
    expect(types).toContain('export type Unused = "a"')
    expect(types).toContain('export type UnusedToo = "b"')
  })

  test('`declareExternallyReferenced: false` leaves out only what is in none of the files', async () => {
    const types = await withFiles(
      {
        'a.json': object({b: {$ref: 'b.json'}, other: {$ref: 'other.json'}}),
        'b.json': object({}, {title: 'Bee'}),
        'other.json': object({}, {title: 'Other'}),
      },
      dir => compileToOneFile([join(dir, 'a.json'), join(dir, 'b.json')], {declareExternallyReferenced: false}),
    )
    expect(types).toContain('interface Bee')
    expect(types).toContain('other?: Other')
    expect(types).not.toContain('interface Other')
  })

  test('follows a file that is a `$ref` to one that is a `$ref`', async () => {
    const files = {
      'a.json': {$ref: 'kind.json'},
      'kind.json': {$ref: '#/definitions/Kind', definitions: {Kind: {$ref: 'zed.json#/definitions/Id'}}},
      'zed.json': object({}, {definitions: {Id: {type: 'number'}}}),
    }
    for (const unreachableDefinitions of [true, false]) {
      const types = await compile(files, {unreachableDefinitions})
      const names = [...types.matchAll(/^export \w+ (\w+)/gm)].map(_ => _[1])
      expect(names.sort()).toEqual(['A', 'Id', 'Kind', 'Zed'])
    }
  })

  test('renames what an interface prints of its base, and what a `tsType` mentions', async () => {
    const definitions = (city: number) => ({definitions: {Address: object({city: {const: city}})}})
    const types = await compile({
      'base.json': object({addr: {$ref: '#/definitions/Address'}}, definitions(1)),
      'ext.json': {type: 'object', extends: {$ref: 'base.json'}, additionalProperties: {type: 'string'}},
      'other.json': object(
        {
          list: {tsType: "ReadonlyArray<Address> | {Address: 'Address'} | x.Address"},
          addr: {$ref: '#/definitions/Address'},
        },
        definitions(2),
      ),
    })
    expect(types).toContain('[k: string]: string | BaseAddress | undefined;')
    expect(types).toContain("list?: ReadonlyArray<OtherAddress> | {Address: 'Address'} | x.Address;")
    expect(types).not.toMatch(/interface Address/)
  })

  test('has a type for each folder with the same file', async () => {
    const order = (type: string) => object({id: {type}})
    const same = {
      'v1/order.json': order('string'),
      'v2/order.json': {$ref: '../v1/order.json'},
      'v4/order.json': order('string'),
    }
    expect(await compile(same)).toBe('export interface Order {\n  id?: string;\n}\n')
    expect(await compile({...same, 'v3/order.json': order('number')})).toBe(`export type V2Order = V1Order;
export type V4Order = V1Order;

export interface V1Order {
  id?: string;
}
export interface V3Order {
  id?: number;
}
`)
  })

  test('a `$dynamicRef` leads where it does in each file alone', async () => {
    const list = (id: string, type: string) => ({
      $id: id,
      $ref: 'list.json',
      $defs: {item: {$dynamicAnchor: 'item', type}},
    })
    const files = {
      'list.json': {type: 'array', items: {$dynamicRef: '#item'}, $defs: {item: {$dynamicAnchor: 'item'}}},
      'numbers.json': {...list('numbers.json', 'number'), title: 'Numbers'},
      'strings.json': {...list('strings.json', 'string'), title: 'Strings'},
    }
    const types = await compile(files)
    expect(types).toBe(`export type ListItem = unknown;
export type List = ListItem[];
export type NumbersItem = number;
export type Numbers = NumbersItem[];
export type StringsItem = string;
export type Strings = StringsItem[];
`)
  })

  const kinds = {
    'a.json': object({k: {$ref: '#/definitions/Kind'}}, {definitions: {Kind: {enum: ['a']}}}),
    'b.json': object({k: {$ref: '#/definitions/Kind'}}, {definitions: {Kind: {enum: ['b']}}}),
  }
  test.each([
    ['[Kind, ...Kind[]]', '[AKind, ...AKind[]]'],
    ['`x-${Kind}`', '`x-${AKind}`'],
    ['`Kind`', '`Kind`'],
    ['{readonly Kind: Kind}', '{readonly Kind: AKind}'],
    ['{Kind(): Kind}', '{Kind(): AKind}'],
    ['{a: 1\n Kind?: Kind\n Kind: Kind}', '{a: 1\n Kind?: AKind\n Kind: AKind}'],
    ['Kind extends 1 ? Kind : Kind', 'AKind extends 1 ? AKind : AKind'],
    ['Kind extends 1\n  ? 2 | Kind\n  : Kind', 'AKind extends 1\n  ? 2 | AKind\n  : AKind'],
    ['(Kind: Kind) => Kind', '(Kind: AKind) => AKind'],
    ["Set<Kind> | Kind['length'] | x.Kind", "Set<AKind> | AKind['length'] | x.Kind"],
  ])('renames types in the `tsType` %p', async (tsType, renamed) => {
    const a = {...kinds['a.json'], properties: {k: {$ref: '#/definitions/Kind'}, custom: {tsType}}}
    const types = await compile({...kinds, 'a.json': a})
    const withoutSpace = (text: string) => text.replace(/\s+/g, '')
    expect(withoutSpace(types)).toContain(withoutSpace(`custom?: ${renamed};`))
  })

  test('a `tsType` may mention a type that only one in another file refers to', async () => {
    const types = await compile({
      'a.json': object({f: {$ref: 'b.json#/definitions/Foo'}, t: {tsType: 'Bar[]'}}),
      'b.json': object(
        {},
        {definitions: {Foo: object({bar: {$ref: '#/definitions/Bar'}}), Bar: object({b: {const: 1}})}},
      ),
      'c.json': object({bar: {$ref: '#/definitions/Bar'}}, {definitions: {Bar: object({c: {const: 1}})}}),
    })
    expect(types).toContain('t?: BBar[];')
    expect(types).toContain('interface BBar {')
  })

  test('a definition that only another file uses may mention itself in a `tsType`', async () => {
    const node = (id: number) => object({id: {const: id}, children: {tsType: 'Node[]'}})
    const types = await compile({
      'a.json': object({}, {definitions: {Node: node(1)}}),
      'b.json': object(
        {a: {$ref: 'a.json#/definitions/Node'}, b: {$ref: '#/definitions/Node'}},
        {definitions: {Node: node(2)}},
      ),
    })
    expect(types).toContain('children?: ANode[];')
    expect(types).toContain('children?: BNode[];')
  })

  test('a type of the same name does not stand for a built-in one', async () => {
    const types = await compile({
      'a.json': object({m: {tsType: 'Date | Person'}}),
      'b.json': object({d: {$ref: '#/definitions/Date'}}, {definitions: {Date: object({day: {const: 1}})}}),
      'person.json': object({}),
    })
    expect(types).toContain('m?: Date | Person;')
    expect(types).toContain('interface BDate {')
    expect(types).toContain('interface Person {')
  })

  test('renames what an object without a name inherits', async () => {
    const definitions = (city: number) => ({definitions: {Address: object({city: {const: city}})}})
    const address = {$ref: '#/definitions/Address'}
    const types = await compile({
      'base.json': object({addr: address}, definitions(1)),
      'other.json': object({addr: address}, definitions(2)),
      'order.json': object({
        to: {type: 'object', extends: {$ref: 'base.json'}, additionalProperties: {type: 'string'}},
      }),
    })
    expect(types).toContain('[k: string]: string | BaseAddress | undefined;')
    expect(types).not.toMatch(/\bAddress\b/)
  })

  test('declares a type once that a base and what extends it have a copy of', async () => {
    const files = {
      'common/ext.json': object({z: {type: 'number'}}),
      'base.json': object({e: {$ref: 'common/ext.json'}}),
      'cat.json': {
        ...object({e2: {$ref: 'common/ext.json'}, own: {$ref: '#/definitions/Ext'}}),
        extends: {$ref: 'base.json'},
        definitions: {Ext: object({own: {const: 1}})},
      },
    }
    const types = await withFiles(files, dir => compileToOneFile([join(dir, 'base.json'), join(dir, 'cat.json')]))
    const names = [...types.matchAll(/^export \w+ (\w+)/gm)].map(_ => _[1])
    expect(new Set(names).size).toBe(names.length)
  })

  test('a base that is closed on its own is open where it is extended', async () => {
    const files = {
      'base.json': object({}),
      'cat.json': object({name: {type: 'string'}}, {extends: {$ref: 'base.json'}}),
    }
    expect(await compile(files, {additionalProperties: false})).toBe(`export interface Base {
  [k: string]: never;
}
export interface Cat extends CatBase {
  name?: string;
}
export interface CatBase {
  [k: string]: unknown;
}
`)
  })

  test('keeps the unused definitions of a file that is a `$ref`', async () => {
    const files = {
      'a.json': {$ref: 'shared.json', definitions: {Unused: {enum: ['u']}}},
      'shared.json': object({x: {type: 'string'}}, {title: 'Shared'}),
    }
    expect(await compile(files, {unreachableDefinitions: true})).toContain('export type Unused = "u"')
    expect(await compile(files)).not.toContain('Unused')
  })

  test('names types after folders that start with a digit', async () => {
    const order = (version: number) => object({v: {const: version}})
    const files = {'1.0/order.json': order(1), '2.0/order.json': order(2)}
    const names = (types: string) => [...types.matchAll(/interface (\w+) \{\n  v\?: (\d)/g)].map(_ => [_[2], _[1]])
    const before = names(await compile(files))
    const after = names(await compile({...files, '0.9/order.json': order(0)}))
    expect(before).toHaveLength(2)
    expect(after).toEqual(expect.arrayContaining(before))
  })

  test('has one enum for the copies of a definition', async () => {
    const Color = {enum: [1, 2], tsEnumNames: ['Red', 'Green'], title: 'Color'}
    const files = {
      'a.json': object(
        {c: {$ref: '#/definitions/Color'}, d: {$ref: 'ext/b.json#/definitions/Color'}},
        {definitions: {Color}},
      ),
      'c.json': object({}),
      'ext/b.json': {definitions: {Color}},
    }
    const types = await withFiles(files, dir => compileToOneFile([join(dir, 'a.json'), join(dir, 'c.json')]))
    expect(types.match(/enum /g)).toHaveLength(1)
  })

  test('a second name for an enum is one for its values too', async () => {
    const files = {'a.json': {$ref: 'b.json'}, 'b.json': {enum: [1, 2], tsEnumNames: ['Red', 'Green']}}
    expect(await compile(files)).toBe('export const enum B {\n  Red = 1,\n  Green = 2\n}\n\nexport import A = B;\n')
  })

  test('merges a type that is one of the `patternProperties` in several files', async () => {
    const files = {
      'a.json': {type: 'object', patternProperties: {'^[a-z]{3}$': {$ref: 'ext/item.json'}}},
      'b.json': {type: 'object', patternProperties: {'^[a-z]{3}$': {$ref: 'ext/item.json'}}},
      'ext/item.json': object({x: {type: 'string'}}),
    }
    const types = await withFiles(files, dir => compileToOneFile([join(dir, 'a.json'), join(dir, 'b.json')]))
    expect(types.match(/interface \w*Item /g)).toEqual(['interface Item '])
  })

  test('compiles a very long enum', async () => {
    const long = {enum: Array.from({length: 130_000}, (_, i) => `v${i}`)}
    expect(await compile({'a.json': long, 'b.json': object({a: {$ref: 'a.json'}})})).toContain('"v129999"')
  })

  test('says so if two files outside have different types with one name', async () => {
    const foo = (type: string) => object({x: {type}})
    const files = {
      'a.json': object({k: {$ref: 'e1/foo.json'}}),
      'b.json': object({k: {$ref: 'e2/foo.json'}}),
      'e1/foo.json': foo('string'),
      'e2/foo.json': foo('number'),
    }
    const compiled = withFiles(files, dir =>
      compileToOneFile([join(dir, 'a.json'), join(dir, 'b.json')], {declareExternallyReferenced: false}),
    )
    expect(compiled).rejects.toThrow('have different types with the name "Foo"')
    const same = withFiles({...files, 'e2/foo.json': foo('string')}, dir =>
      compileToOneFile([join(dir, 'a.json'), join(dir, 'b.json')], {declareExternallyReferenced: false}),
    )
    expect(await same).toContain('k?: Foo;')
  })

  test('`declareExternallyReferenced: false` keeps what is the type of a whole file', async () => {
    const types = await withFiles(
      {'a.json': object({}), 'b.json': {$ref: 'ext.json'}, 'ext.json': object({}, {title: 'Ext'})},
      dir => compileToOneFile([join(dir, 'a.json'), join(dir, 'b.json')], {declareExternallyReferenced: false}),
    )
    expect(types).toContain('interface Ext')
  })

  test('ignores a malformed definition that nothing uses', async () => {
    const definitions = {Bad: {type: 'strng'}, Good: {enum: [1]}}
    const files = {'a.json': object({a: {$ref: '#/definitions/Good'}}, {definitions}), 'b.json': {const: 2}}
    expect(await compile(files)).toContain('Good')
    expect(compile(files, {unreachableDefinitions: true})).rejects.toThrow('"strng" is not a type')
    // (which says nothing about the definitions of other files)
    const common = {definitions: {Color: {enum: [1], tsEnumNames: ['Red']}}}
    const color = {$ref: 'common.json#/definitions/Color'}
    const types = await compile({
      ...files,
      'common.json': common,
      'car.json': object({paint: color}),
      'wall.json': object({coat: color}),
    })
    expect(types).toContain('paint?: Color;')
    expect(types).toContain('coat?: Color;')
  })

  test('says what is wrong with each file, and where', async () => {
    const files = {
      'a.json': '{"type": "strng"}',
      'b.json': '{"title": ',
      'c.json': '{"$ref": "#/definitions/Nope"}',
      // (it leads to what is right in a file with something wrong)
      'd.json': '{"$ref": "e.json#/definitions/Fine"}',
      'e.json': '{"properties": {"x": {"$ref": "f.json"}}, "definitions": {"Fine": {}}}',
    }
    const error: Error = await compile(files).then(
      () => new Error('It compiled'),
      _ => _,
    )
    const places = [...error.message.matchAll(/^ {2}\S*?([^/\\\s]+:\d+:\d+)$/gm)].map(_ => _[1])
    expect(places).toEqual(['a.json:1:10', 'b.json:1:11', 'c.json:1:10', 'e.json:1:31'])
    expect(error.message).not.toContain('all')
  })

  test('only says so for files with a mistake, and not for those that need another one by its `$id`', async () => {
    const id = 'https://json-schema-to-typescript.invalid/b'
    const files = {'a.json': {$ref: id}, 'b.json': {$id: id, type: 'string'}, 'c.json': {type: 'strng'}}
    const error: Error = await compile(files).then(
      () => new Error('It compiled'),
      _ => _,
    )
    expect(error.message).toContain('Did you mean "string"?')
    expect(error.message).not.toContain(id)
  })
})

suite('one output on the command line', () => {
  const FILES = {
    'schemas/a.json': object({b: {$ref: 'v2/b.json'}}),
    'schemas/v2/b.json': object({}, {title: 'Bee'}),
  }
  const run = (cwd: string, ...args: string[]) => {
    const {status, stdout, stderr} = spawnSync(process.execPath, [CLI, ...args], {cwd, encoding: 'utf-8'})
    return {status, stdout, stderr: withoutSuccess(stderr)}
  }

  test('takes a folder or a glob, and prints the same without an output', () =>
    withFiles(FILES, dir => {
      expect(run(dir, '-i', 'schemas', '-o', 'new/types.d.ts')).toEqual({status: 0, stdout: '', stderr: ''})
      const types = readFileSync(join(dir, 'new/types.d.ts'), 'utf-8')
      expect(types.match(/interface Bee/g)).toHaveLength(1)
      expect(types.match(/DO NOT MODIFY/g)).toHaveLength(1)
      expect(run(dir, '-i', 'schemas').stdout).toBe(types)
      expect(run(dir, '-i', 'schemas/**/*.json', '-o', 'types.ts').status).toBe(0)
      expect(readFileSync(join(dir, 'types.ts'), 'utf-8')).toBe(types)
    }))

  test('can be next to the schemas, and be made again', () =>
    withFiles(FILES, dir => {
      for (let i = 0; i < 2; i++) {
        expect(run(dir, 'schemas', 'schemas/index.d.ts')).toEqual({status: 0, stdout: '', stderr: ''})
        expect(run(dir, 'schemas', 'schemas/types.ts')).toEqual({status: 0, stdout: '', stderr: ''})
      }
    }))

  test('still writes a file for each schema into a folder that is called like a file', () =>
    withFiles({...FILES, 'types.d.ts/x.txt': ''}, dir => {
      expect(run(dir, 'schemas', 'types.d.ts').status).toBe(0)
      expect(existsSync(join(dir, 'types.d.ts/v2/b.d.ts'))).toBe(true)
    }))

  test('compiles a schema once that two links lead to', () =>
    withFiles(FILES, dir => {
      symlinkSync(join(dir, 'schemas/v2'), join(dir, 'schemas/latest'), 'junction')
      expect(run(dir, 'schemas').stdout).not.toContain('LatestB')
      expect(run(dir, 'schemas').stdout.match(/^export/gm)).toHaveLength(2)
      writeFileSync(join(dir, 'schemas/c.json'), '{"properties": {"x": {"$ref": "latest/b.json"}}}')
      expect(run(dir, 'schemas', '--no-declareExternallyReferenced').stdout).toContain('interface Bee')
    }))

  test('writes nothing if a schema has a mistake, and says no to flags for another kind of output', () =>
    withFiles({...FILES, 'schemas/c.json': '{"type": "strng"}'}, dir => {
      const {status, stderr} = run(dir, 'schemas', 'types.d.ts')
      expect(status).toBe(1)
      expect(stderr.replace(/\\/g, '/')).toContain('schemas/c.json:1:10\n')
      expect(existsSync(join(dir, 'types.d.ts'))).toBe(false)
      expect(run(dir, 'schemas', 'types.d.ts', '--imports').stderr).toContain('--imports needs an output directory')
      expect(run(dir, 'schemas', 'types.d.ts', '--cwd', '.').stderr).toContain("--cwd can't be used")
    }))
})
