import {describe, expect, test} from 'bun:test'
import {compile, compileFiles, compileFromFile, JSONSchema} from '../src'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

/** The members of the root interface: what each property's `$ref` became, by name or as the literal it is */
async function members(schema: JSONSchema): Promise<string[]> {
  const input = {title: 'Root', type: 'object', additionalProperties: false, ...schema} as JSONSchema
  const output = await compile(input, 'Root', {bannerComment: '', cwd: 'test/resources/References/'})
  const literals = new Map([...output.matchAll(/^export type (\S+) = (\d+);$/gm)].map(_ => [_[1], _[2]]))
  return /interface Root \{\n([^]*?)\n\}/
    .exec(output)![1]
    .split('\n')
    .map(_ => _.trim().replace(/(?<=: )[^;]+/, type => literals.get(type) ?? type))
}

const closed = (name: string): JSONSchema => ({
  title: name,
  type: 'object',
  properties: {[name.toLowerCase()]: {type: 'string'}},
  additionalProperties: false,
})

// What the specification says is in specReferences.test.ts; this is what it takes to get there
suite('references to another file', () => {
  test('a $dynamicRef in a file leads to the anchor of the schema that refers to the file', async () => {
    const schema = {
      properties: {list: {$ref: 'list.json'}},
      $defs: {item: {$dynamicAnchor: 'item', title: 'Mine', type: 'string'}},
    }
    const output = await compile(schema as JSONSchema, 'Root', {cwd: 'test/resources/References/'})
    expect(output).toContain('type Mine = string;')
    expect(output).toContain('type List = Mine[];')
  })

  test('an anchor beside the $ref of a file', async () => {
    const properties = {beside: {$ref: 'besideRootRef.json#inner'}, whole: {$ref: 'besideRootRef.json'}}
    expect(await members({properties})).toEqual(['beside?: Inner;', 'whole?: Address;'])
  })

  test('anchors in a file that go through a $ref with siblings', async () => {
    const properties = {definition: {$ref: 'composed.json#inner'}, property: {$ref: 'composed.json#property'}}
    expect(await members({properties})).toEqual(['definition?: Inner;', 'property?: boolean;'])
  })

  test('anchors in a file that is a list of schemas', async () => {
    const schema = {allOf: {$ref: 'schemas.json'}} as unknown as JSONSchema
    const output = await compile(schema, 'Root', {cwd: 'test/resources/References/'})
    expect(output).toContain('  a?: Zed;\n')
  })

  test('a $ref named like the $id beside it is to the file', async () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: {home: {$id: 'address.json', $ref: 'address.json'}},
    }
    expect(await members(schema)).toEqual(['home?: Address;'])
  })

  test('an anchor that nothing refers to changes nothing', async () => {
    const schema = {$ref: 'address.json', $defs: {x: {$anchor: 'x', type: 'string'}}} as JSONSchema
    const plain = {$ref: schema.$ref}
    const options = {cwd: 'test/resources/References/'}
    expect(await compile(schema, 'Root', options)).toBe(await compile(plain, 'Root', options))
  })

  test('an anchor at the root of a file names the file', async () => {
    const properties = {whole: {$ref: 'untitled.json'}, anchor: {$ref: 'untitled.json#top'}}
    const dynamic = {dynamic: {$dynamicRef: 'untitled.json#node'}}
    expect(await members({properties: {...properties, ...dynamic} as JSONSchema})).toEqual([
      'whole?: Untitled;',
      'anchor?: Untitled;',
      'dynamic?: Untitled;',
    ])
  })

  test('a $dynamicRef to a whole file reads the file', async () => {
    const properties = {home: {$dynamicRef: 'address.json'}} as JSONSchema
    expect(await members({properties})).toEqual(['home?: Address;'])
  })

  test('an anchor that only an unrelated file has is reported', async () => {
    const properties = {a: {$ref: '#inner'}, c: {$ref: 'composed.json'}}
    await expect(members({properties})).rejects.toThrow('Failed to resolve $ref "#inner"')
  })

  test('a broken $ref in a part of a file that is not used', async () => {
    const properties = {good: {$ref: 'broken.json#/definitions/Good'}}
    expect(await members({properties})).toEqual(['good?: Good;'])
    await expect(members({properties: {user: {$ref: 'broken.json#/definitions/User'}}})).rejects.toThrow('missing')
  })

  test('a file that is empty or null, for the whole schema', async () => {
    const definitions = {x: {$id: '#x', type: 'string'}} as const
    const schema = {$ref: 'null.json', definitions, properties: {x: {$ref: '#x'}}}
    await expect(members(schema)).rejects.toThrow('not a JSON Schema')
  })

  test('an anchor below two $refs that each have a definition of that name', async () => {
    const properties = {a: {$ref: 'nested.json#item'}}
    expect(await members({properties})).toEqual(['a?: 1;'])
  })

  test('files that are compiled together share the type that is right for all of them', async () => {
    const files = ['defaultList', 'numberList'].map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
    const [list, numbers] = await compileFiles(files, {cwd: 'test/resources/References/'})
    expect(list).toContain('type List = unknown[];')
    expect(numbers).toContain('import type {List} from "./defaultList.js"')
  })

  test('files that are compiled together, but where only one has the anchor', async () => {
    const files = ['forest', 'tree', 'nodes'].map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
    const [forest, tree, nodes] = await compileFiles(files, {cwd: 'test/resources/References/'})
    expect(forest).toContain('tree?: Tree;')
    expect(tree).toContain('parent?: Tree;')
    expect(nodes).toContain('next?: Nodes;') // (unrelated, though the name is the same)
  })

  test('an anchor from what is beside the $ref of a file', async () => {
    const schema = {
      $dynamicAnchor: 'root',
      properties: {
        a: {$ref: 'address.json', additionalProperties: {$ref: '#number'}},
        b: {$ref: 'address.json', additionalProperties: {$dynamicRef: '#root'}},
      },
      definitions: {number: {$id: '#number', title: 'Num', type: 'number'}},
    }
    const output = await compile({title: 'Root', ...schema} as JSONSchema, 'Root', {cwd: 'test/resources/References/'})
    expect(output).toContain('[k: string]: Num | string | undefined;')
    expect(output).toContain('[k: string]: Root | string | undefined;')
  })

  test('a file in the directory above is not the $id of the same name', async () => {
    const schema = {$id: 'address.json', title: 'Root', properties: {up: {$ref: '../address.json'}}}
    const cwd = 'test/resources/References/nowhere/'
    expect(await compile(schema, 'Root', {cwd})).toContain('up?: Address;')
  })

  test('a definition at the root, from a subschema with an $id and the $ref of a file', async () => {
    const schema = {
      properties: {a: {$ref: '#/$defs/A'}},
      $defs: {A: {$id: 'A', $ref: 'address.json', properties: {b: {$ref: '#/$defs/B'}}}, B: {const: 1}},
    }
    expect(await compile(schema as JSONSchema, 'Root', {cwd: 'test/resources/References/'})).toContain('b?: B;')
  })
})

