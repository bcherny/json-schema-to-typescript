import {describe, expect, test} from 'bun:test'
import {compile, compileFiles, JSONSchema} from '../src'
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

  test('an anchor in a file that stands in for the definitions', async () => {
    const schema = {properties: {a: {$ref: '#here'}}, definitions: {$ref: 'definitions.json'}}
    expect(await members(schema as unknown as JSONSchema)).toEqual(['a?: Here;'])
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

  test('an anchor that several files have is the first one', async () => {
    const properties = {a: {$ref: '#inner'}, b: {$ref: 'besideRootRef.json'}, c: {$ref: 'composed.json'}}
    expect((await members({properties}))[0]).toBe('a?: Inner;')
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

  test('a $dynamicRef to itself says nothing', async () => {
    const schema = {properties: {a: {$dynamicAnchor: 'a', $dynamicRef: '#a'}}} as unknown as JSONSchema
    expect(await members(schema)).toEqual(['a?: unknown;'])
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

  test('one object used in two resources is relative to each', async () => {
    const shared = {$ref: '#/$defs/sku'}
    const schema = {
      $defs: {
        item: {$id: 'item', ...closed('Item'), properties: {sku: shared}, $defs: {sku: {const: 1}}},
        sku: {const: 2},
      },
      properties: {item: {$ref: 'item'}, sku: shared},
    }
    const output = await compile(schema as unknown as JSONSchema, 'Root', {bannerComment: ''})
    expect(output).toContain('type Sku = 2;')
    expect(output).toContain('interface Item {\n  sku?: 1;\n}')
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
    expect(output.match(/unknown\[\]/g)).toHaveLength(2)
  })

  test('dynamic references that lead to each other say nothing', async () => {
    const schema = {
      properties: {a: {$ref: '#/$defs/a'}},
      $defs: {a: {$dynamicAnchor: 'a', $dynamicRef: '#b'}, b: {$dynamicAnchor: 'b', $dynamicRef: '#a'}},
    }
    expect(await compile(schema as unknown as JSONSchema, 'Root')).toContain('type A = unknown;')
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

  test('dynamic references that lead to each other through an `allOf` say nothing', async () => {
    const schema = {
      properties: {a: {$ref: '#/$defs/a'}},
      $defs: {
        a: {$dynamicAnchor: 'a', allOf: [{$dynamicRef: '#b'}]},
        b: {$dynamicAnchor: 'b', allOf: [{$dynamicRef: '#a'}]},
      },
    }
    expect(await compile(schema as unknown as JSONSchema, 'Root')).toContain('type A = unknown;')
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
