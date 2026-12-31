import {describe, expect, spyOn, test} from 'bun:test'
import {compile, JSONSchema, Options, ValidationError} from '../src'
import {UserError} from '../src/utils'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

/** Schemas that break the spec, so none has the type `compile` asks for */
function compileInvalid(schema: object, options: Partial<Options> = {}): Promise<string> {
  return compile(schema as JSONSchema, 'Test', {bannerComment: '', ...options})
}

/** Compiles a schema that has to be rejected, and returns the message that says why */
async function errorOf(schema: object, options?: Partial<Options>): Promise<string> {
  const error = await compileInvalid(schema, options).then(
    () => undefined,
    _ => _,
  )
  expect(error).toBeInstanceOf(UserError)
  return error.message
}

const property = (schema: object) => ({title: 'Test', type: 'object', properties: {a: schema}})
const TYPE_NAMES = ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string']

suite('invalid schemas', () => {
  // "The value of both of these keywords MUST be a string."
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-9.1
  // https://json-schema.org/draft-07/json-schema-validation#rfc.section.10.1
  // https://json-schema.org/draft-04/draft-fge-json-schema-validation-00#rfc.section.6.1
  test.each([
    [12, 'the number 12'],
    [false, 'false'],
    [['a'], 'a list'],
    [{a: 1}, 'an object'],
  ])('description: %j', async (description, found) => {
    const error = await errorOf(property({type: 'string', description}))
    expect(await errorOf(property({type: 'array', minItems: 1, maxItems: 900, description}))).toBe(error)
    expect(error).toContain(`description must be a string, but it is ${found} (at key "a" in file "Test")`)
  })

  // "The value of this keyword MUST be an array."
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.2
  // https://json-schema.org/draft-07/json-schema-validation#rfc.section.6.1.2
  // https://json-schema.org/draft-04/draft-fge-json-schema-validation-00#rfc.section.5.5.1
  test.each([
    ['x', 'the string "x"'],
    [12, 'the number 12'],
    [null, 'null'],
    [{a: 1}, 'an object'],
  ])('enum: %j', async (value, found) => {
    expect(await errorOf(property({enum: value}))).toContain(`enum must be an array, but it is ${found}`)
  })

  // "The value of "properties" MUST be an object."
  // https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.1
  // https://json-schema.org/draft-07/json-schema-validation#rfc.section.6.5.4
  // https://json-schema.org/draft-04/draft-fge-json-schema-validation-00#rfc.section.5.4.4
  test.each([
    ['a', 'the string "a"'],
    [12, 'the number 12'],
    [true, 'true'],
    [['a'], 'a list'],
  ])('properties: %j', async (properties, found) => {
    const error = await errorOf(property({type: 'object', properties}))
    expect(error).toContain(`properties must be an object, but it is ${found}`)
  })

  // "String values MUST be one of the six primitive types ("null", "boolean", "object", "array",
  // "number", or "string"), or "integer"", on its own or in an array
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.1
  // https://json-schema.org/draft-07/json-schema-validation#rfc.section.6.1.1
  // https://json-schema.org/draft-04/draft-fge-json-schema-validation-00#rfc.section.5.5.2
  describe('type', () => {
    test.each([
      ['asd', 'the string "asd"'],
      ['String', 'the string "String"'],
      ['', 'the string ""'],
      [12, 'the number 12'],
      [{type: 'string'}, 'an object'],
      [['string', 'asd'], 'a list with the string "asd" in it'],
      [['string', 12], 'a list with the number 12 in it'],
    ])('%j is an error', async (type, found) => {
      const error = await errorOf(property({type}))
      expect(error).toContain('type must be "array", "boolean", "integer", "null", "number", "object" or "string"')
      expect(error).toContain(`but it is ${found}`)
    })

    test.each([...TYPE_NAMES, TYPE_NAMES])('%j is a type', async type => {
      expect(await compileInvalid(property({type}))).toContain('a?:')
    })

    test('wherever a schema can be', async () => {
      const bad = {type: 'asd'}
      for (const schema of [
        bad,
        {$ref: '#/definitions/Bad', definitions: {Bad: bad}},
        {anyOf: [{type: 'string'}, bad]},
        {type: 'string', anyOf: [{minLength: 1}, bad]},
        {type: 'string', anyOf: [{const: 'a'}, {type: {type: 'string'}}]},
        {type: ['string', 'number'], oneOf: [{type: 'number'}, bad]},
        {type: 'array', items: bad},
        {type: 'array', items: [bad]},
        {type: 'object', additionalProperties: bad},
        {type: 'object', properties: {a: {$ref: '#/x-types/Bad'}}, 'x-types': {Bad: bad}},
      ]) {
        expect(await errorOf(schema)).toContain('type must be')
      }
    })
  })

  // "The value of this keyword MUST be a boolean."
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-9.3
  // Published schemas also hold a text: what to use instead
  test('deprecated: a boolean or a text', async () => {
    for (const deprecated of [12, null, ['a'], 'false', 'True', 'no']) {
      expect(await errorOf(property({type: 'string', deprecated}))).toContain('deprecated must be a boolean')
      expect(await errorOf(property({extends: {type: 'object', deprecated}}))).toContain('deprecated must be a boolean')
    }
    const compiled = (deprecated: unknown) => compileInvalid(property({type: 'string', deprecated}))
    expect(await compiled('Use `b`.\n*/ Not `a`.')).toContain(
      ['  /**', '   * @deprecated Use `b`.', '   * * / Not `a`.', '   */', '  a?: string;'].join('\n'),
    )
    expect(await compiled('')).toBe(await compiled(false))
    // TypeScript would read `@nx/js` as another tag
    expect(await compiled('Use @nx/js, or `npx @nx/js`.')).toContain('@deprecated Use `@nx/js`, or `npx @nx/js`.')
    expect(await compiled('Use @Input() instead.')).toContain('@deprecated Use `@Input`() instead.')
    expect(await compiled('Replaced by\n@nx/js')).toContain('* `@nx/js`')
    expect(await compileInvalid({title: 'Port', type: 'string', deprecated: 'Use `Socket`.'})).toBe(
      '/**\n * @deprecated Use `Socket`.\n */\nexport type Port = string;\n',
    )
  })

  // What YAML makes of a key with nothing after it, and what earlier drafts allowed
  test('lenient on purpose', async () => {
    const compiled = (schema: object) => compileInvalid(property(schema))
    expect(await compiled({type: 'string', description: null})).toBe(await compiled({type: 'string'}))
    expect(await compiled({type: 'object', properties: null})).toBe(await compiled({type: 'object'}))
    expect(await compiled({type: 'string', deprecated: true, description: null})).toBe(
      await compiled({type: 'string', deprecated: true}),
    )
    // How PHP writes an empty map
    expect(await compiled({type: 'object', properties: []})).toBe(await compiled({type: 'object'}))
    expect(await compiled({type: null})).toBe(await compiled({type: 'null'}))
    // https://datatracker.ietf.org/doc/html/draft-zyp-json-schema-03#section-5.1
    expect(await compiled({type: 'any'})).toBe(await compiled({}))
    expect(await compiled({type: ['string', {type: 'object'}]})).toContain('a?:')
    expect(await compiled({type: [{type: 'object'}]})).toBe(await compiled({type: 'object'}))
    const anyOf = [{properties: {b: {type: 'string'}}}, {properties: {c: {type: 'string'}}}]
    expect(await compiled({type: [{type: 'object'}], anyOf})).toBe(await compiled({type: 'object', anyOf}))
    expect(await compiled({type: [{type: 'string'}], enum: ['a']})).toBe(await compiled({type: 'string', enum: ['a']}))
    const oneOf = (type: unknown) => ['b', 'c'].map(key => ({type, properties: {[key]: {type: 'string'}}}))
    expect(await compiled({type: [{type: 'object'}], oneOf: oneOf([{type: 'object'}])})).toBe(
      await compiled({type: 'object', oneOf: oneOf('object')}),
    )
    expect(await compiled({type: [{type: null}]})).toBe(await compiled({type: 'null'}))
    expect(await compiled({type: [{enum: ['a']}]})).toBe(await compiled({}))
    expect(await compiled({type: [{}], anyOf: [{type: 'string'}]})).toBe(await compiled({anyOf: [{type: 'string'}]}))
    // next to no `enum`, there is nothing to name
    expect(await compiled({type: 'string', tsEnumNames: null})).toBe(await compiled({type: 'string'}))
    // built in code
    class Properties {
      b = {type: 'string'}
    }
    expect(await compiled({properties: new Properties()})).toContain('b?: string;')
  })

  // tsEnumNames is this library's own keyword
  test.each(['A', 12, true, null, '', {a: 'A'}, [12]])('tsEnumNames: %j', async tsEnumNames => {
    expect(await errorOf(property({enum: ['a'], tsEnumNames}))).toContain('tsEnumNames must be an array of strings')
  })

  // "Unknown keywords SHOULD be treated as annotations", and `const` "MAY be of any type":
  // https://json-schema.org/draft/2020-12/json-schema-core#section-4.3.1
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.3
  test('what is not a schema is not judged as one', async () => {
    const field = {type: 'password', description: 12, enum: 'x', properties: 'a', tsEnumNames: null}
    expect(await compileInvalid(property({type: 'string', 'x-form': {field}}))).toContain('a?: string')
    expect(await compileInvalid(property({type: 'string', default: {field}}))).toContain('a?: string')
    expect(await compileInvalid(property({enum: [{field}]}))).toContain('type: "password"')
    expect(await compileInvalid(property({const: {field: {type: 'password'}}}))).toContain('type: "password"')
  })

  test('next to `tsType`, which decides the type, the other keywords are not judged', async () => {
    expect(await compileInvalid(property({type: 'date', tsType: 'Date'}))).toContain('a?: Date;')
    expect(await compileInvalid(property({type: 'array', items: {type: 'date'}, tsType: 'Date[]'}))).toContain(
      'a?: Date[];',
    )
    expect(await compileInvalid(property({properties: 'a', enum: 'x', tsType: 'Foo'}))).toContain('a?: Foo;')
    // ...but a schema composed with it may look up its properties, however deep
    for (const a of [{enum: 'x'}, {enum: ['a'], tsEnumNames: 'A'}, {type: 'asd'}, {type: 'string', description: 12}]) {
      const holders = [{properties: {a}}, {allOf: [{properties: {a}}]}, {extends: [{properties: {a}}]}]
      for (const holder of holders) {
        const schema = {type: 'object', required: ['a'], allOf: [{tsType: 'Foo', ...holder}]}
        expect(await errorOf(schema)).toContain('(at key "a" in file "Test")')
      }
    }
  })

  test('a definition is judged if it is used, or if `unreachableDefinitions` asks for its type', async () => {
    const valid = property({type: 'string'})
    for (const definition of [{type: 'asd'}, {description: 12}, {enum: 'x'}, {enum: {a: 1}}]) {
      const schema = {...valid, definitions: {Unused: definition}}
      expect(await compileInvalid(schema)).toBe(await compileInvalid(valid))
      expect(await errorOf(schema, {unreachableDefinitions: true})).toContain('(at key "Unused" in file "Test")')
    }
    // not declared even with the option: only an interface's definitions are
    const nested = property({type: 'string', definitions: {Unused: {type: 'asd'}}})
    expect(await compileInvalid(nested, {unreachableDefinitions: true})).toBe(await compileInvalid(valid))
  })

  test('definitions can be grouped, under names that are keywords too', async () => {
    const definitions = {
      common: {
        type: {type: 'string'},
        description: {type: 'number'},
        items: {type: {type: 'null'}, enum: {type: 'asd'}},
      },
    }
    const compiled = ($ref: string) => compileInvalid({...property({$ref}), definitions})
    expect(await compiled('#/definitions/common/type')).toContain('a?: string;')
    expect(await compiled('#/definitions/common/items/type')).toContain('a?: null;')
    expect(await errorOf({...property({$ref: '#/definitions/common/items/enum'}), definitions})).toContain(
      'type must be',
    )
  })

  // compileFiles() always has this option on
  test('grouped definitions compile with `unreachableDefinitions` too, and are judged where used', async () => {
    const options = {unreachableDefinitions: true}
    const grouped = (type: string, more = {}) => ({
      ...property({$ref: '#/definitions/common/type'}),
      definitions: {common: {type: {type}, name: {type: 'string'}, ...more}},
    })
    expect(await compileInvalid(grouped('string'), options)).toContain('a?: string;')
    const more = {enum: {type: 'number'}, items: {type: 'string'}, properties: {type: 'object'}}
    expect(await compileInvalid(grouped('string', more), options)).toContain('a?: string;')
    const group = {type: {type: 'string'}, label: {type: 'string'}}
    for (const more of [
      {items: group},
      {items: {items: group}},
      {properties: {type: 'object', properties: group}},
      {additionalProperties: {...group, type: true}},
    ]) {
      const schema = {
        ...property({$ref: '#/definitions/common/name'}),
        definitions: {common: {name: {type: 'string'}, ...more}},
      }
      expect(await compileInvalid(schema, options)).toContain('a?: string;')
    }
    const Mixed = {type: {type: 'string'}, enum: 'x', tsEnumNames: ['X']}
    expect(await errorOf({...property({type: 'string'}), definitions: {Mixed}}, options)).toContain('enum must be')
    const False = {type: false, enum: {type: 'string'}}
    expect(await errorOf({...property({type: 'string'}), definitions: {False}}, options)).toContain('enum must be')
    // used, if only after it was declared
    const Bad = {type: {type: 'string'}}
    const usedLater = {type: 'object', additionalProperties: {$ref: '#/definitions/Bad'}, definitions: {Bad}}
    expect(await errorOf(usedLater, options)).toContain('type must be')
    // the definitions are parsed once per type of the root, but declared once
    const twice = await compileInvalid({...grouped('string'), type: ['object', 'null']}, options)
    expect(twice.match(/Common/g)).toHaveLength(1)
    expect(await errorOf(grouped('asd'), options)).toContain('(at key "a" in file "Test")')
    // used, so its `type` has to be one, wherever the definitions stand
    const used = {definitions: {Bad: {type: {type: 'string'}}}, ...property({$ref: '#/definitions/Bad'})}
    expect(await errorOf(used, options)).toContain('type must be')
  })

  test('an error in a schema without a name says what holds it', async () => {
    const error = await errorOf(property({anyOf: [{type: 'string'}, {allOf: [{type: 'asd'}]}]}))
    expect(error).toEndWith('(at key "a" in file "Test")')
  })

  test('a keyword that holds `undefined`, as code can write, is absent', async () => {
    const absent = {type: undefined, enum: undefined, tsEnumNames: undefined, properties: undefined}
    expect(await compileInvalid(property(absent))).toBe(await compileInvalid(property({})))
  })

  test('an error that the validator prints is also the message of what is thrown', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => undefined)
    const error = await compileInvalid(property({type: 'array', minItems: -1})).catch(_ => _)
    log.mockRestore()
    expect(error).toBeInstanceOf(ValidationError)
    expect(error.message).toBe('Error at key "a" in file "Test": minItems must not be negative')
  })

  test('a property named like a keyword is a schema', async () => {
    const properties = Object.fromEntries(
      ['description', 'enum', 'properties', 'type'].map(name => [name, {type: 'string'}]),
    )
    const output = await compileInvalid({title: 'Test', type: 'object', properties})
    for (const name of Object.keys(properties)) {
      expect(output).toContain(`${name}?: string;`)
    }
  })

  // "The value of this keyword MUST be an array."
  // https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.1.1
  describe.each(['allOf', 'anyOf', 'oneOf'] as const)('%s must be a list of schemas', keyword => {
    test('a single schema in its place is an error, not a TypeError', async () => {
      const error = compileInvalid(property({[keyword]: {type: 'string'}}))
      await expect(error).rejects.toBeInstanceOf(UserError)
      await expect(error).rejects.toThrow(
        `${keyword} must be a list of schemas, but it is an object (at key "a" in file "Test")`,
      )
    })

    // (these are read before the parser gets to see the list)
    test.each([
      {type: 'object'},
      {type: ['object', 'null']},
      {type: 'object', properties: {b: {type: 'string'}}, required: ['b'], additionalProperties: false},
      {type: 'object', unevaluatedProperties: false},
      {type: 'string', nullable: true},
      {type: 'object', not: {required: ['b']}},
      {type: 'object', if: {required: ['b']}, then: {required: ['c']}},
      {allOf: [{type: 'object'}], anyOf: [{type: 'object'}], oneOf: [{type: 'object'}]},
      {$ref: '#/definitions/B'},
    ])('next to %j', async others => {
      const definitions = {B: {type: 'object', properties: {b: {type: 'string'}}}}
      const error = compileInvalid({...property({...others, [keyword]: {type: 'object'}}), definitions})
      await expect(error).rejects.toBeInstanceOf(UserError)
      await expect(error).rejects.toThrow(`${keyword} must be a list of schemas, but it is an object`)
    })
  })

  // https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2
  test.each([
    ['patternProperties', 'an object', '^a', 'the string "^a"'],
    ['patternProperties', 'an object', [{type: 'string'}], 'a list'],
    ['additionalProperties', 'a schema or a boolean', 'false', 'the string "false"'],
    ['additionalProperties', 'a schema or a boolean', [{type: 'string'}], 'a list'],
    ['unevaluatedProperties', 'a schema or a boolean', 'false', 'the string "false"'],
  ])('%s must be %s: %j', async (keyword, expected, value, found) => {
    const error = compileInvalid({title: 'Test', type: 'object', [keyword]: value})
    await expect(error).rejects.toBeInstanceOf(UserError)
    await expect(error).rejects.toThrow(
      `${keyword} must be ${expected}, but it is ${found} (at key "Test" in file "Test")`,
    )
  })

  // (a key with nothing after it in YAML)
  test.each(['patternProperties', 'additionalProperties', 'unevaluatedProperties'])('%s: null', async keyword => {
    const schema = {title: 'Test', type: 'object', properties: {a: {type: 'string'}}}
    expect(await compileInvalid({...schema, [keyword]: null})).toBe(await compileInvalid(schema))
  })
})
