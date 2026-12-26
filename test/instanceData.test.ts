/**
 * A `$ref` is a reference only where a schema is expected. Inside the value of a `const`, `enum`, `default` or
 * `examples` it is an ordinary property name.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-core#non-schemas
 * @see https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.3 (`const`)
 *
 * The official test suite covers it as "naive replacement of $ref with its destination is not correct"
 * (`ref.json`, every draft), which test/conformance scores. A schema like these can't be an e2e case:
 * test/resolver.test.ts compares each of those with a plain $RefParser, which does replace such a `$ref`.
 * @see src/literalRefs.ts
 */
import {expect, test} from 'bun:test'
import {compile} from '../src'

test('keeps `$ref`-shaped objects inside instance data literal', async () => {
  const output = await compile(
    {
      title: 'LiteralRefs',
      type: 'object',
      properties: {
        constValue: {const: {$ref: '#/$defs/Literal'}},
        enumValue: {enum: [{$ref: '#/$defs/Literal'}]},
      },
      $defs: {
        Literal: {type: 'string'},
      },
      additionalProperties: false,
    },
    'LiteralRefs',
    {format: false},
  )

  expect(output).toContain('constValue?: {$ref: "#/$defs/Literal"}')
  expect(output).toContain('enumValue?: {$ref: "#/$defs/Literal"}')
})

test('keeps literal refs when another ref selects the general resolver path', async () => {
  const output = await compile(
    {
      title: 'LiteralRefs',
      type: 'object',
      properties: {
        literal: {const: {$ref: '#/$defs/Literal'}},
        actual: {$ref: '#/%24defs/Literal'},
      },
      $defs: {
        Literal: {type: 'string'},
      },
      additionalProperties: false,
    },
    'LiteralRefs',
    {format: false},
  )

  expect(output).toContain('literal?: {$ref: "#/$defs/Literal"}')
  expect(output).toContain('actual?: Literal')
})

test('still resolves schemas whose property names are data keywords', async () => {
  const output = await compile(
    {
      title: 'NamedProperties',
      type: 'object',
      properties: {
        const: {$ref: '#/$defs/Literal'},
        enum: {$ref: '#/%24defs/Literal'},
      },
      $defs: {Literal: {type: 'string'}},
    },
    'NamedProperties',
    {format: false},
  )

  expect(output).toContain('const?: Literal')
  expect(output).toContain('enum?: Literal')
})

test('keeps literal refs in a file that the root refers to', async () => {
  for (const schema of [
    {title: 'Root', type: 'object', properties: {child: {$ref: './child.json'}}, additionalProperties: false},
    {title: 'Root', $ref: './child.json'},
  ] as const) {
    const output = await compile(schema, 'Root', {cwd: './test/resources/LiteralRefs', format: false})

    expect(output).toContain('constValue?: {$ref: "#/$defs/Literal"}')
    expect(output).toContain('enumValue?: {$ref: "#/$defs/Literal"}')
    expect(output).toContain('actual?: Literal')
  }
})

// A pointer with an escape in it is left to $RefParser; a plain one is resolved in the document
for (const [route, $ref] of [
  ['in the document', '#/$defs/Literal'],
  ['by $RefParser', '#/%24defs/Literal'],
]) {
  test(`leaves data under every data keyword alone, however deep (${route})`, async () => {
    const data = {nested: [{$ref: './no-such-file.json'}, {$ref: '#/nowhere'}]}
    const output = await compile(
      {
        title: 'Data',
        type: 'object',
        properties: {
          actual: {$ref},
          pinned: {const: data},
          listed: {enum: [data, 1]},
          documented: {type: 'string', default: data as never, examples: [data]},
          tuple: {type: 'array', items: [{const: data}, {$ref}], minItems: 2, maxItems: 2},
        },
        $defs: {Literal: {type: 'string'}},
        additionalProperties: false,
      },
      'Data',
      {format: false},
    )

    const literal = '{nested: [{$ref: "./no-such-file.json"}, {$ref: "#/nowhere"}]}'
    expect(output).toContain(`pinned?: ${literal}`)
    expect(output).toContain(`listed?: ${literal} | 1`)
    expect(output).toContain('documented?: string')
    expect(output).toContain(`tuple?: [${literal}, Literal]`)
    expect(output).toContain('actual?: Literal')
  })

  test(`still resolves a reference to a whole \`enum\` list (${route})`, async () => {
    const output = await compile(
      {
        title: 'Lists',
        type: 'object',
        properties: {
          actual: {$ref},
          unit: {enum: {$ref: '#/$defs/Units/enum'} as never},
          literal: {const: {$ref: '#/$defs/Literal'}},
        },
        $defs: {Literal: {type: 'string'}, Units: {enum: ['metres', 'feet']}},
        additionalProperties: false,
      },
      'Lists',
      {format: false},
    )

    expect(output).toContain('unit?: "metres" | "feet"')
    expect(output).toContain('literal?: {$ref: "#/$defs/Literal"}')
  })
}

