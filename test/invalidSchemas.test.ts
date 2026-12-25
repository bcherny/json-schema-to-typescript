import {describe, expect, spyOn, test} from 'bun:test'
import {compile, JSONSchema, Options, ValidationError} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

/** Schemas that break the spec, so none has the type `compile` asks for */
function compileInvalid(schema: object, options: Partial<Options> = {}): Promise<string> {
  return compile(schema as JSONSchema, 'Test', {bannerComment: '', ...options})
}

/** Compiles a schema that has to be rejected, and returns the lines that say why */
async function errorsOf(schema: object, options?: Partial<Options>): Promise<string> {
  const log = spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    await expect(compileInvalid(schema, options)).rejects.toBeInstanceOf(ValidationError)
    return log.mock.calls.flat().join(' ')
  } finally {
    log.mockRestore()
  }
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
    const error = await errorsOf(property({type: 'string', description}))
    expect(error).toContain(`Error at key "a" in file "Test": description must be a string, but it is ${found}`)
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
    expect(await errorsOf(property({enum: value}))).toContain(`enum must be an array, but it is ${found}`)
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
    const error = await errorsOf(property({type: 'object', properties}))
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
      const error = await errorsOf(property({type}))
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
        {type: 'array', items: bad},
        {type: 'array', items: [bad]},
        {type: 'object', additionalProperties: bad},
        {type: 'object', properties: {a: {$ref: '#/x-types/Bad'}}, 'x-types': {Bad: bad}},
      ]) {
        expect(await errorsOf(schema)).toContain('type must be')
      }
    })
  })

  // "The value of this keyword MUST be a boolean."
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-9.3
  // Published schemas also hold a text: what to use instead
  test('deprecated: a boolean or a text', async () => {
    for (const deprecated of [12, null, ['a']]) {
      expect(await errorsOf(property({type: 'string', deprecated}))).toContain('deprecated must be a boolean')
    }
    const compiled = (deprecated: unknown) => compileInvalid(property({type: 'string', deprecated}))
    expect(await compiled('Use `b`.\n*/ Not `a`.')).toContain(
      ['  /**', '   * @deprecated Use `b`.', '   * * / Not `a`.', '   */', '  a?: string;'].join('\n'),
    )
    expect(await compiled('')).toBe(await compiled(false))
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
  })

  // tsEnumNames is this library's own keyword
  test.each(['A', 12, true, null, '', {a: 'A'}, [12]])('tsEnumNames: %j', async tsEnumNames => {
    const error = await errorsOf(property({enum: ['a'], tsEnumNames}))
    expect(error).toContain('tsEnumNames must be an array of strings')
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
    // ...but a schema composed with it may look up its properties
    for (const a of [{enum: 'x'}, {type: 'asd'}, {type: 'string', description: 12}]) {
      const allOf = [{tsType: 'Foo', properties: {a}}]
      expect(await errorsOf({type: 'object', required: ['a'], allOf})).toContain('Error at key "a"')
    }
  })

  test('a definition is judged if it is used, or if `unreachableDefinitions` asks for its type', async () => {
    const valid = property({type: 'string'})
    for (const definition of [{type: 'asd'}, {description: 12}, {enum: 'x'}, {enum: {a: 1}}]) {
      const schema = {...valid, definitions: {Unused: definition}}
      expect(await compileInvalid(schema)).toBe(await compileInvalid(valid))
      expect(await errorsOf(schema, {unreachableDefinitions: true})).toContain('Error at key "Unused"')
    }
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
    expect(await errorsOf({...property({$ref: '#/definitions/common/items/enum'}), definitions})).toContain(
      'type must be',
    )
  })

  // compileFiles() always has this option on
  test('grouped definitions compile with `unreachableDefinitions` too, and are judged where used', async () => {
    const options = {unreachableDefinitions: true}
    const grouped = (type: string) => ({
      ...property({$ref: '#/definitions/common/type'}),
      definitions: {common: {type: {type}, name: {type: 'string'}}},
    })
    expect(await compileInvalid(grouped('string'), options)).toContain('a?: string;')
    expect(await errorsOf(grouped('asd'), options)).toContain('Error at key "a"')
    // used, so its `type` has to be one, wherever the definitions stand
    const used = {definitions: {Bad: {type: {type: 'string'}}}, ...property({$ref: '#/definitions/Bad'})}
    expect(await errorsOf(used, options)).toContain('type must be')
  })

  test('a keyword that holds `undefined`, as code can write, is absent', async () => {
    const absent = {type: undefined, enum: undefined, tsEnumNames: undefined, properties: undefined}
    expect(await compileInvalid(property(absent))).toBe(await compileInvalid(property({})))
  })

  test('the error thrown says what is printed', async () => {
    const error = await compileInvalid(property({type: 'asd'})).catch(_ => _)
    expect(error).toBeInstanceOf(ValidationError)
    expect(error.message).toStartWith('Error at key "a" in file "Test": type must be ')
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
})