suite('references within a document', () => {
  test('to keys that a URL would have changed', async () => {
    const keys = ['^\\d+$', '^a%20b$', '^\ttab$', '^é "x"$', '^100%$']
    for (const file of [{}, {file: {$ref: 'address.json'}}]) {
      const output = await members({
        properties: {...Object.fromEntries(keys.map((_, i) => [`k${i}`, {$ref: `#a${i}`}])), ...file} as JSONSchema,
        definitions: Object.fromEntries(keys.map((_, i) => [_, {$anchor: `a${i}`, const: i}])),
      })
      expect(output.slice(0, keys.length)).toEqual(keys.map((_, i) => `k${i}?: ${i};`))
    }
  })

  test('to an anchor beside a $ref, where both have a definition of that name', async () => {
    const schema = {
      properties: {mine: {$ref: '#mine'}, narrow: {$ref: '#/$defs/Narrow'}},
      $defs: {
        Narrow: {
          $ref: '#/$defs/Wide',
          additionalProperties: false,
          $defs: {item: {$anchor: 'mine', ...closed('Mine')}},
        },
        Wide: {type: 'object', properties: {w: {type: 'string'}}, $defs: {item: closed('Other')}},
      },
    }
    const output = await compile(schema as JSONSchema, 'Root', {bannerComment: ''})
    expect(output).toContain('export interface Mine {\n  mine?: string;\n}')
    expect(output).toContain('export interface Narrow {\n  w?: string;\n}') // (closed)
  })

  test('$dynamicRef beside a $ref to a list of schemas', async () => {
    const schema = {
      properties: {
        both: {allOf: {$ref: '#/$defs/list/allOf'}, $dynamicRef: '#dynamic'},
        first: {$ref: '#/properties/both/allOf/0'},
      },
      $defs: {
        list: {allOf: [{$ref: '#/$defs/Member'}]},
        Member: closed('Member'),
        Dynamic: {$dynamicAnchor: 'dynamic', ...closed('Dynamic')},
      },
    }
    expect(await members(schema as unknown as JSONSchema)).toEqual(['both?: Dynamic & Member;', 'first?: Member;'])
  })

  test('to an anchor that is an alias of another', async () => {
    const schema: JSONSchema = {
      properties: {a: {$ref: '#alias'}},
      definitions: {alias: {$id: '#alias', $ref: '#real'}, real: {$id: '#real', const: 1}},
    }
    expect(await members(schema)).toEqual(['a?: 1;'])
  })

  test('what goes through a $ref is looked up in its own resource before the document', async () => {
    const item = {
      $id: 'item',
      ...closed('Item'),
      properties: {x: {$ref: '#/$defs/A/properties/x'}},
      $defs: {A: {$ref: '#/$defs/B'}, B: {properties: {x: {const: 1}}}},
    }
    for (const A of [{}, {properties: {x: {const: 2}}}]) {
      const schema = {$id: 'https://example.com/root', properties: {item: {$ref: 'item'}}, $defs: {item, A}}
      const output = await compile(schema as JSONSchema, 'Root', {bannerComment: ''})
      expect(output).toContain('interface Item {\n  x?: 1;\n}')
    }
  })

  test('an $id that is a file and a name only names a place in that file', async () => {
    const schema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'http://example.com/a',
      properties: {b: {$ref: 'http://example.com/a#b'}, c: {$ref: '#/definitions/holder/properties/root'}},
      definitions: {
        b: {$id: 'http://example.com/a#b', const: 1},
        holder: {$id: 'http://example.com/a#holder', properties: {root: {$ref: '#'}}},
      },
    }
    expect(await members(schema as unknown as JSONSchema)).toEqual(['b?: 1;', 'c?: Root;'])
  })

  test('two resources with the same $id each have their own $dynamicAnchor', async () => {
    const list = (value: number) => ({
      $id: 'list',
      type: 'array',
      items: {$dynamicRef: '#item'},
      $defs: {item: {$dynamicAnchor: 'item', const: value}},
    })
    const schema = {$defs: {a: list(1), b: list(2)}, properties: {a: {$ref: '#/$defs/a'}, b: {$ref: '#/$defs/b'}}}
    const output = await compile(schema as unknown as JSONSchema, 'Root', {bannerComment: ''})
    expect(output.match(/unknown\[\]/g)).toHaveLength(1) // (they are the same, and have one name)
    expect(output).not.toMatch(/[12]\[\]/)
  })

  test('a key with half a surrogate pair in it', async () => {
    const schema = {$id: 'Root', patternProperties: {'^[\ud800-\udbff]': {type: 'string'}}} as JSONSchema
    expect(await members(schema)).toContain('[k: string]: string;')
  })

  test("draft 3's `required: true` stays on the property", async () => {
    const schema = {
      properties: {
        a: {$ref: '#/definitions/x', required: true, minItems: 1, definitions: {y: {$id: '#y', const: 1}}},
        b: {$ref: '#y'},
      },
      definitions: {x: {type: 'array', definitions: {y: {const: 2}}}},
    }
    const output = await members(schema as unknown as JSONSchema)
    expect(output[0]).toStartWith('a: ')
    expect(output[1]).toBe('b?: 1;')
  })

  test('the `allOf` of a schema with a $ref and a $dynamicRef is the one it was written with', async () => {
    const schema = {
      properties: {
        all: {$ref: '#/$defs/S', $dynamicRef: '#d', allOf: [{$ref: '#/$defs/M'}]},
        list: {allOf: {$ref: '#/properties/all/allOf'}},
      },
      $defs: {S: closed('S'), M: closed('M'), D: {$dynamicAnchor: 'd', ...closed('D')}},
    }
    expect(await members(schema as unknown as JSONSchema)).toEqual(['all?: S & M & D;', 'list?: M;'])
  })

  test('"#" beside an $id is the document', async () => {
    const schema = {properties: {parent: {$id: 'Parent', $ref: '#'}, value: {type: 'string'}}} as JSONSchema
    expect(await compile(schema, 'Root')).toMatch(/interface \w+ \{\n {2}parent\?: \w+;\n {2}value\?: string;/)
  })

  test('a list that refers to itself, with more to say', async () => {
    const list = {type: 'array', items: {$ref: '#list', minItems: 1}}
    const schema = {definitions: {list: {$id: '#list', ...list}}, properties: {list: {$ref: '#list'}}}
    expect(await compile(schema as JSONSchema, 'Root')).toContain('type List1 = [List1, ...List1[]];')
  })

  // What these mean is undefined, but the rest of the document needn't suffer for it
  // https://json-schema.org/draft/2020-12/json-schema-core#section-9.4.1
  test('a definition in its own `anyOf` or `oneOf`, bound to a `type`', async () => {
    const B = {$ref: '#/definitions/B'}
    const definitions: unknown[] = [
      {type: ['object', 'null'], anyOf: [B, {type: 'object', oneOf: [B]}]},
      {items: {type: 'number'}, anyOf: [B, {type: 'string', anyOf: [B]}]},
      {properties: {}, anyOf: [{type: 'null', oneOf: [B]}], oneOf: [{anyOf: [B]}, {type: 'string'}]},
      {anyOf: [{properties: {}, anyOf: [{...B, type: ['string', 'null']}, {type: 'boolean'}]}]},
      {type: ['string', 'null'], anyOf: [{type: ['object', 'string'], anyOf: [{...B, minProperties: 1}]}]},
    ]
    for (const definition of definitions) {
      const schema = {properties: {b: B, c: {type: 'object', anyOf: [B]}}, definitions: {B: definition}}
      expect(await compile(schema as JSONSchema, 'Root')).toContain('b?: B;')
    }
  })

  test('a member with a definition around it in its `oneOf` is bound to the `type` of that', async () => {
    const member = {anyOf: [{type: 'string'}], oneOf: [{$ref: '#/definitions/B'}]}
    const schema = {
      properties: {b: {$ref: '#/definitions/B'}},
      definitions: {B: {type: 'boolean', oneOf: [member]}},
    }
    expect(await compile(schema as JSONSchema, 'Root')).toContain('export type B = boolean & never;')
  })

  test('definitions that are all in the `anyOf` of each other', async () => {
    const anyOf = Array.from({length: 12}, (_, i) => ({$ref: `#/definitions/D${i}`}))
    const definitions = Object.fromEntries(
      anyOf.map((_, i) => [`D${i}`, {type: i % 2 ? ['object', 'null'] : ['object', 'string'], anyOf}]),
    )
    const schema = {properties: {a: {type: 'object', anyOf}}, definitions}
    expect(await compile(schema as JSONSchema, 'Root')).toContain('export type D11 =')
  })

  test('an anchor in a nullable schema with a $ref', async () => {
    const schema = {
      properties: {a: {$ref: '#z'}},
      definitions: {
        object: {type: 'object'},
        N: {$ref: '#/definitions/object', nullable: true, properties: {z: {$id: '#z', const: 1}}},
      },
    }
    expect(await members(schema as unknown as JSONSchema)).toEqual(['a?: 1;'])
  })

  test('a root that is a $ref to an anchor is one type with it', async () => {
    const schema = {
      $ref: '#root',
      definitions: {root: {$id: '#root', title: 'Foo', properties: {foo: {$ref: '#root'}}}},
    }
    const output = await compile(schema, 'Root', {bannerComment: ''})
    expect(output).toBe('export interface Foo {\n  foo?: Foo;\n  [k: string]: unknown;\n}\n')
  })
})

