import {memoize} from './memoize'

/** Loads js-yaml once there is YAML to read, as most schemas are JSON */
export function jsYaml(): typeof import('js-yaml') {
  return require('js-yaml')
}

/**
 * js-yaml@5 loads with CORE_SCHEMA by default, which drops the extra tags that
 * js-yaml@4's default schema carried. Re-add exactly those tags so that YAML
 * schemas keep parsing the way they did under js-yaml@4.
 *
 * Note that YAML11_SCHEMA is NOT the right choice here: on top of these tags it
 * also enables the YAML 1.1 scalar notations, under which `y`, `n`, `yes`, `no`,
 * `on` and `off` resolve to booleans, `0777` is octal, and `12:30` is
 * sexagesimal. That silently rewrites property names (a property called `y`
 * becomes `true`) and enum values, which js-yaml@4 never did.
 */
export const jsYaml4Schema = memoize(
  ({CORE_SCHEMA, mergeTag, timestampTag, binaryTag, omapTag, pairsTag, setTag}: typeof import('js-yaml')) =>
    CORE_SCHEMA.withTags(mergeTag, timestampTag, binaryTag, omapTag, pairsTag, setTag),
)
