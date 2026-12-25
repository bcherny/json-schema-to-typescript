/**
 * The option sets run.js compiles every group under, on top of its own harness options.
 *
 * `default` is recorded in baseline.json, the rest in baseline-options.json as their differences
 * from it. Some options reject valid data on purpose; the comment on each says which.
 */
const VARIANTS = {
  default: {},

  // One at a time
  'additionalProperties=false': {additionalProperties: false}, // on purpose: rejects undeclared keys the spec allows
  'declarationStyle=type': {declarationStyle: 'type'},
  // on purpose for types from other files, which the caller declares. Types from the same file are
  // left out too: https://github.com/bcherny/json-schema-to-typescript/issues/311
  'declareExternallyReferenced=false': {declareExternallyReferenced: false},
  'enableConstEnums=false': {enableConstEnums: false},
  // on purpose: a schema with a mapped `format` and no `type` becomes the mapped type. `string` keeps
  // the instances of schemas that do say `type: 'string'` comparable.
  formatTypes: {
    formatTypes: Object.fromEntries(
      ['date', 'date-time', 'email', 'hostname', 'ipv4', 'ipv6', 'time', 'uri', 'uuid'].map(f => [f, 'string']),
    ),
  },
  // a known bug, to be fixed in 18.0.0: requires every item of a tuple
  ignoreMinAndMaxItems: {ignoreMinAndMaxItems: true},
  inferStringEnumKeysFromValues: {inferStringEnumKeysFromValues: true},
  'maxItems=-1': {maxItems: -1},
  'maxItems=0': {maxItems: 0},
  readonly: {readonly: true},
  readonlyKeyword: {readonlyKeyword: true},
  removeOptionalIfDefaultExists: {removeOptionalIfDefaultExists: true}, // on purpose: requires keys that have a default
  strictIndexSignatures: {strictIndexSignatures: true},
  undefinedOptionalProperties: {undefinedOptionalProperties: true},
  unreachableDefinitions: {unreachableDefinitions: true},
  'unknownAny=false': {unknownAny: false},

  // Combinations: options that change the same part of the output
  'combined: index signatures': {
    strictIndexSignatures: true,
    undefinedOptionalProperties: true,
    removeOptionalIfDefaultExists: true,
    unknownAny: false,
  },
  'combined: declarations': {
    declareExternallyReferenced: false,
    unreachableDefinitions: true,
    inferStringEnumKeysFromValues: true,
  },
  'combined: closed type aliases': {
    additionalProperties: false,
    declarationStyle: 'type',
    unreachableDefinitions: true,
    maxItems: -1,
  },
  // every option that has no reason to reject anything the defaults accept, at once
  'combined: harmless': {
    declarationStyle: 'type',
    enableConstEnums: false,
    ignoreMinAndMaxItems: true,
    inferStringEnumKeysFromValues: true,
    readonly: true,
    readonlyKeyword: true,
    strictIndexSignatures: true,
    undefinedOptionalProperties: true,
    unreachableDefinitions: true,
  },
}

/** Options that say how to read the schema or lay out the file, not what the types are */
const NOT_COVERED = ['$refOptions', 'bannerComment', 'cwd', 'format', 'style']

/** Throws if `defaults` (the library's DEFAULT_OPTIONS) has an option that no option set turns on */
function assertCovered(defaults) {
  const covered = new Set([...NOT_COVERED, ...Object.values(VARIANTS).flatMap(Object.keys)])
  const missing = Object.keys(defaults).filter(option => !covered.has(option))
  if (missing.length) throw new Error(`add an option set to test/conformance/variants.js for: ${missing.join(', ')}`)
}

module.exports = {VARIANTS, assertCovered}
