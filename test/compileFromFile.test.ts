import {describe, expect, test} from 'bun:test'
import {compile, compileFromFile, DEFAULT_OPTIONS} from '../src'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

suite('compileFromFile', () => {
  test('compileFromFile should fall back to a placeholder name when the file name has no identifier characters', async () =>
    expect(await compileFromFile('./test/resources/DigitsOnlyName/2024.json')).toMatchSnapshot())

  test('compileFromFile should resolve refs from cwd option', async () =>
    expect(
      await compileFromFile('./test/resources/other/ReferencingType.json', {cwd: './test/resources'}),
    ).toMatchSnapshot())

  test('compileFromFile should hoist named definitions reached through an external file $ref (#143)', async () =>
    expect(
      await compileFromFile('./test/resources/other/array.schema.json', {cwd: './test/resources/other'}),
    ).toMatchSnapshot())

  test('definitions in an external file are named the same whichever $ref to that file is visited first', async () => {
    const price = {$ref: 'money.schema.json#/definitions/Money'}
    const whole = {$ref: 'money.schema.json'}
    for (const properties of [
      {price, whole},
      {whole, price},
    ]) {
      const ts = await compile({title: 'Root', type: 'object', properties}, 'Root', {cwd: './test/resources/other'})
      expect(ts).toContain('export type Currency = ')
      expect(ts).toContain('currency?: Currency')
    }
  })

  // A file that is nothing but `true` or `false` is a boolean schema (draft 6+): named after the file,
  // like any other root without a name of its own, where it used to compile to the banner alone
  test('compileFromFile declares a boolean root schema under the file name', async () => {
    expect(await compileFromFile('./test/resources/BooleanRoot/Anything.json')).toBe(
      `${DEFAULT_OPTIONS.bannerComment}\n\nexport type Anything = unknown;\n`,
    )
    expect(await compileFromFile('./test/resources/BooleanRoot/Nothing.json')).toBe(
      `${DEFAULT_OPTIONS.bannerComment}\n\nexport type Nothing = never;\n`,
    )
  })

  test('an input that is no schema at all is an error that says so', async () => {
    await expect(compileFromFile('./test/resources/NotASchema/array.json')).rejects.toThrow(
      '"./test/resources/NotASchema/array" is not a JSON Schema: a schema is an object or a boolean, and this is a list.',
    )
    await expect(compile(null as any, '')).rejects.toThrow(
      'The input is not a JSON Schema: a schema is an object or a boolean, and this is null.',
    )
  })

  test('compileFromFile should resolve refs from cwd option as yml', async () =>
    expect(
      await compileFromFile('./test/resources/other/ReferencingType.yml', {cwd: './test/resources'}),
    ).toMatchSnapshot())

  test('compileFromFile should default cwd to the schema directory when no options are passed', async () =>
    expect(await compileFromFile('./test/resources/cwdDefault/schema.json')).toMatchSnapshot())

  test('compileFromFile should default cwd to the schema directory when options is an empty object', async () =>
    expect(await compileFromFile('./test/resources/cwdDefault/schema.json', {})).toMatchSnapshot())
})
