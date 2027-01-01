import {describe, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {dirname, join} from 'path'
import {pathToFileURL} from 'url'
import {compile, compileFiles, JSONSchema, Options} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

const compiled = (schema: unknown, options: Partial<Options> = {}) =>
  compile(structuredClone(schema) as JSONSchema, 'Root', {bannerComment: '', additionalProperties: false, ...options})

/** The names of the types that are declared */
const declared = async (schema: unknown, options?: Partial<Options>) =>
  [...(await compiled(schema, options)).matchAll(/^export (?:interface|type) (\w+)/gm)].map(_ => _[1])

async function withFiles<T>(files: Record<string, unknown>, run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = mkdtempSync(join(tmpdir(), 'references-'))
  try {
    for (const [name, schema] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, name)), {recursive: true})
      writeFileSync(join(cwd, name), JSON.stringify(schema))
    }
    return await run(cwd)
  } finally {
    rmSync(cwd, {recursive: true})
  }
}

const object = (properties: object = {id: {type: 'string'}}) => ({type: 'object', properties})

/** The same schema with each `$ref: "#name"` by its path */
const byPath = (schema: unknown) =>
  JSON.parse(JSON.stringify(schema).replace(/"\$ref":"#(\w+)"/g, '"$ref":"#/$defs/$1"')) as object

suite('a $ref by name declares the types that one by path does', () => {
  const Base = {$anchor: 'Base', ...object()}
  const Strict = {$anchor: 'Strict', $ref: '#Base', additionalProperties: false}
  const Loose = {$anchor: 'Loose', $ref: '#Base', additionalProperties: {type: 'number'}}
  const properties = {s: {$ref: '#Strict'}, l: {$ref: '#Loose'}, b: {$ref: '#Base'}}

  test('definitions that adjust another one', async () => {
    const schema = {properties, $defs: {Base, Strict, Loose}}
    expect(await declared(schema, {additionalProperties: true})).toEqual(['Root', 'Strict', 'Loose', 'Base'])
    expect(await declared(byPath(schema), {additionalProperties: true})).toEqual(['Root', 'Strict', 'Loose', 'Base'])
  })

  test('definitions of another file that adjust another one', () =>
    withFiles({'f.json': {$defs: {Base, S: {$anchor: 'S', $ref: '#Base', additionalProperties: false}}}}, async cwd => {
      const options = {cwd, additionalProperties: true}
      expect(await declared({properties: {s: {$ref: 'f.json#S'}}}, options)).toEqual(['Root', 'S'])
    }))

  test('a root with an $id and a description of its own', async () => {
    const list = {$id: 'https://e.com/list', $anchor: 'list', description: 'A list', ...object()}
    const root = {$id: 'https://e.com/order-list', description: 'All orders', $defs: {list}}
    const output = await compiled({...root, $ref: 'https://e.com/list'})
    expect(output).toBe(await compiled({...root, $ref: '#/$defs/list'}))
    expect(output).toContain('/**\n * All orders\n */\nexport interface Root')
  })

  test('a definition that adjusts what the root is', async () => {
    const C = {$anchor: 'C', ...object({a: {$ref: '#A'}})}
    const A = {$anchor: 'A', $ref: '#C', additionalProperties: false}
    const schema = {$id: 'https://e.com/root', description: 'The root', $ref: '#C', $defs: {C, A}}
    const output = await compiled(schema, {additionalProperties: true})
    expect(output.match(/The root/g)).toHaveLength(1)
    expect(output).toContain('\nexport interface A {')
  })

  test('a root by path, to a definition with an $id and a # of its own', async () => {
    const Node = {$id: 'Node', ...object({next: {$ref: '#'}})}
    const schema = {$ref: '#/definitions/Node', definitions: {Node}}
    expect(await declared(schema)).toEqual(['Node'])
  })

  test('a file with a title and a description of its own', () => {
    const file = ($ref: string) => ({
      title: 'Foo',
      description: 'Foo text',
      $ref,
      $defs: {bar: {$anchor: 'bar', ...object()}},
    })
    return withFiles({'name.json': file('#bar'), 'path.json': file('#/$defs/bar')}, async cwd => {
      const output = await compiled({properties: {f: {$ref: 'name.json'}}}, {cwd})
      expect(output).toContain('/**\n * Foo text\n */\nexport interface Foo ')
      expect(output).toBe(await compiled({properties: {f: {$ref: 'path.json'}}}, {cwd}))
    })
  })

  test('a pointer that goes through one recursive $ref more than once', async () => {
    const node = {$anchor: 'node', ...object({next: {$ref: '#node'}, value: {type: 'string'}})}
    const pointer = '#/$defs/node/properties/next/properties/next/properties/value'
    expect(await compiled({properties: {v: {$ref: pointer}}, $defs: {node}})).toContain('  v?: string;')
    const loop = {$anchor: 'loop', $ref: '#/$defs/loop/properties/x'}
    await expect(compiled({properties: {v: {$ref: '#/$defs/loop/properties/x'}}, $defs: {loop}})).rejects.toThrow()
  })

  test('a chain of 120', async () => {
    const chain = [...Array(120).keys()].map(i => [`d${i}`, {$anchor: `d${i}`, $ref: `#d${i + 1}`, minProperties: i}])
    const $defs = {...Object.fromEntries(chain), d120: {$anchor: 'd120', ...object()}}
    const schema = {properties: {a: {$ref: '#d0'}}, $defs}
    expect(await compiled(schema)).toContain('  id?: string;')
  })
})

