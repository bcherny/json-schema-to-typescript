// The same under the options that change how declarations are written: type
// aliases instead of interfaces, `| undefined` on optional properties, `readonly` members and
// arrays, plain enums.
export {input} from './layout'

export const options = {
  declarationStyle: 'type',
  undefinedOptionalProperties: true,
  readonly: true,
  enableConstEnums: false,
  strictIndexSignatures: true,
}
