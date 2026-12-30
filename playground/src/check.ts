import {transform} from 'sucrase'
import type {Check} from './protocol'

interface Validator {
  parse(value: unknown): unknown
}

/**
 * Runs the validators that the library generated, on `data`. Only for the examples in the docs, whose schemas come from
 * us or from what the reader types, never from a link.
 *
 * @param typescript the output of the library, with the option `validators`
 * @param type the name of the type to check for
 */
export function check(typescript: string, type: string, data: string): Check {
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch (error) {
    return {type, error: String(error)}
  }
  const {code} = transform(typescript, {transforms: ['typescript', 'imports']})
  const exports: Record<string, Validator> = {}
  new Function('exports', code)(exports)
  try {
    exports[type]!.parse(value)
    return {type}
  } catch (error) {
    return {type, error: String(error)}
  }
}