suite('options and references by name', () => {
  test('externalReferenceResolution: root', () => {
    // (relative to the working directory, not to `sub/a.json`)
    const file = 'test/resources/References/shared/names.json'
    return withFiles({'sub/a.json': {title: 'A', ...object({t: {$ref: `${file}#t`}})}}, async cwd => {
      const $refOptions = {dereference: {externalReferenceResolution: 'root' as const}}
      const schema = {properties: {a: {$ref: join(cwd, 'sub/a.json')}}}
      expect(await declared(schema, {cwd, $refOptions})).toEqual(['Root', 'A', 'T', 'V'])
    })
  })

  test('declareExternallyReferenced: false, for a type that a $dynamicRef makes another one here', () => {
    const list = {title: 'List', type: 'array', items: {$dynamicRef: '#T'}, $defs: {T: {$dynamicAnchor: 'T'}}}
    return withFiles({'list.json': list, 'plain.json': {title: 'Plain', ...object()}}, async cwd => {
      const schema = {
        properties: {l: {$ref: 'list.json'}, p: {$ref: 'plain.json'}},
        $defs: {T: {$dynamicAnchor: 'T', type: 'string'}},
      }
      const names = await declared(schema, {cwd, declareExternallyReferenced: false})
      expect(names).toContain('List')
      expect(names).not.toContain('Plain')
    })
  })

  test('declareExternallyReferenced: false, for a $ref with the type of its target beside it', () =>
    withFiles({'g.json': {title: 'G', ...object()}}, async cwd => {
      const properties = {a: {$ref: '#A'}, b: {$ref: '#A', type: 'object'}, g: {$ref: 'g.json'}}
      const schema = {properties, definitions: {A: {$id: '#A', ...object()}}}
      expect(await declared(schema, {cwd, declareExternallyReferenced: false})).toEqual(['Root', 'A'])
    }))

  test('compileFiles, where a file outside of the set is between two that are in it', () => {
    const node = {$dynamicAnchor: 'node', type: 'object'}
    const tree = {...node, title: 'Tree', properties: {kids: {type: 'array', items: {$dynamicRef: '#node'}}}}
    const files = {
      'forest.json': {...node, title: 'Forest', properties: {t: {$ref: 'mid.json'}}},
      'mid.json': {title: 'Mid', type: 'object', properties: {t: {$ref: 'tree.json'}}},
      'tree.json': tree,
    }
    return withFiles(files, async cwd => {
      const set = ['forest', 'tree'].map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
      const [forest, output] = await compileFiles(set, {cwd})
      expect(output).toContain('kids?: unknown[];')
      expect(forest).toContain('import type {Tree} from "./tree.js"')
    })
  })

  test('compileFiles, for two files with one $dynamicAnchor that refer to each other', () => {
    const node = {$dynamicAnchor: 'node', type: 'object'}
    const kids = {type: 'array', items: {$dynamicRef: '#node'}}
    const files = {
      'a.json': {...node, title: 'A', properties: {tag: {type: 'string'}, b: {$ref: 'b.json'}}},
      'b.json': {...node, title: 'B', properties: {kids, origin: {$ref: 'a.json'}}},
    }
    return withFiles(files, async cwd => {
      const set = ['a', 'b'].map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
      const [, b] = await compileFiles(set, {cwd})
      expect(b).toContain('kids?: unknown[];')
    })
  })

  test('circular: false', async () => {
    const $refOptions = {dereference: {circular: false}}
    const n = {$id: 'Node', ...object({next: {$ref: '#'}})}
    await expect(compiled({properties: {n}}, {$refOptions})).rejects.toThrow(
      'Circular $ref at #/properties/n/properties/next, and $refOptions.dereference.circular is off',
    )
    const flat = {
      $ref: '#a',
      $defs: {a: {$anchor: 'a', ...object({b: {$ref: '#b'}})}, b: {$anchor: 'b', type: 'string'}},
    }
    expect(await compiled(flat, {$refOptions})).toContain('b?: ')
  })

  test('a resolver that gives the same object more than once', async () => {
    const $defs = {
      A: {$anchor: 'A', ...object({b: {$ref: '#B'}})},
      B: {$anchor: 'B', ...object()},
      C: {$anchor: 'C', type: 'string'},
    }
    const read = () => ({$defs}) as unknown as string
    const $refOptions = {resolve: {file: {order: 1, canRead: true, read}}}
    await compiled({properties: {c: {$ref: 'defs.json#/$defs/C'}}}, {$refOptions})
    expect(await compiled({properties: {a: {$ref: 'defs.json#/$defs/A'}}}, {$refOptions})).toContain('  b?: B;')
  })

  test('a resolver that gives objects with a part in common, or one with a name for two files', async () => {
    const Address = {title: 'Address', ...object()}
    const named = {$defs: {foo: {$anchor: 'foo', title: 'Foo', type: 'string'}}}
    const files: Record<string, object> = {
      'user.json': object({address: Address}),
      'order.json': object({shipTo: Address}),
      'one.json': named,
      'two.json': named,
    }
    const read = ({url}: {url: string}) => files[url.split('/').pop()!] as unknown as string
    const $refOptions = {resolve: {file: {order: 1, canRead: true, read}}}
    const parts = {properties: {u: {$ref: 'user.json'}, o: {$ref: 'order.json'}}}
    expect(await declared(parts, {$refOptions})).toEqual(['Root', 'User', 'Address', 'Order'])
    const names = {properties: {a: {$ref: 'one.json#foo'}, b: {$ref: 'two.json#foo'}}}
    expect(await compiled(names, {$refOptions})).toContain('  a?: Foo;\n  b?: Foo;\n')
  })

  test('a resolver that gives two files with the same definitions', async () => {
    const definitions = {money: {$id: '#money', $ref: '#/definitions/num'}, num: {type: 'number'}}
    const read = () => ({definitions, ...object({m: {$ref: '#money'}})}) as unknown as string
    const $refOptions = {resolve: {file: {order: 1, canRead: true, read}}}
    const output = await compiled({properties: {x: {$ref: 'x.json'}, y: {$ref: 'y.json'}}}, {$refOptions})
    expect(output.match(/  m\?: Money;/g)).toHaveLength(2)
  })

  test('names of definitions that need escaping in a pointer', async () => {
    const definitions = {'acme/User': object(), 'corp/User': object(), 'a~b': object(), Team: {$id: '#Team'}}
    const properties = {
      a: {$ref: '#/definitions/acme~1User'},
      c: {$ref: '#/definitions/corp~1User'},
      t: {$ref: '#/definitions/a~0b'},
    }
    const names = await declared({properties, definitions})
    const withTeam = await declared({properties: {...properties, z: {$ref: '#Team'}}, definitions})
    expect(withTeam.sort()).toEqual(names.sort())
  })

  test('a draft 7 definition with an $id beside a $ref keeps its name', async () => {
    const definitions = {Zip: {$id: '#Zip', $ref: '#/definitions/Text'}, Text: object()}
    expect(await declared({properties: {z: {$ref: '#/definitions/Zip'}}, definitions})).toEqual(['Root', 'Zip', 'Text'])
  })

  test('a const that looks like a pointer to what another keyword is beside', () => {
    const P = {const: {$ref: '#/definitions/Q/properties/z'}}
    const definitions = {Q: {$ref: '#/definitions/R', properties: {z: {type: 'string'}}}, R: object()}
    const files = {'b.json': {...object({p: {$ref: '#/x-defs/P'}, a: {$ref: 'c.json#A'}}), definitions, 'x-defs': {P}}}
    return withFiles({...files, 'c.json': {$defs: {A: {$anchor: 'A', ...object()}}}}, async cwd => {
      expect(await compiled({properties: {b: {$ref: 'b.json'}}}, {cwd})).toContain(
        '{$ref: "#/definitions/Q/properties/z"}',
      )
    })
  })

  test('declareExternallyReferenced: false, for a resolver that gives the same object for two files', async () => {
    const shared = {title: 'Shared', ...object()} as unknown as string
    const $refOptions = {resolve: {file: {order: 1, canRead: true, read: () => shared}}}
    const schema = {properties: {a: {$ref: 'x.json'}, b: {$ref: 'y.json'}}}
    const output = await compiled(schema, {$refOptions, declareExternallyReferenced: false})
    expect(output).toContain('  a?: Shared;\n  b?: Shared;\n')
  })

  test('a schema that refers to its own file, or to one that refers back', () => {
    const order = {
      title: 'Order',
      ...object({
        shipTo: {$ref: '#address'},
        first: {$ref: 'order.json#/definitions/line'},
        by: {$ref: 'customer.json'},
      }),
      definitions: {address: {$id: '#address', ...object()}, line: object()},
    }
    const files = {'order.json': order, 'customer.json': {title: 'Customer', ...object({last: {$ref: 'order.json'}})}}
    return withFiles(files, async cwd => {
      expect(await declared(order, {cwd: `${cwd}/`})).toEqual(['Order', 'Address', 'Line', 'Customer'])
      const own = await declared(order, {cwd: `${cwd}/`, declareExternallyReferenced: false})
      expect(own).toEqual(['Order', 'Address', 'Line'])
    })
  })

  test('a $ref to a file that leads on to something that is no schema', () =>
    withFiles({'b.json': {$ref: '#/title', title: 'x'}}, async cwd => {
      const schema = {properties: {a: {$ref: '#q'}, b: {$ref: 'b.json'}}, definitions: {q: {$id: '#q', ...object()}}}
      await expect(compiled(schema, {cwd})).rejects.toThrow('resolves to the string "x"')
    }))

  test('a parser that gives the same object more than once', async () => {
    const B = {title: 'Outer', type: 'string'}
    const A = {$id: 'https://e.com/A', ...object({b: {$ref: '#/$defs/B'}})}
    const document = {$defs: {A, B, C: {type: 'string'}}}
    const parse = {json: {order: 1, canRead: true, parse: () => document}}
    await withFiles({'f.json': {}}, async cwd => {
      const options = {cwd, $refOptions: {parse}}
      await compiled({properties: {c: {$ref: 'f.json#/$defs/C'}}}, options)
      expect(await compiled({properties: {a: {$ref: 'f.json#/$defs/A'}}}, options)).toContain('  b?: Outer;')
    })
  })

  test('a resolver that gives the same object for two files', async () => {
    const shared = {title: 'S', ...object()}
    const $refOptions = {resolve: {file: {order: 1, canRead: true, read: () => shared as unknown as string}}}
    const schema = {properties: {a: {$ref: 'x.json'}, b: {$ref: 'y.json'}}}
    expect(await declared(schema, {$refOptions})).toEqual(['Root', 'S'])
  })
})

