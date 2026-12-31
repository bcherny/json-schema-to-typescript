const {transformSync} = require('esbuild')

/** Runs the output of the `validators` option. Returns the validator for each type, the root's first */
exports.loadValidators = code => exports.loadModules({'./index.js': code})['./index.js']

/** The same for files that import each other, by what they are called in an import. */
exports.loadModules = codes => {
  const modules = {}
  const load = path => {
    if (!modules[path]) {
      const module = (modules[path] = {exports: {}})
      const {code} = transformSync(codes[path], {loader: 'ts', format: 'cjs'})
      new Function('module', 'exports', 'require', code)(module, module.exports, load)
    }
    return modules[path].exports
  }
  return Object.fromEntries(
    Object.entries(codes).map(([path, code]) => {
      const names = [...code.matchAll(/^export const ([^\s:]+)(?:: \w+<| = \{$)/gm)].map(_ => _[1])
      return [path, Object.fromEntries(names.map(name => [name, load(path)[name]]))]
    }),
  )
}
