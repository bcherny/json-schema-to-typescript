import {describe, expect, spyOn, test} from 'bun:test'
import {compile, JSONSchema, Options, UserError, ValidationError} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

/** Schemas that break the spec, so none has the type `compile` asks for */
function compileInvalid(schema: object, options: Partial<Options> = {}): Promise<string> {
  return compile(schema as JSONSchema, 'Test', {bannerComment: '', ...options})
}

const property = (schema: object) => ({title: 'Test', type: 'object', properties: {a: schema}})

suite('invalid schemas', () => {
  // "The value of both of these keywords MUST be a string."
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-9.1
  // https://json-schema.org/draft-07/json-schema-validation#rfc.section.10.1
  // https://json-schema.org/draft-04/draft-fge-json-schema-validation-00#rfc.section.6.1
  describe('description must be a string', () => {
    test.each([
      [12, 'the number 12'],
      [0, 'the number 0'],
      [true, 'true'],
      [['a'], 'a list'],
      [{a: 1}, 'an object'],
    ])('%j is an error', async (description, found) => {
      const error = compileInvalid(property({type: 'string', description}))
      await expect(error).rejects.toBeInstanceOf(UserError)
      await expect(error).rejects.toThrow(`description must be a string, but it is ${found} (at key "a")`)
    })

    test('wherever a description is printed', async () => {
      for (const schema of [
        {type: 'string', description: 12},
        {title: 'Test', type: 'object', description: 12},
        {enum: ['a'], tsEnumNames: ['A'], description: 12},
        {anyOf: [{type: 'object', description: 12}, {type: 'number'}]},
        {type: 'object', additionalProperties: {type: 'string', description: 12}},
      ]) {
        await expect(compileInvalid(schema)).rejects.toThrow('description must be a string')
      }
    })

    // These broke the spec and compiled before there was an error: rejecting them is a breaking change
    test('one that has no effect on the output still compiles', async () => {
      const valid = property({type: 'string'})
      const expected = await compileInvalid(valid)
      expect(await compileInvalid(property({type: 'string', description: null}))).toBe(expected)
      expect(await compileInvalid({...valid, definitions: {Unused: {description: 12}}})).toBe(expected)
      expect(await compileInvalid({anyOf: [{type: 'string', description: 12}, {type: 'number'}]})).toBe(
        await compileInvalid({anyOf: [{type: 'string'}, {type: 'number'}]}),
      )
    })
  })

  // "The value of this keyword MUST be an array."
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.2
  // https://json-schema.org/draft-07/json-schema-validation#rfc.section.6.1.2
  // https://json-schema.org/draft-04/draft-fge-json-schema-validation-00#rfc.section.5.5.1
  describe('enum must be an array', () => {
    test.each([
      ['x', 'the string "x"'],
      [12, 'the number 12'],
      [null, 'null'],
      [{a: 1}, 'an object'],
    ])('%j is an error', async (value, found) => {
      const error = compileInvalid(property({enum: value}))
      await expect(error).rejects.toBeInstanceOf(UserError)
      await expect(error).rejects.toThrow(`enum must be an array, but it is ${found} (at key "a")`)
    })

    test('wherever its values are used', async () => {
      for (const schema of [
        {enum: 'x'},
        {type: ['string', 'null'], enum: 'x'},
        {allOf: [{enum: 'x'}, {type: 'string'}]},
        {enum: 'x', tsEnumNames: ['X']},
      ]) {
        await expect(compileInvalid(schema)).rejects.toThrow('enum must be an array')
      }
      await expect(compileInvalid({type: 'string', enum: 'x'}, {inferStringEnumKeysFromValues: true})).rejects.toThrow(
        'enum must be an array',
      )
    })

    test('one that has no effect on the output still compiles', async () => {
      const valid = property({type: 'object'})
      const expected = await compileInvalid(valid)
      expect(await compileInvalid(property({type: 'object', enum: 'x'}))).toBe(expected)
      expect(await compileInvalid({...valid, definitions: {Unused: {enum: 'x'}}})).toBe(expected)
    })
  })

  // tsEnumNames is this library's own keyword
  test.each(['A', 12, true, {a: 'A'}])('tsEnumNames: %j is a validation error, not a TypeError', async tsEnumNames => {
    const log = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(compileInvalid(property({enum: ['a'], tsEnumNames}))).rejects.toBeInstanceOf(ValidationError)
      expect(log.mock.calls.flat().join(' ')).toContain('tsEnumNames must be an array of strings')
    } finally {
      log.mockRestore()
    }
  })

  // Ignored (as it always was) unless there is an `enum` to name the members of
  test.each([null, false, 0, ''])('tsEnumNames: %j is an error next to an enum', async tsEnumNames => {
    await expect(compileInvalid(property({enum: ['a'], tsEnumNames}))).rejects.toThrow(
      'tsEnumNames must be an array of strings, but it is ',
    )
    expect(await compileInvalid(property({type: 'string', tsEnumNames}))).toContain('a?: string')
  })

  // "Unknown keywords SHOULD be treated as annotations", and `const` "MAY be of any type":
  // https://json-schema.org/draft/2020-12/json-schema-core#section-4.3.1
  // https://json-schema.org/draft/2020-12/json-schema-validation#section-6.1.3
  test('what looks like a schema under a custom keyword or in a `const` is not judged as one', async () => {
    const notASchema = {deprecated: 'no', tsEnumNames: 'A', minItems: -1}
    expect(await compileInvalid(property({type: 'string', 'x-form': {field: notASchema}}))).toContain('a?: string')
    expect(await compileInvalid(property({const: {field: notASchema}}))).toContain('deprecated: "no"')
  })

  test('a property named like one of these keywords is a schema, wherever its `properties` map is', async () => {
    const properties = {
      description: {type: 'string'},
      enum: {type: 'string'},
      tsEnumNames: {type: 'string'},
      deprecated: {type: 'boolean'},
    }
    const output = await compileInvalid({
      title: 'Test',
      $ref: '#/components/Thing',
      components: {Thing: {type: 'object', properties}},
    })
    for (const name of Object.keys(properties)) {
      expect(output).toMatch(new RegExp(`${name}\\?: (string|boolean);`))
    }
  })
})