// https://json-schema.org/draft/2020-12/json-schema-core#section-9.4.2
suite('a $ref in the value of a const is no reference', () => {
  const $defs = {a: {$anchor: 'a', title: 'A', type: 'string'}}
  const literal = async (value: unknown, more: object = {}) =>
    (await compiled({properties: {v: {const: value}, a: {$ref: '#a'}}, $defs: {...$defs, ...more}}))
      .replace(/\s+/g, ' ')
      .match(/ v\?: (.*?);? a\?: A;/)?.[1]

  test('by name, by path, or dynamic', async () => {
    expect(await literal({$ref: '#a'})).toBe('{$ref: "#a"}')
    expect(await literal({$ref: '#/$defs/a'})).toBe('{$ref: "#/$defs/a"}')
    expect(await literal({$dynamicRef: '#a'})).toBe('{$dynamicRef: "#a"}')
  })

  test('in a schema that only a name leads to, or that is under a custom keyword', async () => {
    for (const value of [{$ref: '#a'}, {$ref: '#/$defs/a'}, {$dynamicRef: '#a'}]) {
      const [[key, ref]] = Object.entries(value)
      const schema = {
        properties: {n: {$ref: '#named'}, c: {$ref: '#/custom/c'}, a: {$ref: '#a'}},
        custom: {c: {title: 'C', type: 'object', properties: {k: {const: value}}}},
        $defs: {...$defs, named: {$anchor: 'named', title: 'N', type: 'object', properties: {k: {const: value}}}},
      }
      const output = await compiled(schema)
      expect(output.split(`  k?: {${key}: "${ref}"};`)).toHaveLength(3)
      expect(output).toContain('  a?: A;')
    }
  })

  test('in a file that a name leads to', () =>
    withFiles(
      {
        'f.json': {
          $defs: {
            n: {
              $anchor: 'n',
              title: 'N',
              type: 'object',
              properties: {k: {const: {$ref: '#/$defs/x'}}, x: {$ref: '#x'}},
            },
            x: {$anchor: 'x', title: 'X', type: 'string'},
          },
        },
      },
      async cwd => {
        const output = await compiled({properties: {n: {$ref: 'f.json#n'}}}, {cwd})
        expect(output).toContain('  k?: {$ref: "#/$defs/x"};')
        expect(output).toContain('  x?: X;')
      },
    ))

  test('but it is one in a schema that is kept under examples', async () => {
    const examples = [{title: 'E', type: 'object', properties: {a: {$ref: '#a'}, p: {$ref: '#/$defs/a'}}}]
    const output = await compiled({properties: {e: {$ref: '#/examples/0'}}, examples, $defs})
    expect(output).toContain('  a?: A;\n  p?: A;\n')
  })
})

suite('a root that is a $ref to one of its definitions', () => {
  const foo = (...$id: Array<object>) => Object.assign({}, ...$id, object({n: {$ref: '#/definitions/Foo'}})) as object

  test('leaves the definition its own name', async () => {
    const schema = {$id: 'https://e.com/x', $ref: '#/definitions/Foo', definitions: {Foo: foo()}}
    expect(await declared(schema)).toEqual(['Root', 'Foo'])
    const Foo = {$anchor: 'Foo', ...object({n: {$ref: '#Foo'}})}
    expect(await declared({$id: 'https://e.com/x', $ref: '#Foo', $defs: {Foo}})).toEqual(['Root', 'Foo'])
  })

  test('is what other files import, and so is the definition', () => {
    const files = {
      'path.json': {$id: 'https://e.com/path.json', $ref: '#/definitions/Foo', definitions: {Foo: foo()}},
      'name.json': {$id: 'https://e.com/name.json', $ref: '#foo', definitions: {Foo: foo({$id: '#foo'})}},
      'same.json': {$ref: '#/definitions/Foo', definitions: {Foo: {$id: 'Same', ...object({n: {$ref: '#'}})}}},
      'user.json': {
        title: 'User',
        type: 'object',
        properties: Object.fromEntries(
          ['path', 'name', 'same'].flatMap(_ => [
            [_, {$ref: `${_}.json`}],
            [`${_}Foo`, {$ref: `${_}.json#/definitions/Foo`}],
          ]),
        ),
      },
    }
    return withFiles(files, async cwd => {
      const set = Object.keys(files).map(_ => ({filename: _, outputPath: _.replace('.json', '.d.ts')}))
      const outputs = await compileFiles(set, {cwd, bannerComment: ''})
      const [path, name, same, user] = outputs.map(_ => [..._.matchAll(/^export interface (\w+)/gm)].map(_ => _[1]))
      expect({path, name, same, user}).toEqual({
        path: ['Path', 'Foo'],
        name: ['Name', 'Foo'],
        same: ['Same'],
        user: ['User'],
      })
    })
  })
})

