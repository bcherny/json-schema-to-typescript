import {Options} from '.'
import type {RefOptions} from './files'
import type {Style} from './layout'
import {isPlainObject} from './objects'
import {UserError} from './utils'

const REF_OPTIONS = ['dereference', 'parse', 'resolve']
const DEREFERENCE_OPTIONS = ['circular', 'externalReferenceResolution', 'maxDepth']

/** (Until version 18 these were json-schema-ref-parser's options, of which there were more) */
function validateRefOptions({dereference, ...rest}: Partial<RefOptions>): void {
  const given = (options: object = {}) => Object.entries(options).flatMap(([key, _]) => (_ === undefined ? [] : [key]))
  const unknown = [
    ...given(rest).filter(_ => !REF_OPTIONS.includes(_)),
    ...given(dereference)
      .filter(_ => !DEREFERENCE_OPTIONS.includes(_))
      .map(_ => `dereference.${_}`),
    ...['json', 'text', 'yaml'].flatMap(parser =>
      given(Object(rest.parse?.[parser]))
        .filter(_ => _ === 'allowEmpty' || _ === 'encoding')
        .map(_ => `parse.${parser}.${_}`),
    ),
  ]
  if (unknown.length) {
    throw new UserError(
      `There is no option $refOptions.${unknown[0]}. Those that there are: resolve, parse, ` +
        `${DEREFERENCE_OPTIONS.map(_ => `dereference.${_}`).join(', ')}.`,
    )
  }
  const {circular} = dereference ?? {}
  if (circular !== undefined && typeof circular !== 'boolean') {
    throw new UserError(
      `Expected options.$refOptions.dereference.circular to be a boolean, but was given ${JSON.stringify(circular)}.`,
    )
  }
}

const isBoolean = (_: unknown) => typeof _ === 'boolean'
const isWholeNumber = (_: unknown) => Number.isInteger(_) && Number(_) >= 0
const oneOf = (values: string[]) =>
  [`one of ${values.join(', ')}`, (_: unknown) => values.includes(_ as string)] as const

/** What each setting has to be */
const STYLE: Record<keyof Style, readonly [string, (value: unknown) => boolean]> = {
  bracketSpacing: ['a boolean', isBoolean],
  endOfLine: oneOf(['auto', 'cr', 'crlf', 'lf']),
  objectWrap: oneOf(['collapse', 'preserve']),
  printWidth: ['a whole number', _ => isWholeNumber(_) || _ === Infinity],
  quoteProps: oneOf(['as-needed', 'consistent', 'preserve']),
  semi: ['a boolean', isBoolean],
  singleQuote: ['a boolean', isBoolean],
  tabWidth: ['a whole number', isWholeNumber],
  trailingComma: oneOf(['all', 'es5', 'none']),
  useTabs: ['a boolean', isBoolean],
}

/** (Other settings are fine: a project's whole Prettier config can go in here, and the rest of it does nothing) */
function validateStyle(style: Partial<Style>): void {
  // (`--style schema.json`)
  if (typeof style !== 'object') {
    throw new UserError(
      `Expected options.style to be an object of settings, eg. {"semi": false}, but was given ${JSON.stringify(style)}.`,
    )
  }
  for (const key of Object.keys(STYLE) as (keyof Style)[]) {
    const [expected, isValid] = STYLE[key]
    if (style[key] !== undefined && !isValid(style[key])) {
      throw new UserError(
        `Expected options.style.${key} to be ${expected}, but was given ${JSON.stringify(style[key])}.`,
      )
    }
  }
}

export function validateOptions({
  $refOptions,
  cwd,
  declarationStyle,
  exportSchema,
  formatTypes,
  maxItems,
  removeOptionalIfDefaultExists,
  style,
  validators,
}: Partial<Options>): void {
  if (validators && removeOptionalIfDefaultExists) {
    throw new UserError(
      "The options validators and removeOptionalIfDefaultExists can't go together: validators don't fill in defaults, so such a property can be missing.",
    )
  }
  validateRefOptions($refOptions ?? {})
  validateStyle(style ?? {})
  // (the CLI hands over an array for a repeated flag)
  if (cwd !== undefined && typeof cwd !== 'string') {
    throw new UserError(`Expected options.cwd to be the path of a directory, but was given ${JSON.stringify(cwd)}.`)
  }
  if (declarationStyle !== undefined && declarationStyle !== 'interface' && declarationStyle !== 'type') {
    throw new UserError(
      `Expected options.declarationStyle to be "interface" or "type", but was given ${declarationStyle}.`,
    )
  }
  if (exportSchema !== undefined && typeof exportSchema !== 'boolean' && exportSchema !== 'ajv') {
    throw new UserError(
      `Expected options.exportSchema to be true, false or "ajv", but was given ${JSON.stringify(exportSchema)}.`,
    )
  }
  if (
    formatTypes !== undefined &&
    !(isPlainObject(formatTypes) && Object.values(formatTypes).every(_ => typeof _ === 'string'))
  ) {
    throw new UserError(
      `Expected options.formatTypes to map format names to TypeScript types (eg. {"date-time": "Date"}), but was given ${JSON.stringify(
        formatTypes,
      )}.`,
    )
  }
  // `true` (a bare `--maxItems`) and strings used to slip through and be compared with `>` as
  // if they were numbers (true as 1, a string as NaN); refuse everything that is not a number.
  if (maxItems !== undefined && (typeof maxItems !== 'number' || Number.isNaN(maxItems))) {
    throw new UserError(`Expected options.maxItems to be a number >= -1, but was given ${JSON.stringify(maxItems)}.`)
  }
  if (maxItems !== undefined && maxItems < -1) {
    throw new UserError(`Expected options.maxItems to be a number >= -1, but was given ${maxItems}.`)
  }
}

/**
 * In the options for an OpenAPI document. Such a document often comes from somebody else, and its types are mostly
 * written to a `.ts` file, which can hold code
 */
export const ForApi = Symbol('ForApi')

/**
 * The unused definitions that can't be parsed, which are then left out. It is only there without the option
 * `unreachableDefinitions`: somebody who sets that wants to know what is wrong with them.
 */
export const LeftOut = Symbol('LeftOut')

/** Whether these are the options for an OpenAPI document */
export function isForApi(options: Partial<Options> & {[ForApi]?: boolean}): boolean {
  return options[ForApi] === true
}

/** Why a `tsType` can only be a type that src/typeText.ts knows, if so */
export function whyOnlySimpleTypes(options: Partial<Options> & {[ForApi]?: boolean}): string | undefined {
  return hasCode(options)
    ? `that the option ${options.validators ? 'validators' : 'exportSchema'} takes. The output is then code that runs`
    : isForApi(options)
      ? 'that an OpenAPI document may have. Such documents often come from somebody else'
      : undefined
}

/** Whether the output is more than types */
export function hasCode({exportSchema, validators}: Partial<Options>): boolean {
  return Boolean(exportSchema || validators)
}

/** A `.d.ts` file only says which values there are elsewhere, so nothing can be exported from one */
export function assertCanHoldCode(outputPath: string | undefined, options: Partial<Options>): void {
  if (hasCode(options) && outputPath !== undefined && /\.d\.[cm]?ts$/i.test(outputPath)) {
    const addition = options.validators ? 'the code that validators adds' : 'the schema that exportSchema adds'
    throw new UserError(
      `"${outputPath}" can't hold ${addition}, as a .d.ts file has no values. Use ${JSON.stringify(outputPath.replace(/\.d(?=\.[cm]?ts$)/i, ''))} instead.`,
    )
  }
}