/** Compiles the definitions with `root` for properties, next to one `$ref` that decides the route */
async function compileWith($ref: string, properties: object, rest: object): Promise<string> {
  const schema = {type: 'object', properties: {route: {$ref}, ...properties}, additionalProperties: false, ...rest}
  return await compile(schema as never, 'Root', {cwd: './test/resources/LiteralRefs', format: false})
}
const closed = (properties: object) => ({type: 'object', properties, additionalProperties: false})

for (const [route, $ref] of [
  ['in the document', '#/$defs/Bar'],
  ['by $RefParser', '#/%24defs/Bar'],
]) {
  test(`a schema under a key named like a data keyword is still a schema when something refers to it (${route})`, async () => {
    const output = await compileWith(
      $ref,
      {
        a: {$ref: '#/components/schemas/default'},
        b: {$ref: '#/examples/Foo'},
        c: {$ref: '#/components/responses/default/content/schema'},
      },
      {
        examples: {Foo: closed({foo: {$ref: '#/$defs/Bar'}})},
        components: {
          schemas: {default: closed({bar: {$ref: '#/$defs/Bar'}})},
          responses: {default: {content: {schema: closed({baz: {$ref: '#/$defs/Bar'}})}}},
        },
        $defs: {Bar: {type: 'string'}},
      },
    )
    expect(output).toContain('foo?: Bar')
    expect(output).toContain('bar?: Bar')
    expect(output).toContain('baz?: Bar')
  })

  test(`a reference to a whole \`properties\` map keeps the names in it apart from keywords (${route})`, async () => {
    const output = await compileWith(
      $ref,
      {},
      {
        properties: {$ref: '#/$defs/Shared/properties'},
        $defs: {Shared: closed({default: {$ref}, x: {const: {$ref}}}), Bar: {type: 'string'}},
      },
    )
    expect(output).toContain('default?: Bar')
    expect(output).toContain(`x?: {$ref: "${$ref}"}`)
  })

  test(`a literal \`$ref\` in an \`enum\` list that is itself referred to stays literal (${route})`, async () => {
    const output = await compileWith(
      $ref,
      {unit: {enum: {$ref: '#/$defs/Unit/enum'}}},
      {$defs: {Unit: {enum: [{$ref: '#/$defs/Bar'}, 1]}, Bar: {type: 'string'}}},
    )
    expect(output).toContain('unit?: {$ref: "#/$defs/Bar"} | 1')
  })
}

test('a reference to a file is found in a schema under a key named like a data keyword', async () => {
  const output = await compileWith(
    '#/$defs/Bar',
    {b: {$ref: '#/examples/Foo'}},
    {examples: {Foo: closed({file: {$ref: './child.json'}})}, $defs: {Bar: {type: 'string'}}},
  )
  expect(output).toContain('file?: Child')
})

test('literal refs do not slow down a recursive schema that $RefParser resolves', async () => {
  const names = Array.from({length: 9}, (_, i) => `D${i}`)
  const properties = Object.fromEntries(names.map(_ => [_, {$ref: `#/$defs/${_}`}]))
  const start = Date.now()
  await compileWith(
    './child.json',
    {d: {$ref: '#/$defs/D0'}},
    {examples: [{$ref: '#/$defs/D0'}], $defs: Object.fromEntries(names.map(_ => [_, closed(properties)]))},
  )
  expect(Date.now() - start).toBeLessThan(5000) // minutes, when the ref-parser is given a `resolveExcludedPathMatcher`
})

test('an object that is both data and a schema (a YAML alias) is still resolved', async () => {
  const shared = {$ref: '#/$defs/Bar'}
  const output = await compileWith('#/$defs/Bar', {a: shared, b: {default: shared}}, {$defs: {Bar: {type: 'string'}}})
  expect(output).toContain('a?: Bar')
})

test('keeps a literal `$ref` as written when the schema it names is rewritten before references are resolved', async () => {
  const output = await compileWith(
    '#/$defs/Dog/properties/name',
    {literal: {const: {$ref: '#/$defs/Dog/properties/name'}}},
    {
      $defs: {
        Dog: {$ref: '#/$defs/Animal', properties: {name: {type: 'string'}}},
        Animal: closed({legs: {type: 'number'}}),
      },
    },
  )
  expect(output).toContain('literal?: {$ref: "#/$defs/Dog/properties/name"}')
  expect(output).toContain('route?: string')
})

test('leaves an object with a `$ref` and other keys alone in data', async () => {
  const data = {$ref: '#/$defs/Bar', required: ['x'], nullable: true, description: 'd'}
  const output = await compileWith('#/$defs/Bar', {a: {const: data}}, {$defs: {Bar: {type: 'string'}}})
  expect(output).toContain('a?: {$ref: "#/$defs/Bar"; required: ["x"]; nullable: true; description: "d"}')
})

