const {transformSync} = require('esbuild')

/** Runs the output of the `validators` option. Returns the validator for each type, the root's first */
exports.loadValidators = code => {
  const module = {exports: {}}
  new Function('module', 'exports', transformSync(code, {loader: 'ts', format: 'cjs'}).code)(module, module.exports)
  const names = [...code.matchAll(/^export const ([^\s:]+)(?:: \w+<| = \{$)/gm)].map(_ => _[1])
  return Object.fromEntries(names.map(name => [name, module.exports[name]]))
}