suite('a definition that is another one by another name', () => {
  test('is an alias of it, with an $anchor or an $id as well', async () => {
    const e = {title: 'Entry', ...object({x: {type: 'string'}})}
    const properties = {c: {$ref: '#c'}, e: {$ref: '#e'}}
    const c = {$id: '#c', $ref: '#e', description: 'An alias'}
    const output = await compiled({properties, definitions: {c, e: {$id: '#e', ...e}}})
    expect(output).toContain('/**\n * An alias\n */\nexport type C = Entry;')
    expect(output.match(/interface Entry/g)).toHaveLength(1)

    for (const A of [
      {$anchor: 'A', $ref: '#/$defs/E'},
      {$dynamicAnchor: 'A', $ref: '#/$defs/E'},
    ]) {
      const q = {$ref: '#A', additionalProperties: false}
      expect(await compiled({properties: {q}, $defs: {A, E: object()}}, {additionalProperties: true})).toMatch(
        /interface \w+ \{\n {2}id\?: string;\n\}/,
      )
    }
  })

  test('is read as a schema under a key that is no keyword, if a pointer leads there', async () => {
    const Foo = {$dynamicAnchor: 'n', title: 'Foo', $id: 'Foo', ...object({x: {$dynamicRef: '#n'}})}
    const schema = {properties: {a: {$ref: '#/$defs/g/Foo'}, b: {$ref: 'Foo'}}, $defs: {g: {Foo}}}
    expect(await declared(schema, {unreachableDefinitions: false})).toEqual(['Root', 'Foo'])
    expect(await compiled(schema)).toContain('  x?: Foo;')
  })
})

