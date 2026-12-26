import {Options} from '.'
import type {RefOptions} from './files'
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

export function validateOptions({$refOptions, cwd, declarationStyle, formatTypes, maxItems}: Partial<Options>): void {
  validateRefOptions($refOptions ?? {})
  // (the CLI hands over an array for a repeated flag)
  if (cwd !== undefined && typeof cwd !== 'string') {
    throw new UserError(`Expected options.cwd to be the path of a directory, but was given ${JSON.stringify(cwd)}.`)
  }
  if (declarationStyle !== undefined && declarationStyle !== 'interface' && declarationStyle !== 'type') {
    throw new UserError(
      `Expected options.declarationStyle to be "interface" or "type", but was given ${declarationStyle}.`,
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
