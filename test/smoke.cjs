// package.json declares `engines.node: >=22.19.0`, but the test suite runs under
// bun rather than node, so it doesn't say anything about the oldest supported
// versions. This script exercises the *built* package instead. CI runs it on an
// installed copy of the npm tarball, the artifact that actually ships, under the
// oldest node version we claim to support, so the declared floor stays honest.
//
// Usage: node test/smoke.cjs [package directory, by default this repository]

const assert = require('assert')
const {execFileSync, spawnSync} = require('child_process')
const {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} = require('fs')
const {tmpdir} = require('os')
const {join, resolve} = require('path')

const PACKAGE = resolve(process.argv[2] ?? join(__dirname, '..'))
const {compile, compileFromFile} = require(PACKAGE)

const {bin} = require(join(PACKAGE, 'package.json'))
const CLI = join(PACKAGE, bin.json2ts)
const YAML_SCHEMA = join(__dirname, 'resources', 'Schema.yaml')

async function main() {
  const fromSchema = await compile(
    {
      title: 'Example',
      type: 'object',
      properties: {name: {type: 'string'}, age: {type: 'integer'}},
      required: ['name'],
    },
    'Example',
  )
  assert.match(fromSchema, /export interface Example/)
  assert.match(fromSchema, /name: string/)
  assert.match(fromSchema, /age\?: number/)

  // Loading this takes longer than most schemas do
  const isYamlLoaded = () => Object.keys(require.cache).some(_ => /[\\/]js-yaml[\\/]/.test(_))
  assert(!isYamlLoaded(), 'js-yaml is loaded for a schema that is not YAML')

  // Exercises js-yaml, which is where an old-node incompatibility would most
  // likely show up first.
  const fromYaml = await compileFromFile(YAML_SCHEMA)
  assert.match(fromYaml, /export interface ExampleSchema/)
  assert.match(fromYaml, /firstName: string/)
  assert(isYamlLoaded())

  const fromCli = execFileSync(process.execPath, [CLI, YAML_SCHEMA], {encoding: 'utf-8'})
  assert.match(fromCli, /export interface ExampleSchema/)

  // The command's two names, and the docs that the README links to
  assert.equal(bin['json-schema-to-typescript'], bin.json2ts)
  assert.ok(existsSync(join(PACKAGE, 'docs', 'cli.md')))

  // The config file is TypeScript, which Node runs by itself, and is loaded with hooks that are new in Node 22
  const project = mkdtempSync(join(tmpdir(), 'json2ts-smoke-'))
  writeFileSync(join(project, 'package.json'), '{"type": "commonjs"}')
  writeFileSync(join(project, 'schema.ts'), "export const schema: object = {type: 'string'}")
  writeFileSync(
    join(project, 'json2ts.config.ts'),
    "import {schema} from './schema'\nexport default {input: () => schema, output: 'name.d.ts'}",
  )
  execFileSync(process.execPath, [CLI], {cwd: project, stdio: ['ignore', 'pipe', 'inherit']})
  assert.match(readFileSync(join(project, 'name.d.ts'), 'utf-8'), /export type Name = string/)
  rmSync(project, {recursive: true})

  // What most runs don't need would slow down all of them
  const listModules = "process.on('exit', () => console.error(Object.keys(require.cache).join()))"
  const run = `${listModules}; process.argv.splice(1, 0, 'json2ts'); require(${JSON.stringify(CLI)})`
  const {stdout, stderr} = spawnSync(process.execPath, ['-e', run, YAML_SCHEMA], {encoding: 'utf-8'})
  assert.equal(stdout, fromCli)
  assert.match(stderr, /minimist/)
  assert.doesNotMatch(stderr, /tinyglobby|watch\.js/)

  console.log(`smoke test passed on node ${process.version}`)
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