suite('unusual documents', () => {
  test('a file that is a map with a schema called $ref', () =>
    withFiles({'props.json': {$ref: {type: 'string'}, name: {$id: 'Name', type: 'string'}}}, async cwd => {
      const properties = {a: {$ref: 'props.json#/name'}, b: {$ref: 'props.json#/$ref'}}
      expect(await compiled({properties}, {cwd})).toContain('  a?: Name;\n  b?: string;\n')
    }))

  test('a definition with an $id beside a $ref keeps its name if it adjusts the other one', async () => {
    const definitions = {
      Base: {$id: '#Base', ...object({x: {type: 'number'}})},
      Closed: {$id: '#Closed', $ref: '#/definitions/Base', additionalProperties: false},
    }
    const properties = {a: {$ref: '#/definitions/Closed'}, b: {$ref: '#/definitions/Base'}}
    for (const _ of [properties, {a: {$ref: '#Closed'}, b: {$ref: '#Base'}}]) {
      expect(await compiled({properties: _, definitions}, {additionalProperties: true})).toContain(
        '  a?: Closed;\n  b?: Base;\n',
      )
    }
  })

  test('recursive schemas that are combined in many ways are not written out over and over', async () => {
    const ref = (name: string, more: object = {}) => ({$ref: `#${name}`, ...more})
    const all = (properties: object, more: object = {}) => ({properties, ...more})
    const $defs = {
      N0: {$anchor: 'N0', ...all({x: ref('N3'), y: ref('N1')})},
      N1: {$anchor: 'N1', ...all({x: ref('N2')}, {additionalProperties: ref('N4')})},
      N2: {
        $anchor: 'N2',
        ...all({x: all({y: ref('N3')}), y: all({x: ref('N0')}, {additionalProperties: ref('N3')})}),
      },
      N3: {
        $anchor: 'N3',
        ...all(
          {x: all({x: all({x: ref('N1'), y: ref('N0')})}, {additionalProperties: ref('N0')})},
          {additionalProperties: ref('N1')},
        ),
      },
      N4: {
        $anchor: 'N4',
        ...all({x: ref('N1', {additionalProperties: all({x: {}, y: ref('N2')})}), y: all({x: ref('N0')})}),
      },
    }
    const schema = {properties: {x: ref('N4')}, $defs}
    for (const _ of [schema, byPath(schema)]) {
      expect((await compiled(_, {additionalProperties: true})).length).toBeLessThan(50_000)
    }
  })

  test('something small that is used often is written out each time', async () => {
    const shared = object(Object.fromEntries([...Array(10)].map((_, i) => [`p${i}`, {type: 'string'}])))
    const properties = Object.fromEntries([...Array(100)].map((_, i) => [`b${i}`, shared]))
    expect(await declared({properties})).toEqual(['Root'])
  })

  test('a root with a $ref that leads to nothing but itself', () => {
    const root = {$ref: '#a', $defs: {a: {$anchor: 'a', $ref: '#b'}, b: {$anchor: 'b', $ref: '#a'}}}
    for (const _ of [root, byPath(root), {$anchor: 'a', $ref: '#a'}]) {
      expect(compiled(_)).rejects.toThrow('Failed to resolve $ref')
    }
  })

  test('a union that matches anything, in recursive schemas', async () => {
    const D = object({u: {anyOf: [{}, {$ref: '#/$defs/Other'}]}})
    const Other = object({x: {anyOf: [{$ref: '#/$defs/D'}, {type: 'null'}]}})
    const output = await compiled({properties: {d: {$ref: '#/$defs/D'}}, $defs: {D, Other}})
    expect(output).toContain('  u?: unknown;\n')
  })

  test('a definition that adjusts another by path, and is referred to by name and by path', async () => {
    const definitions = {
      base: object(),
      named: {$id: '#named', title: 'Named', $ref: '#/definitions/base', additionalProperties: false},
    }
    const by = [{$ref: '#named'}, {$ref: '#/definitions/named'}]
    for (const [a, b] of [by, [...by].reverse()]) {
      const options = {additionalProperties: true, unreachableDefinitions: false}
      expect(await declared({properties: {a, b}, definitions}, options)).toEqual(['Root', 'Named'])
      await withFiles({'f.json': {definitions}}, async cwd => {
        const properties = {a: {$ref: `f.json${a.$ref}`}, b: {$ref: `f.json${b.$ref}`}}
        expect(await declared({properties}, {...options, cwd})).toEqual(['Root', 'Named'])
      })
    }
  })

  test('a definition that adjusts a recursive one', async () => {
    const Node = object({child: {$ref: '#/$defs/Node'}})
    const Strict = {$anchor: 'Strict', $ref: '#/$defs/Node', additionalProperties: false}
    const schema = {properties: {n: {$ref: '#/$defs/Node'}, q: {$ref: '#Strict'}}, $defs: {Node, Strict}}
    const output = await compiled(schema, {additionalProperties: true})
    expect(output).toContain('  n?: Node;\n  q?: Strict;\n')
    expect(output).toContain('export interface Strict {\n  child?: Node;\n}')
    await withFiles({'f.json': schema}, async cwd => {
      const properties = {a: {$ref: 'f.json#Strict'}, b: {$ref: 'f.json#/$defs/Strict'}}
      expect(await compiled({properties}, {cwd})).toContain('  a?: Strict;\n  b?: Strict;\n')
    })
  })

  test('a keyword with a reference in it, beside one to a schema that has another one there', async () => {
    const $defs = {
      Base: {...object(), additionalProperties: {$ref: '#/$defs/Cat'}},
      Cat: {...object({meow: {type: 'string'}}), required: ['meow']},
      Dog: {$anchor: 'Dog', ...object({bark: {type: 'string'}})},
    }
    const schema = {properties: {a: {$ref: '#/$defs/Base', additionalProperties: {$ref: '#Dog'}}}, $defs}
    const options = {unreachableDefinitions: false}
    const output = await compiled(schema, options)
    expect(output).toContain('export interface Dog {\n  bark?: string;\n}')
    expect(output).not.toContain('meow')
    expect(output).toBe(await compiled(byPath(schema), options))
  })

  test('a name in a file with a $ref to another file as its root', () => {
    const files = {
      'order.json': {$ref: 'base.json', $defs: {item: {$anchor: 'item', ...object({ship: {$ref: 'address.json'}})}}},
      'base.json': {title: 'Base', ...object(), $defs: {item: {type: 'string'}}},
      'address.json': {title: 'Address', ...object()},
    }
    return withFiles(files, async cwd => {
      const output = await compiled({properties: {a: {$ref: 'order.json#item'}}}, {cwd})
      expect(output).toContain('  ship?: Address;\n')
    })
  })

  test('a schema that has itself in its allOf, beside a name', async () => {
    const node = {allOf: [{$ref: '#/definitions/node'}, object({next: {$ref: '#/definitions/node'}})]}
    const a = {anyOf: [{$ref: '#/definitions/b'}, {type: 'string'}]}
    const b = {anyOf: [{$ref: '#/definitions/a'}, {type: 'number'}]}
    const properties = {n: {$ref: '#/definitions/node'}, a: {$ref: '#/definitions/a'}}
    const definitions = {node, a, b, sort: {type: 'string'}}
    const output = await compiled({properties, definitions})
    const named = {...definitions, sort: {$id: '#sort', type: 'string'}}
    const withName = await compiled({properties: {...properties, s: {$ref: '#sort'}}, definitions: named})
    expect(withName.replace('  s?: Sort;\n', '')).toBe(output)
  })

  test('files with one $dynamicAnchor that differ only in where a $ref leads', () => {
    const file = (name: string) => ({
      $dynamicAnchor: 'node',
      ...object({value: {$ref: `#/$defs/${name}`}, child: {$dynamicRef: '#node'}}),
      $defs: {str: {type: 'string'}, num: {type: 'number'}},
    })
    return withFiles({'a.json': file('str'), 'b.json': file('num')}, async cwd => {
      const output = await compiled({properties: {a: {$ref: 'a.json'}, b: {$ref: 'b.json'}}}, {cwd})
      expect(output).toContain('interface A {\n  value?: Str;\n  child?: A;\n}')
      expect(output).toContain('interface B {\n  value?: Num;\n  child?: B;\n}')
    })
  })

  test('dates, as YAML has them', async () => {
    const date = (year: number) => ({$ref: '#d', const: new Date(`${year}-01-01`)})
    const output = await compile(
      {properties: {a: date(2020), b: date(2021)}, definitions: {d: {$id: '#d'}}} as unknown as JSONSchema,
      'Root',
    )
    expect(output).toContain('2020-01-01')
    expect(output).toContain('2021-01-01')
  })

  test('pointers that go through a name in another file', () => {
    const foo = {$anchor: 'foo', ...object({y: {title: 'Y', type: 'string'}})}
    const files = {
      'd1.json': {$defs: {foo}},
      'c.json': {definitions: {x: {$ref: 'd1.json#foo'}, w: {$ref: 'root.json'}}},
      'root.json': {$ref: '#foo', $defs: {foo}},
      'b.json': {definitions: {x: {$ref: '#/definitions/z', description: 'd'}, z: {$ref: '#foo'}, foo}},
    }
    return withFiles(files, async cwd => {
      for (const $ref of [
        '#/$defs/x/properties/y',
        'c.json#/definitions/x/properties/y',
        'c.json#/definitions/w/properties/y',
        'b.json#/definitions/x/properties/y',
      ]) {
        const schema = {properties: {a: {$ref}}, $defs: {x: {$ref: 'd1.json#foo'}}}
        expect(await compiled(schema, {cwd})).toContain('   * Y\n   */\n  a?: string;\n')
      }
    })
  })

  test('a draft 4 id in a schema with a property called $id', async () => {
    const definitions = {foo: {id: '#foo', type: 'string'}, item: {id: 'item', type: 'number'}}
    const properties = {$id: {type: 'string', default: {$anchor: 1}}, a: {$ref: '#foo'}, b: {$ref: 'item'}}
    expect(await compiled({properties, definitions})).toContain('  a?: Foo;\n  b?: Item;\n')
  })

  test('a sibling that is the same as in the target, and refers to one thing many times over', () => {
    const $defs = Object.fromEntries(
      [...Array(40)].map((_, i) => [
        `d${i}`,
        i < 39 ? object({a: {$ref: `#/$defs/d${i + 1}`}, b: {$ref: `#/$defs/d${i + 1}`}}) : {type: 'string'},
      ]),
    )
    const thing = {$anchor: 'thing', type: 'object', additionalProperties: {$ref: 'qa.json#/$defs/d0'}}
    return withFiles({'qa.json': {$defs}, 'qb.json': {$defs: {thing}}}, async cwd => {
      const properties = {x: {$ref: 'qb.json#thing', additionalProperties: {$ref: '#/$defs/d0'}}}
      expect(await compiled({properties, $defs}, {cwd})).toContain('  x?: ')
    })
  }, 20_000)

  const recursive = {$dynamicAnchor: 'node', ...object({child: {$dynamicRef: '#node'}})}

  test('schemas under a custom keyword, by a URI or a $dynamicRef', async () => {
    const $id = 'https://e.com/r'
    const Self = {$id: 'T', ...object({w: {$ref: 'T'}})}
    for (const ref of ['#/x-types/', `${$id}#/x-types/`, 'r#/x-types/']) {
      for (const keyword of ['$ref', '$dynamicRef']) {
        const properties = {a: {[keyword]: `${ref}Tree`}, b: {[keyword]: `${ref}Self`}}
        const output = await compiled({$id, properties, $defs: {}, 'x-types': {Tree: recursive, Self}})
        expect(output).toContain('  a?: Tree;\n  b?: T;\n')
        expect(output).toContain('  child?: Tree;\n')
        expect(output).toContain('  w?: T;\n')
      }
    }
  })

  test('schemas under a custom keyword of one with an $id, which refer to each other', async () => {
    const shared = {Foo: object({bar: {$ref: '#/shared/Bar'}}), Bar: {type: 'string'}}
    const Item = {$id: 'item.json', ...object({x: {$ref: '#/shared/Foo'}}), shared}
    const output = await compiled({properties: {a: {$ref: 'item.json'}}, $defs: {Item}})
    expect(output).toContain('  x?: Foo;\n')
    expect(output).toContain('  bar?: string;\n')
  })

  test('a file that is a map of schemas, or of groups of them', () => {
    const Self = {$id: 'Self', ...object({w: {$ref: 'Self'}})}
    return withFiles({'types.json': {Tree: recursive, more: {Self}}}, async cwd => {
      const properties = {t: {$ref: 'types.json#/Tree'}, s: {$ref: 'types.json#/more/Self'}}
      const output = await compiled({properties}, {cwd})
      expect(output).toContain('  t?: Tree;\n  s?: Self;\n')
      expect(output).toContain('  child?: Tree;\n')
      expect(output).toContain('  w?: Self;\n')
    })
  })
})