test('restores literal refs in the copies that `cloneReferences` makes', async () => {
  const output = await compile(
    {
      type: 'object',
      properties: {a: {$ref: '#/$defs/A'}},
      $defs: {A: {const: {$ref: '#/$defs/B'}}, B: {type: 'string'}},
      additionalProperties: false,
    },
    'Root',
    {format: false, $refOptions: {dereference: {cloneReferences: true}}},
  )
  expect(output).toContain('{$ref: "#/$defs/B"}')
  expect(output).not.toContain('literal $ref')
})

for (const [route, $ref] of [
  ['in the document', '#/$defs/Bar'],
  ['by $RefParser', '#/%24defs/Bar'],
]) {
  test(`a schema under a data keyword is still one, however it is referred to (${route})`, async () => {
    const Bar = closed({n: {type: 'number'}})
    const Foo = closed({y: {$ref: '#/$defs/Bar'}})
    const $defs = {Bar}
    for (const [properties, rest] of [
      // through another reference
      [{x: {$ref: '#/examples/Alias/properties/y'}}, {examples: {Alias: {$ref: '#/examples/Foo'}, Foo}}],
      // with a slash that isn't escaped
      [{x: {$ref: '#/examples/c/d'}}, {examples: {'c/d': Foo}}],
      // from a schema that is only found by its name
      [{x: {$ref: '#name'}}, {'x-s': {S: {$id: '#name', ...closed({f: {$ref: '#/examples/Foo'}})}}, examples: {Foo}}],
    ]) {
      const output = await compileWith($ref, properties, {...rest, $defs})
      expect(output).toMatch(/(x|y)\?: Bar/)
      expect(output).not.toContain('$ref')
    }
  })

  test(`a schema under a data keyword gets the same rewrites as any other (${route})`, async () => {
    const Foo = closed({
      nullable: {$ref: '#/$defs/Bar', nullable: true},
      extended: {$ref: '#/$defs/Bar', properties: {q: {type: 'string'}}, required: ['q']},
    })
    const $defs = {Bar: closed({n: {type: 'number'}})}
    const output = await compileWith($ref, {b: {$ref: '#/examples/Foo'}}, {examples: {Foo}, $defs})
    expect(output).toContain('nullable?: Bar | null')
    expect(output).toMatch(/extended\?: Bar & \{\s*q: string/)
    expect(output).not.toContain('Bar1')
  })

  test(`a reference under a keyword that this tool doesn't know can lead into data (${route})`, async () => {
    for (const keyword of ['propertyNames', 'contains', 'x-foo']) {
      const m = {type: 'object', [keyword]: {$ref: '#/properties/a/const'}}
      await compileWith($ref, {a: {const: {$ref: '#/$defs/Bar'}}, m}, {$defs: {Bar: {type: 'string'}}})
    }
  })
}

test('a document that a `resolve` plugin keeps is whole again after an error', async () => {
  const kept: any = {
    ...closed({literal: {const: {$ref: '#/$defs/L'}}, bad: {$ref: '#/$defs/L/enum'}}),
    $defs: {L: {enum: [1]}},
  }
  const $refOptions = {
    resolve: {mem: {order: 1, canRead: /^mem:/, read: () => kept}},
    parse: {any: {order: 1, canParse: true, parse: ({data}: {data: any}) => data}},
  }
  const compileKept = () => compile({title: 'Root', $ref: 'mem://a/b.json'}, 'Root', {format: false, $refOptions})
  await expect(compileKept()).rejects.toThrow('#/$defs/L/enum')
  kept.properties.bad = {type: 'string'}
  expect(await compileKept()).toContain('literal?: {$ref: "#/$defs/L"}')
})

test('a long list next to a literal `$ref`', async () => {
  const examples = Array.from({length: 200_000}, () => ({}))
  await compileWith('#/$defs/Bar', {a: {const: {$ref: '#'}}}, {examples, $defs: {Bar: {type: 'string'}}})
})

test('finds what a pointer with an encoded `~` leads to', async () => {
  const output = await compileWith(
    '#/paths/%7E1pets/schema',
    {a: {const: {$ref: '#/$defs/Bar'}}},
    {paths: {'/pets': {schema: {type: 'number'}}}, $defs: {Bar: {type: 'string'}}},
  )
  expect(output).toContain('a?: {$ref: "#/$defs/Bar"}')
  expect(output).toContain('route?: number')
})

test('keeps literal refs when references to files are relative to the working directory', async () => {
  const output = await compile({title: 'Root', $ref: './test/resources/LiteralRefs/nested/parent.json'}, 'Root', {
    format: false,
    $refOptions: {dereference: {externalReferenceResolution: 'root'}},
  })
  expect(output).toContain('constValue?: {$ref: "#/$defs/Literal"}')
})