const DRAFT_07 = 'http://json-schema.org/draft-07/schema#'
const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema'
const REFERENCES = 'test/resources/References/'

suite('an $id, an anchor or a file, where it takes more than looking it up', () => {
  const compiled = (schema: unknown) =>
    compile(schema as JSONSchema, 'Root', {bannerComment: '', cwd: REFERENCES, additionalProperties: false})

  test('several $refs to a schema that is a $ref itself', async () => {
    const $defs = {b: {$id: 'billing', $ref: 'address'}, a: {$id: 'address', ...closed('Street')}}
    const properties = {x: {$ref: 'billing'}, y: {$ref: 'billing'}, z: {$ref: 'billing'}}
    expect(await members({properties, $defs})).toEqual(['x?: Street;', 'y?: Street;', 'z?: Street;'])
  })

  test('a pointer that goes through a $ref to an $id or anchor', async () => {
    const properties = {
      a: {$ref: '#/$defs/viaAnchor/properties/x'},
      b: {$ref: '#/$defs/viaId/properties/x'},
      c: {$ref: '#/$defs/within/properties/address/properties/x'},
    }
    const $defs = {
      viaAnchor: {$ref: '#six'},
      viaId: {$ref: 'seven'},
      six: {$anchor: 'six', properties: {x: {const: 6}}},
      seven: {$id: 'seven', properties: {x: {const: 7}}},
      within: {
        $id: 'within',
        properties: {address: {$ref: '#/$defs/eight'}},
        $defs: {eight: {properties: {x: {const: 8}}}},
      },
    }
    expect(await members({properties, $defs})).toEqual(['a?: 6;', 'b?: 7;', 'c?: 8;'])
  })

  test('an object that contains itself, with a relative $id', async () => {
    expect(await compileFromFile(`${REFERENCES}recursiveAlias.yaml`)).toContain('  self?: XA;\n')
  })

  test('an object in several places, first one that means nothing to JSON Schema', async () => {
    const output = await compileFromFile(`${REFERENCES}aliasedId.yaml`)
    expect(output).toContain('  home?: Address;\n  work?: Address;\n')
  })

  test('an object with an $id in several resources', async () => {
    const item = {$id: 'item', title: 'Item', type: 'string'}
    const resource = ($id: string) => ({$id, properties: {i: {$ref: 'item'}}, $defs: {item}})
    const output = await compiled({properties: {a: resource('a/'), b: resource('b/')}})
    expect(output.match(/i\?: Item;/g)).toHaveLength(2)
  })

  test('an anchor whose schema has a $ref, in a file whose root is a $ref or a list', async () => {
    const output = await compiled({properties: {a: {$ref: 'rootRef.json#inner'}}})
    expect(output).toContain('  a?: Deep;\n')
    expect(output).toContain('  x?: Y;\n')
  })

  test('$recursiveAnchor in a schema with no $id that extends a file', async () => {
    const schema = {title: 'Strict', $recursiveAnchor: true, $ref: 'recursiveTree.json', properties: {extra: {}}}
    expect(await compiled(schema)).toContain('children?: Strict[]')
  })

  test('a file that is read twice, because another refers back to it', async () => {
    expect(await compileFromFile(`${REFERENCES}loopA.json`)).toMatch(/next\?: Wrap1?;/)
  })

  test('data that looks like a $ref to an anchor', async () => {
    const schema = {
      properties: {file: {$ref: 'address.json'}, data: {const: {$ref: '#w'}}, w: {$ref: '#w'}},
      definitions: {w: {$id: '#w', title: 'W', type: 'string'}},
    }
    const output = await compiled(schema)
    expect(output).toMatch(/data\?: \{\s*\$ref: "#w";?\s*\}/)
    expect(output).toContain('w?: W;')
  })

  test('`#` in a union that has an $id is the document, not the union in itself', async () => {
    const properties = {p: {$id: 'Parent', anyOf: [{$ref: '#'}, {type: 'null'}]}}
    expect(await compiled({title: 'Root', properties})).toContain('type Parent = Root | null;')
  })

  test('a $ref to an `allOf` beside a $ref', async () => {
    const closedAs = (title: string) => ({title, properties: {[title]: {}}})
    const schema = {
      properties: {list: {allOf: {$ref: 'it#/allOf'}}},
      $defs: {
        I: {
          $id: 'it',
          $ref: '#/$defs/S',
          allOf: [{$ref: '#/$defs/M'}],
          $defs: {S: closedAs('S'), M: closedAs('M')},
        },
      },
    }
    expect(await compiled(schema)).toContain('list?: M;')
  })

  test('a root that leads to something other than an object', async () => {
    const schema = ($ref: string) => ({$ref, $defs: {b: {$id: 'item', properties: {x: false}, enum: [1]}}})
    expect(await compiled(schema('item#/properties/x'))).toContain('type Root = never;')
    expect(compiled(schema('item#/enum'))).rejects.toThrow('$ref "item#/enum" at the root resolves to an array')
  })

  test('objects on both sides of a $ref are combined', async () => {
    const $defs = {b: {$anchor: 'b', type: 'object', additionalProperties: {type: 'string'}}}
    const properties = {a: {$ref: '#b', additionalProperties: {description: 'hi'}}}
    expect(await compiled({properties, $defs})).toContain('[k: string]: string;')
  })

  test('a root with an $id and a description is one type with the anchor it leads to', async () => {
    const schema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'https://example.com/root',
      description: 'About it',
      $ref: '#foo',
      definitions: {foo: {$id: '#foo', title: 'Foo', type: 'object', properties: {child: {$ref: '#foo'}}}},
    }
    expect(await compiled(schema)).toBe('/**\n * About it\n */\nexport interface Foo {\n  child?: Foo;\n}\n')
  })

  test('a relative $id in a document whose own is a URN', async () => {
    const $defs = {b: {$id: 'item', const: 1}}
    expect(await members({$id: 'urn:example:root', properties: {a: {$ref: 'item'}}, $defs})).toEqual(['a?: 1;'])
  })

  test('files that are compiled together, one with a space in its name', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'references-'))
    const write = (name: string, schema: unknown) => writeFileSync(join(cwd, name), JSON.stringify(schema))
    const item = (type: string) => ({item: {$dynamicAnchor: 'item', title: 'Item', type}})
    write('a list.json', {
      $id: 'list',
      title: 'List',
      type: 'array',
      items: {$dynamicRef: '#item'},
      $defs: item('string'),
    })
    write('numbers.json', {title: 'Numbers', properties: {l: {$ref: 'a%20list.json'}}, $defs: item('number')})
    const files = ['a list', 'numbers'].map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
    const [list] = await compileFiles(files, {cwd})
    rmSync(cwd, {recursive: true})
    expect(list).toContain('type List = unknown[];')
  })

  test('recursive schemas on both sides of a $ref', async () => {
    const record = (additionalProperties: unknown) => ({type: 'object', additionalProperties})
    const definitions = {
      A: {$id: '#a', ...record(record({$ref: '#/definitions/A'}))},
      B: record({$ref: '#/definitions/B'}),
    }
    const properties = {p: {$ref: '#a', additionalProperties: {$ref: '#/definitions/B'}}}
    expect(await compiled({properties, definitions})).toContain('  p?: ')
  })

  test('a pointer from another file that goes through a $ref in a file with an $id', async () => {
    const properties = {a: {$ref: 'hidden.json#/$defs/Order/properties/item/properties/sku'}}
    expect(await members({properties})).toEqual(['/**', '* Sku', '*/', 'a?: string;'])
  })

  test('a pointer that goes through a $ref to another names the type after its definition', async () => {
    const definitions: Record<string, JSONSchema> = {
      Product: {type: 'object'},
      Cart: {type: 'object', properties: {item: {$ref: '#/definitions/Product'}}},
      Order: {type: 'object', properties: {cart: {$ref: '#/definitions/Cart'}}},
    }
    const properties = {
      a: {$ref: '#/definitions/Order/properties/cart/properties/item'},
      b: {$ref: '#/definitions/Product'},
    }
    for (const $id of ['https://example.com/root', undefined]) {
      expect(await members({...($id && {$id}), properties, definitions})).toEqual(['a?: Product;', 'b?: Product;'])
    }
  })

  test('$refs in what is beside a $ref to a schema that contains it', async () => {
    const D = {$ref: '#/definitions/D'}
    const x = {...D, type: 'object', additionalProperties: {title: 'E', properties: {q: D}}}
    const definitions = {
      A: {properties: {x}},
      D: {
        $id: '#D',
        title: 'D',
        type: 'object',
        properties: {a: {$ref: '#/definitions/A'}},
        additionalProperties: {$ref: '#D'},
      },
    }
    expect(await compiled({properties: {d: D}, definitions})).toContain('  d?: D;\n')
  })

  test("$recursiveAnchor in what the root refers to is not the root's", async () => {
    const tree = {
      $id: 'tree',
      $recursiveAnchor: true,
      title: 'Tree',
      type: 'object',
      properties: {children: {type: 'array', items: {$recursiveRef: '#'}}},
    }
    const schema = {title: 'Closed', $ref: '#/$defs/tree', additionalProperties: false, $defs: {tree}}
    expect(await compiled(schema)).toContain('children?: Tree[];')
  })

  test('a $ref to a list is an error beside a $ref to an $id too', async () => {
    const schema = {
      properties: {a: {$ref: '#a', additionalProperties: {$ref: '#/definitions/x/enum'}}},
      definitions: {a: {$id: '#a', title: 'A', type: 'object', properties: {s: {}}}, x: {enum: ['q', 1]}},
    }
    expect(compiled(schema)).rejects.toThrow('resolves to an array of 2 items, which is not a JSON Schema')
  })

  test('a $dynamicRef to a path or a file, beside a $ref', async () => {
    const properties = {
      path: {$ref: '#/$defs/a', $dynamicRef: '#/$defs/b'},
      file: {$ref: '#/$defs/a', $dynamicRef: 'address.json'},
    }
    const $defs = {a: closed('A'), b: closed('B')}
    expect(await members({properties, $defs})).toEqual(['path?: A & B;', 'file?: A & Address;'])
    const missing = {properties: {a: {$ref: '#/$defs/a', $dynamicRef: 'nope.json'}}, $defs}
    expect(compiled(missing)).rejects.toThrow('nope.json')
  })

  test('an $id like the name of the file that a part of the schema refers to', async () => {
    const properties = {home: {$id: 'address.json', allOf: [{$ref: 'address.json'}]}}
    expect(await compiled({properties})).toContain('  c?: string;')
  })

  test('an $id that is the URI of the document and a pointer', async () => {
    const child = {
      $id: 'https://example.com/root.json#/properties/child',
      title: 'Child',
      type: 'object',
      properties: {parent: {$ref: '#'}},
    }
    const schema = {$id: 'https://example.com/root.json', title: 'Root', properties: {child}}
    expect(await compiled(schema)).toContain('  parent?: Root;')
  })

  test('files that are compiled together, in directories and from URLs of any name', async () => {
    const tree = {
      $id: 'https://example.com/tree.json',
      $dynamicAnchor: 'node',
      title: 'Tree',
      type: 'object',
      properties: {parent: {$dynamicRef: '#node'}, odd: {$ref: 'http://h.test/caf%E9.json'}},
    }
    const http = {order: 1, canRead: /^http/, read: () => '{"type": "string"}'}
    const base = mkdtempSync(join(tmpdir(), 'references-'))
    try {
      for (const name of ['c#', '100%', 'a%20b', '[x]']) {
        const cwd = join(base, name)
        mkdirSync(cwd)
        writeFileSync(join(cwd, 'tree.json'), JSON.stringify(tree))
        writeFileSync(join(cwd, 'forest.json'), JSON.stringify({title: 'Forest', properties: {t: {$ref: 'tree.json'}}}))
        const files = ['tree', 'forest'].map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
        const [output] = await compileFiles(files, {cwd, $refOptions: {resolve: {http}}})
        expect(`${name}: ${/parent.*/.exec(output)}`).toBe(`${name}: parent?: Tree;`)
      }
    } finally {
      rmSync(base, {recursive: true})
    }
  })

  test('a root that is nothing but a $ref to a file with anchors', async () => {
    const output = '  leaf?: Leaf;\n}\nexport interface Leaf {\n  up?: Grove;\n  self?: Leaf;\n}\n'
    expect(await compiled({$ref: 'grove.json'})).toBe(`export interface Grove {\n${output}`)
    for (const beside of [{title: 'Other'}, {$id: 'https://example.com/a', $schema: DRAFT_07}]) {
      expect(await compiled({...beside, $ref: 'grove.json'})).toContain('  self?: Leaf;')
    }
  })

  test('a root that refers to an embedded schema of another draft', async () => {
    const old = {$schema: DRAFT_07, title: 'Old', type: 'object', properties: {n: {$ref: '#/definitions/n'}}}
    const id = 'https://example.com/old.json'
    for (const embedded of [
      {$id: id, ...old, definitions: {n: {const: 1}}},
      {id, ...old, $schema: 'http://json-schema.org/draft-04/schema#', definitions: {n: {enum: [1]}}},
    ]) {
      const schema = {$schema: DRAFT_2020_12, $id: 'https://example.com/bundle.json', $ref: id, $defs: {embedded}}
      expect(await compiled(schema)).toContain('export interface Old {\n  n?: ')
    }
  })

  test('files that are compiled together, where the root of one is a $ref to a name', async () => {
    const friend = {$ref: '#person'}
    const person = {$id: '#person', title: 'Person', type: 'object', properties: {friend}}
    const set = {
      main: {$ref: '#person', definitions: {person}},
      byPath: {title: 'ByPath', properties: {b: {$ref: 'main.json#/definitions/person'}}},
      whole: {title: 'Whole', properties: {b: {$ref: 'main.json'}}},
      more: {
        title: 'More',
        $ref: '#x',
        minProperties: 1,
        required: ['n'],
        definitions: {x: {$id: '#x', type: 'object'}},
      },
      list: {title: 'List', properties: {m: {$ref: 'more.json'}}},
      own: {title: 'Own', properties: {a: {$ref: 'own.json#leaf'}}, $defs: {leaf: {$anchor: 'leaf', type: 'object'}}},
    }
    const cwd = mkdtempSync(join(tmpdir(), 'references-'))
    try {
      Object.entries(set).forEach(([name, schema]) => writeFileSync(join(cwd, `${name}.json`), JSON.stringify(schema)))
      const files = Object.keys(set).map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
      const [main, byPath, whole, , list, own] = await compileFiles(files, {cwd, bannerComment: ''})
      expect(main).toBe('export interface Person {\n  friend?: Person;\n  [k: string]: unknown;\n}\n')
      expect(byPath).toContain('import type {Person} from "./main.js"')
      expect(whole).toContain('import type {Person} from "./main.js"')
      expect(list).toContain('import type {More} from "./more.js"')
      expect(own).toContain('  a?: Leaf;')
      expect(await compileFromFile(join(cwd, 'whole.json'))).not.toContain('Person1')
    } finally {
      rmSync(cwd, {recursive: true})
    }
  })

  test('a root that is a $ref to a name, with keywords beside it that change nothing', async () => {
    const definitions = {foo: {$id: '#foo', type: 'object', properties: {n: {$ref: '#foo'}}}}
    for (const beside of [{type: 'object'}, {title: 'Foo'}, {default: {}}, {'x-ext': 1}]) {
      const output = await compiled({...beside, $ref: '#foo', definitions})
      expect({beside, output}).toEqual({beside, output: 'export interface Foo {\n  n?: Foo;\n}\n'})
    }
  })

  test('a schema that overrides its own additionalProperties', async () => {
    const a = {$ref: '#a'}
    const A = {$id: '#a', type: 'object', additionalProperties: {...a, additionalProperties: a}}
    const output = await compiled({properties: {p: a}, definitions: {A}})
    expect(output.match(/interface/g)!.length).toBeLessThan(5)
    const D = {
      $dynamicAnchor: 'd',
      additionalProperties: {$ref: '#/$defs/D', additionalProperties: {$dynamicRef: '#d'}},
    }
    expect(await compiled({$defs: {D}, properties: {d: {$ref: '#/$defs/D'}}})).toContain('  d?: D;')
  })

  test('a root that leads through one $ref by name to another, and a definition that adds to that', async () => {
    const definitions = {
      B: {$id: '#B', $ref: '#D'},
      C: {$id: '#C', $ref: '#D', description: 'Described'},
      D: {$id: '#D', type: 'object', properties: {y: {$ref: '#C'}}},
    }
    expect(await compiled({$ref: '#B', definitions})).toContain(
      'export type C = D;\n\nexport interface B {\n  y?: C;\n}\nexport interface D {\n  y?: C;\n}',
    )
  })

  test('schemas that override their own additionalProperties, with an object for each $ref', async () => {
    const compiledFromText = (schema: object) => compiled(JSON.parse(JSON.stringify(schema)))
    const n = {$id: '#n', type: 'object', additionalProperties: {$ref: '#n', additionalProperties: {$ref: '#n'}}}
    const output = await compiledFromText({properties: {a: {$ref: '#n'}}, definitions: {n}})
    expect(output.match(/interface/g)).toHaveLength(2)

    const D = {
      $id: '#D',
      title: 'D',
      type: 'object',
      additionalProperties: {
        type: 'object',
        additionalProperties: {$ref: '#/definitions/D', additionalProperties: {$ref: '#D'}},
      },
    }
    const nested = await compiledFromText({properties: {d: {$ref: '#D'}}, definitions: {D}})
    expect(nested.match(/interface/g)!.length).toBeLessThan(5)
  })

  test('a $ref in a recursive schema, where one that overrides it leads to the same one', async () => {
    const s = {$id: '#s', type: 'string'}
    const node = {
      $id: '#node',
      type: 'object',
      additionalProperties: {$ref: '#/definitions/node', additionalProperties: {$ref: '#s'}},
    }
    const a = {$ref: '#node', additionalProperties: {$ref: '#node'}}
    const output = await compiled({properties: {a, b: {$ref: '#node'}}, definitions: {s, node}})
    expect(output).toContain('  b?: Node')
    expect(output).not.toContain(': unknown;\n}\nexport interface Node')

    const limited = {...node, additionalProperties: {$ref: '#/definitions/node', minProperties: 1}}
    const described = {$ref: '#node', additionalProperties: {description: 'x'}}
    const properties = {a: described, b: {$ref: '#node'}}
    const interfaces = (await compiled({properties, definitions: {node: limited}})).split('export interface Node')
    expect(interfaces.length).toBeGreaterThan(1)
    interfaces.slice(1).forEach(_ => expect(_).toMatch(/\[k: string\]: Node/))
  })

  test('an id is no keyword in a schema that has newer ones, with no $schema', async () => {
    const a = {id: 'item.json', properties: {x: {$ref: '#/$defs/s'}}}
    const $defs = {a, s: {title: 'Outer', type: 'string'}}
    // (as draft 4's `id`, it would send the pointer to a `$defs` in `a`)
    const own = {...a, $defs: {s: {title: 'Inner', type: 'string'}}}
    expect(await compiled({properties: {a: {$ref: '#/$defs/a'}}, $defs: {...$defs, a: own}})).toContain('x?: Outer;')
  })

  test('an object that contains itself in a list, with a relative $id', async () => {
    expect(await compileFromFile(`${REFERENCES}recursiveAliasInList.yaml`)).toContain('  kids?: ')
  })

  test('$refs under keys that are only sometimes data', async () => {
    const schema = {
      properties: {i: {$ref: '#/$defs/item'}, pet: {$ref: '#/responses/default/schema'}},
      responses: {default: {schema: {$ref: 'pet'}}},
      $defs: {
        pet: {$id: 'pet', ...closed('Pet')},
        item: {$id: 'item', enum: {$ref: '#/$defs/colors'}, $defs: {colors: ['a', 'b']}},
      },
    }
    const output = await compiled(schema)
    expect(output).toContain('type Item = "a" | "b";')
    expect(output).toContain('  pet?: Pet;')
  })

  test('a $dynamicRef that leads to nothing but itself is an error', async () => {
    for (const a of [
      {$dynamicAnchor: 'a', $dynamicRef: '#a'},
      {$dynamicAnchor: 'a', $dynamicRef: '#b'},
    ]) {
      const $defs = {b: {$dynamicAnchor: 'b', $dynamicRef: '#a'}}
      await expect(compiled({properties: {a}, $defs})).rejects.toThrow('Failed to resolve $ref')
    }
  })

  test('$refs by name that lead to nothing but each other are an error, as those by path', async () => {
    const definitions = {a: {$id: '#a', $ref: '#b'}, b: {$id: '#b', $ref: '#a'}}
    expect(compiled({properties: {p: {$ref: '#a'}}, definitions})).rejects.toThrow('Failed to resolve $ref')
  })

  test('many $refs to a file do not take long', async () => {
    const names = Array.from({length: 3000}, (_, i) => `d${i}`)
    const refs = (from: number) =>
      Object.fromEntries([1, 2, 3].map(_ => [`p${_}`, {$ref: `#d${Math.min(from * 3 + _, 2999)}`}]))
    const definitions = Object.fromEntries(names.map((_, i) => [_, {$anchor: _, type: 'object', properties: refs(i)}]))
    for (const beside of [{}, {$ref: '#/$defs/d0'}]) {
      const file = {order: 1, canRead: true, read: () => JSON.stringify({...beside, $defs: definitions})}
      const start = performance.now()
      await compile({properties: {a: {$ref: 'big.json#d1'}}} as JSONSchema, 'Root', {
        $refOptions: {resolve: {file}},
      })
      expect(performance.now() - start).toBeLessThan(4000)
    }
  })

  test('a $ref by name gives the type that one by path does, in any schema', async () => {
    let seed = 1
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647 // (Lehmer's)
      return seed % n
    }
    const names = ['A', 'B', 'C', 'D']
    /** @param from the first definition it can be an alias or a union of, for none to be one of itself */
    function anySchema(depth: number, from = 0): JSONSchema {
      const kind = random(20)
      if (from < names.length && (kind < 8 || !depth)) {
        const $ref = names[from + random(names.length - from)]
        const siblings = [{}, {}, {}, {description: `${random(9)}`}, {properties: {z: {type: 'null'}}}] as const
        return {$ref, ...siblings[random(5)]}
      }
      switch (depth ? kind % 5 : 0) {
        case 0:
          return {const: random(5)}
        case 1:
          return {type: 'array', items: anySchema(depth - 1)}
        case 2:
          return {[['allOf', 'anyOf', 'oneOf'][random(3)]]: [anySchema(depth - 1, from), anySchema(depth - 1, from)]}
        default:
          return {type: 'object', properties: {x: anySchema(depth - 1), y: anySchema(depth - 1)}, required: ['x']}
      }
    }
    for (let i = 0; i < 100; i++) {
      const properties = {p: anySchema(2), q: anySchema(2)}
      // (each with a description: by path, one that is only a `$ref` can give its name to what it leads to)
      const $defs = Object.fromEntries(names.map((_, i) => [_, {$anchor: _, description: _, ...anySchema(3, i + 1)}]))
      const schema = JSON.stringify({properties, $defs})
      const output = (prefix: string) => compiled(JSON.parse(schema.replace(/(?<="\$ref":")/g, prefix)))
      expect({schema, output: await output('#')}).toEqual({schema, output: await output('#/$defs/')})
    }
  })

  test('large unions and long chains of $refs do not take long', async () => {
    const names = Array.from({length: 1500}, (_, i) => `v${i}`)
    const variant = (name: string) => ({
      $id: `#${name}`,
      type: 'object',
      properties: Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(_ => [_, {$ref: '#any'}])),
    })
    const definitions = {
      any: {$id: '#any', anyOf: names.map(_ => ({$ref: `#${_}`}))},
      ...Object.fromEntries(names.map(_ => [_, variant(_)])),
    }
    const start = performance.now()
    await compile({$ref: '#any', definitions} as JSONSchema, 'Root')
    expect(performance.now() - start).toBeLessThan(3000) // (0.2 s, or 5 s and more if it is looked through for every one)
  })

  test('what a path leads to before all files are read is not what it leads to in the end', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'late-'))
    const holding = (type: string) => [{properties: {p: {type}}}]
    writeFileSync(join(folder, 'a.json'), JSON.stringify({examples: holding('string')}))
    const p = {$ref: 'emb.json#/examples/0/properties/p'}
    const schema = {
      properties: {e: {$id: 'emb.json', examples: [{$ref: 'a.json#/examples/0'}]}, x: p, y: {...p}},
      examples: holding('number'),
    }
    const output = await compile(schema as JSONSchema, 'Root', {cwd: folder, bannerComment: ''})
    expect(output).toContain('y?: string')
    rmSync(folder, {recursive: true})
  })

  test('a path through a $ref leads to a schema with its $id that is only found later', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'later-'))
    writeFileSync(join(folder, 'b.json'), JSON.stringify({properties: {p: {type: 'number'}}}))
    const p = {$ref: '#/definitions/d/properties/p'}
    const schema = {
      definitions: {d: {$ref: 'b.json'}},
      examples: [{$id: 'b.json', properties: {p: {type: 'string'}}}],
      properties: {x: p, z: {$ref: '#/examples/0'}, y: {...p}},
    }
    const output = await compile(schema as JSONSchema, 'Root', {cwd: folder, bannerComment: ''})
    expect(output).toContain('y?: string')
    rmSync(folder, {recursive: true})
  })
})
