/** The library's options that the page has a control for. playground.test.ts checks the defaults against the library's own */
export interface Option {
  /** With a dot for what is in another option, as for the command line: `style.semi` */
  key: string
  label: string
  /** Without `choices`, it is a boolean if this is, and else a number */
  default: boolean | number | string
  choices?: string[]
}

export const OPTIONS: Option[] = [
  {key: 'additionalProperties', label: 'Allow extra properties where the schema doesn’t say', default: true},
  {key: 'unreachableDefinitions', label: 'Include definitions that nothing uses', default: false},
  {key: 'declarationStyle', label: 'Declare objects as', default: 'interface', choices: ['interface', 'type']},
  {key: 'inferStringEnumKeysFromValues', label: 'Turn string enums into TypeScript enums', default: false},
  {key: 'enableConstEnums', label: 'Make TypeScript enums const', default: true},
  {key: 'removeOptionalIfDefaultExists', label: 'Require properties that have a default', default: false},
  {key: 'readonly', label: 'Make everything readonly', default: false},
  {key: 'readonlyKeyword', label: 'Make readOnly properties readonly', default: false},
  {key: 'unknownAny', label: 'Use unknown instead of any', default: true},
  {key: 'strictIndexSignatures', label: 'Add undefined to index signatures', default: false},
  {key: 'undefinedOptionalProperties', label: 'Add undefined to optional properties', default: false},
  {key: 'ignoreMinAndMaxItems', label: 'Ignore minItems and maxItems', default: false},
  {key: 'maxItems', label: 'Most tuples to list for maxItems', default: 20},
  {key: 'style.semi', label: 'Semicolons', default: true},
  {key: 'style.singleQuote', label: 'Single quotes', default: false},
]

export type Value = Option['default']

/** For an OpenAPI document, the library closes objects unless it is told not to */
export function defaultOf({key, default: standard}: Option, text: string): Value {
  return key === 'additionalProperties' ? !/^[ \t{]*["']?openapi["']?\s*:\s*["']?3/m.test(text) : standard
}

/** The ones that aren't at their default, by key. `additionalProperties` is there once it is set, see `defaultOf` */
export type Options = Record<string, Value>

/** What a link says an option is, or undefined for anything that it can't be */
export function readOption(option: Option, text: string): Value | undefined {
  if (option.choices) {
    return option.choices.includes(text) ? text : undefined
  }
  if (typeof option.default === 'number') {
    return /^(-1|\d{1,3})$/.test(text) ? Number(text) : undefined
  }
  return text === 'true' ? true : text === 'false' ? false : undefined
}

/** `{'style.semi': false}` as `{style: {semi: false}}` */
export function toLibraryOptions(options: Options): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const style: Record<string, unknown> = {}
  for (const {key} of OPTIONS) {
    if (Object.hasOwn(options, key)) {
      const [group, name] = key.split('.')
      if (name) {
        style[name] = options[key]
      } else {
        result[group!] = options[key]
      }
    }
  }
  return {...result, style}
}

export function toCommand(options: Options, isYAML: boolean): string {
  const flags = Object.entries(options).map(([key, value]) =>
    value === true ? ` --${key}` : value === false ? ` --no-${key}` : ` --${key}=${value}`,
  )
  const file = `schema.${isYAML ? 'yaml' : 'json'}`
  return `npx --package=json-schema-to-typescript json2ts -i ${file} -o schema.d.ts${flags.join('')}`
}