// With `json-schema-ref-parser`, whether these made a copy of the target depended on its version and on which `$ref` came first
suite('a $ref with a type beside it', () => {
  const text = {type: 'string'}
  const to = (name: string) => ({$ref: `#/definitions/${name}`})

  test('in schemas that lead back to themselves', async () => {
    const t = {
      type: ['object', 'null'],
      properties: {x: to('t'), kid: {...to('t'), additionalProperties: text}},
      additionalProperties: to('leaf'),
    }
    expect(await compiled({properties: {t: to('t')}, definitions: {leaf: text, t}})).toContain('  x?: T;\n')
  })

  test('adjusts what an alias leads to', async () => {
    const definitions = {
      list: {type: 'array', items: text},
      alias: {...to('list'), type: 'array', description: 'x'},
      some: {...to('alias'), type: 'array', minItems: 1},
      maybe: {...to('list'), type: ['array', 'null'], readOnly: true},
    }
    const output = await compiled(
      {properties: {some: to('some'), maybe: to('maybe')}, definitions},
      {readonlyKeyword: true},
    )
    expect(output).toContain('export type Some = [string, ...string[]];')
    expect(output).toContain('export type Maybe = readonly string[] | null;')
  })

  test('gives the same type in whatever order the definitions are', async () => {
    const person = {type: ['object', 'null'], properties: {name: text}}
    const user = {...to('person'), properties: {email: text}}
    const admin = {...to('user'), type: ['object', 'null']}
    const properties = {a: to('admin')}
    const one = await compiled({properties, definitions: {person, user, admin}})
    expect(await compiled({properties, definitions: {admin, user, person}})).toBe(one)
  })
})

test('a path from another file into an OpenAPI document, to a $ref by name', () => {
  const schema = {type: 'array', items: {$ref: '#Pet'}}
  const Pet = {$anchor: 'Pet', ...object({owner: {$ref: '#/components/schemas/Owner'}, friend: {$ref: '#Pet'}})}
  const api = {
    openapi: '3.1.0',
    paths: {'/pets': {get: {responses: {200: {content: {'application/json': {schema}}}}}}},
    components: {schemas: {Pet, Owner: object({name: {type: 'string'}})}},
  }
  return withFiles({'api.json': api}, async cwd => {
    const $ref = 'api.json#/paths/~1pets/get/responses/200/content/application~1json/schema'
    const output = await compiled({properties: {pets: {$ref}}}, {cwd})
    expect(output).toContain('= Pet[];')
    expect(output).toContain('interface Pet {\n  owner?: Owner;\n  friend?: Pet;\n}')
  })
})

