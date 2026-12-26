import {Options} from '.'
import {isPlainObject} from './objects'
import {UserError} from './utils'

export function validateOptions({cwd, declarationStyle, formatTypes, maxItems}: Partial<Options>): void {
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