suite('found in review', () => {
  const definitions = {yes: true, E: {const: {a: 1}}, A: object({b: {$ref: '#/definitions/B'}}), B: object()}

  test('aliases with an $id that lead to each other by path do not take forever', async () => {
    const alias = (i: number, to: number) => ({$id: `https://e.com/C${i}`, $ref: `#/$defs/C${to}`})
    const aliases = Object.fromEntries([...Array(12).keys()].map(i => [`C${i}`, alias(i, i + 1)]))
    const properties = {q: {$ref: '#/$defs/C0'}}
    expect(await compiled({properties, $defs: {...aliases, C12: object()}})).toContain('  id?: string;')
    await expect(compiled({properties, $defs: {...aliases, C12: alias(12, 0)}})).rejects.toThrow('$ref')
  })

  test('what a schema with an $id under a custom keyword refers to', async () => {
    const Pet = {
      $id: 'https://x.com/pet',
      ...object({kind: {$ref: '#/$defs/Kind'}, self: {$ref: '#'}}),
      $defs: {Kind: {enum: ['cat']}},
    }
    const rest = {properties: {p: {$ref: '#/components/schemas/Pet'}}, components: {schemas: {Pet}}}
    for (const $defs of [{}, {Kind: {enum: ['root']}}]) {
      const output = await compiled({$schema: 'https://json-schema.org/draft/2020-12/schema', ...rest, $defs})
      expect(output).toMatch(/interface (\w*Pet) \{\n  kind\?: "cat";\n  self\?: \1;/)
    }
  })

  test('an object keyword beside a $ref adds to all levels of the target', async () => {
    const A = {type: 'object', additionalProperties: {...object({x: {type: 'string'}}), required: ['x']}}
    const p = {$ref: '#/definitions/A', additionalProperties: {properties: {y: {type: 'number'}}}}
    expect(await compiled({properties: {p}, definitions: {A}})).toMatch(/x: string;\n +y\?: number;/)
  })

  test('a root that is a boolean by its $ref, with definitions', async () => {
    const schema = {$ref: '#/definitions/yes', definitions}
    for (const declareExternallyReferenced of [true, false]) {
      const output = await compiled(schema, {unreachableDefinitions: true, declareExternallyReferenced})
      expect(output).toContain('export type Root = unknown;')
      expect(output).toContain('  b?: B;')
      expect(output).not.toContain('json-schema-to-typescript')
    }
  })

  test('a $ref in an object that a class made', async () => {
    class Schema {
      constructor(keywords: object) {
        Object.assign(this, keywords)
      }
    }
    for (const properties of [{p: new Schema({$ref: '#/definitions/B'})}, new Schema({p: {$ref: '#/definitions/B'}})]) {
      expect(await compile({properties, definitions} as unknown as JSONSchema, 'Root', {bannerComment: ''})).toContain(
        '  p?: B;',
      )
    }
  })

  test('files with a % in their names, and a cwd that is a URL', () =>
    withFiles({'100%.json': {title: 'All', ...object()}}, async cwd => {
      const schema = {properties: {a: {$ref: '100%.json'}}}
      expect(await compiled(schema, {cwd})).toContain('  a?: All;')
      expect(await compiled(schema, {cwd: pathToFileURL(cwd).href})).toContain('  a?: All;')
      await expect(compiled({properties: {a: {$ref: '//server/x.json'}}}, {cwd})).rejects.toThrow('Unable to read')
    }))

  test('compileFiles without external references, and with a $ref that leads nowhere', () => {
    const files = {
      'one.json': {$dynamicAnchor: 'n', title: 'One', ...object({n: {$dynamicRef: '#n'}})},
      'two.json': {title: 'Two', ...object()},
      'bad.json': object({a: {$ref: '#/definitions/Nope'}}),
    }
    return withFiles(files, async cwd => {
      const set = (...names: string[]) => names.map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
      const [one] = await compileFiles(set('one', 'two'), {cwd, $refOptions: {resolve: {external: false}}})
      expect(one).toContain('  n?: One;')
      await expect(compileFiles(set('two', 'bad'), {cwd})).rejects.toThrow(/Nope[^]*bad\.json:1:44/)
    })
  })

  test('names of schemas under custom keywords', async () => {
    const refersTo = (Address: object, $ref: string) =>
      compiled({properties: {a: {$ref}}, components: {schemas: {Address: {...Address, title: 'Address', ...object()}}}})
    const both = {$id: 'address.json', $anchor: 'addr', $dynamicAnchor: 'dyn'}
    for (const [names, $ref] of [
      [{$id: 'schemas/address.json'}, 'schemas/address.json'],
      [both, 'address.json'],
      [both, '#addr'],
      [both, '#dyn'],
    ] as const) {
      expect(await refersTo(names, $ref)).toContain('  a?: Address;')
    }
    const owner = {$id: 'schemas/owner', title: 'Owner', ...object()}
    const pet = {$id: 'schemas/pet', ...object({o: {$ref: 'owner'}})}
    expect(await compiled({properties: {p: {$ref: 'schemas/pet'}}, components: {pet, owner}})).toContain('o?: Owner;')
  })

  test('a $dynamicRef in a schema with an $id that only a path into it leads to', async () => {
    const y = {title: 'Y', $dynamicAnchor: 'T', ...object({kids: {$dynamicRef: '#T'}})}
    const components = {X: {$id: 'x.json', ...object({y})}}
    expect(await compiled({properties: {a: {$ref: '#/components/X/properties/y'}}, components})).toContain('kids?: Y;')
  })

  test('escapes in a $ref, and one that goes through null', async () => {
    const definitions = {A: {title: 'A', ...object()}, B: {$anchor: 'b c', title: 'B', ...object()}}
    const properties = {a: {$ref: '#%2Fdefinitions%2FA'}, b: {$ref: '#b%20c'}}
    expect(await compiled({properties, definitions})).toContain('  a?: A;\n  b?: B;')
    const p = {$ref: '#/properties/q/default/x'}
    await expect(compiled({properties: {p, q: {default: null}}})).rejects.toThrow('Token "x" does not exist')
  })

  test('without external references, one that is not used is no matter', async () => {
    const properties = {a: {$ref: 'x.json#/foo', tsType: 'Foo'}}
    const $refOptions = {resolve: {external: false}}
    expect(await compiled({properties, definitions: {U: {$ref: 'x.json'}}}, {$refOptions})).toContain('  a?: Foo;')
    await expect(compiled({$ref: 'x.json'}, {$refOptions})).rejects.toThrow('external is off')
    const off = {$refOptions: {resolve: false}} as unknown as Partial<Options>
    await expect(compiled({properties: {a: {$ref: 'x.json'}}}, off)).rejects.toThrow('external is off')
  })

  // OpenAPI's `components` come first in some documents and last in others
  test('schemas under custom keywords mean the same before and after what refers to them', async () => {
    const ref = (name: string) => ({$ref: `#/components/schemas/${name}`})
    const T = {$dynamicAnchor: 'T'}
    const animal = (name: string) => ({
      ...{$id: name, title: name, ...object({v: {$ref: '#item'}})},
      $defs: {item: {$anchor: 'item', title: `${name}Item`, ...object()}},
    })
    const schemas = {
      Size: {enum: {$ref: '#/components/values'}},
      Cat: animal('Cat'),
      Dog: animal('Dog'),
      Pages: {$id: 'pages', ...object({i: {items: {$dynamicRef: '#T'}}}), $defs: {T: {...T, type: 'null'}}},
      Cats: {$id: 'cats', $ref: 'pages', $defs: {T: {...T, ...ref('Cat')}}},
    }
    const components = {values: ['s', 'm'], schemas}
    const properties = Object.fromEntries(Object.keys(schemas).map(_ => [_, ref(_)]))
    const first = await compiled({components, properties})
    expect(first).toBe(await compiled({properties, components}))
    for (const line of ['  Size?: "s" | "m";', '  v?: CatItem;', '  v?: DogItem;', '  i?: unknown[];']) {
      expect(first).toContain(line)
    }
  })

  test('a path through a $ref to another file, among what looks like data', () =>
    withFiles({'o.json': {$ref: 'p.json'}, 'p.json': object({b: {enum: ['q']}})}, async cwd => {
      const schema = {'x-r': {default: {$ref: 'o.json'}}, properties: {a: {$ref: '#/x-r/default/properties/b'}}}
      expect(await compiled(schema, {cwd})).toContain('  a?: "q";')
    }))

  test('a definition that is called like a keyword', async () => {
    const properties = {pet: object({kind: {$ref: '#/$defs/format', additionalProperties: false}})}
    expect(await declared({properties, $defs: {format: object({x: {type: 'string'}})}})).toContain('Format')
  })

  test('a schema that contains itself in its anyOf', async () => {
    const schema: Record<string, unknown> = {$id: 'root', title: 'M', ...object()}
    schema.anyOf = [schema, {$ref: 'other'}]
    schema.$defs = {o: {$id: 'other', title: 'Other', ...object()}}
    expect(await declared(schema)).toContain('Other')
  })

  test('definitions of one name in the root and in what it leads to', async () => {
    const B = object({inner: {type: 'number'}})
    const A = {...object({b: {$ref: '#/definitions/B'}, i: {$ref: '#/definitions/A/definitions/B'}}), definitions: {B}}
    const definitions = {A, B: object({outer: {type: 'string'}})}
    const output = await compiled({$ref: '#/definitions/A', definitions}, {unreachableDefinitions: true})
    expect(output).toContain('export interface B {\n  outer?: string;\n}')
    expect(output).not.toMatch(/inner.*\n.*outer|outer.*\n.*inner/)
  })

  test('names that lead nowhere only matter where they are used', async () => {
    const definitions = {Old: {$ref: '#gone'}}
    const a = {type: 'string', not: {$ref: '#gone'}}
    expect(await compiled({properties: {a}, definitions})).toContain('  a?: string;')
    await expect(compiled({properties: {a: {$ref: '#gone'}}})).rejects.toThrow('$ref "#gone": nothing has that name')
  })

  test('data with an id is no schema', () =>
    withFiles({'common.json': {title: 'Common', ...object()}}, async cwd => {
      const schema = {properties: {b: {$ref: 'common.json'}}, 'x-uses': [{id: 'common.json', version: 2}]}
      expect(await compiled(schema, {cwd})).toContain('  b?: Common;')
    }))

  test('a definition that leads to a part of another keeps its name', async () => {
    const Rules = {additionalProperties: object({a: {type: 'string'}}), type: 'object'}
    const definitions = {Rule: {$ref: '#/definitions/Rules/additionalProperties'}, Rules}
    expect(await compiled({properties: {x: {$ref: '#/definitions/Rule'}}, definitions})).toContain('  x?: Rule;')
  })

  test('a key with a / that is not escaped, in the middle of a path', async () => {
    const paths = {'/users': {get: {schema: {title: 'User', ...object()}}}}
    const content = {'application/json': {schema: {title: 'Body', ...object()}}}
    const properties = {a: {$ref: '#/content/application/json/schema'}, b: {$ref: '#/paths//users/get/schema'}}
    expect(await compiled({properties, content, paths})).toContain('  a?: Body;\n  b?: User;')
  })

  test('a definition that is a $ref names the type of those that refer to it, and of no others', () => {
    const files = {
      'address.json': object({zip: {type: 'string'}}),
      'common.json': {definitions: {Place: {$ref: 'address.json'}, Line: {$ref: '#/x/items'}}, x: {items: object()}},
    }
    return withFiles(files, async cwd => {
      const definitions = {HomeAddress: {$ref: 'address.json'}}
      const home = async ($ref: string) => compiled({properties: {home: {$ref}}, definitions}, {cwd})
      expect(await home('address.json')).toContain('  home?: Address;')
      expect(await home('#/definitions/HomeAddress')).toContain('  home?: HomeAddress;')
      expect(await home('common.json#/definitions/Place')).toContain('  home?: Place;')
      expect(await home('common.json#/definitions/Line')).toContain('  home?: Line;')
    })
  })

  test('a map of properties in a definition or a file of its own, with one called default', () => {
    const Y = {title: 'Y', ...object()}
    const common = {name: {type: 'string'}, default: {$ref: '#/definitions/Y'}}
    const file = {default: {$ref: 'y.json'}}
    return withFiles({'props.json': file, 'y.json': Y}, async cwd => {
      const definitions = {common, Y}
      const schema = {properties: {$ref: '#/definitions/common'}, definitions}
      expect(await compiled(schema)).toContain('  default?: Y;')
      expect(await compiled({properties: {$ref: 'props.json'}}, {cwd})).toContain('  default?: Y;')
    })
  })

  test('a file that leads back to the document being compiled does not hide its types', () => {
    const J = object({j: {type: 'string'}})
    const main = {properties: {p: {$ref: 'b.json#/definitions/Alias'}}, definitions: {J}}
    const b = {definitions: {Alias: {$ref: 'a.json#/definitions/J'}}}
    return withFiles({'a.json': main, 'b.json': b}, async cwd => {
      expect(await compiled(main, {cwd, declareExternallyReferenced: false})).toMatch(/p\?: (\w+);[^]*interface \1 /)
    })
  })

  test('a file whose root is a $ref back into the document being compiled', () => {
    const $defs = {A: object({b: {$ref: '#B'}}), B: {$anchor: 'B', type: 'string'}}
    const main = {properties: {x: {$ref: 'back.json'}}, $defs}
    return withFiles({'main.json': main, 'back.json': {$ref: 'main.json#/$defs/A'}}, async cwd => {
      const output = await compiled(main, {cwd})
      expect(output).toContain('  x?: A;')
      expect(output).toContain('interface A {\n  b?: B;\n}')
    })
  })

  test('a file whose root is a $ref through another $ref, next to one by name', () => {
    const $defs = {P: {$ref: '#/$defs/Q'}, Q: object({q: {type: 'number'}}), N: {$anchor: 'N'}, U: {$ref: '#N'}}
    return withFiles({'through.json': {$ref: '#/$defs/P/properties/q', $defs}}, async cwd => {
      expect(await compiled({properties: {x: {$ref: 'through.json'}}}, {cwd})).toContain('  x?: number;')
    })
  })

  test('a $ref in place of a map or a list, that cannot be followed', async () => {
    const off = {$refOptions: {resolve: {external: false}}}
    for (const keyword of ['enum', 'patternProperties', 'properties', 'required', 'type']) {
      const holding = ($ref: string) => ({[keyword]: {$ref}})
      const file = holding('x.json#/part')
      await expect(compiled({properties: {a: file}}, off)).rejects.toThrow('follow $ref "x.json#/part" to another file')
      await expect(compiled(holding('#nope'))).rejects.toThrow('Failed to resolve $ref "#nope"')
      // (nobody asks what these say)
      expect(await compiled({properties: {a: {tsType: 'A', ...file}}, $defs: {b: file}}, off)).toContain('  a?: A;')
    }
  })

  test('such a $ref for what is required of a union or an intersection', async () => {
    const members = [object({a: {type: 'string'}}), object({b: {type: 'string'}})]
    for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
      const schema = {[keyword]: members, required: {$ref: '#nope'}}
      await expect(compiled(schema)).rejects.toThrow('Failed to resolve $ref "#nope"')
      await expect(compiled({...schema, type: 'object'})).rejects.toThrow('Failed to resolve $ref "#nope"')
    }
  })

  test('such a $ref where it has no effect', async () => {
    const options = {$refOptions: {resolve: {external: false}}, unreachableDefinitions: true}
    const $ref = 'x.json'
    const list = {type: 'array', items: {type: 'string'}, required: {$ref}}
    expect(await compiled({properties: {a: list}}, options)).toContain('  a?: string[];')
    // a group of definitions, that nobody refers to as a whole
    const $defs = {common: {type: {$ref}, name: {type: 'string'}}}
    expect(await compiled({properties: {a: {$ref: '#/$defs/common/name'}}, $defs}, options)).toMatch(/ {2}a\?: \w+;/)
  })

  test('a cwd with a scheme of your own, and a file name with a ~', async () => {
    const db = {order: 1, canRead: /^db:/, read: ({url}: {url: string}) => ({const: url})}
    const $refOptions = {resolve: {db}}
    const schema = {properties: {b: {$ref: 'b.json'}}}
    expect(await compiled(schema, {cwd: 'db://h/dir/', $refOptions})).toContain('  b?: "db://h/dir/b.json";')
    await withFiles({'backup~1.json': object()}, async cwd => {
      expect(await compiled({properties: {b: {$ref: 'backup~1.json'}}}, {cwd})).toContain('  b?: Backup1;')
    })
  })
})
