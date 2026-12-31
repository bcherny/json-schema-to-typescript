#!/usr/bin/env node
// Compares this library with others that turn JSON Schema into TypeScript types. See README.md.
//
//   bun run build:server
//   node bench/compare/compare.mjs            (add `--report <dir>` to keep every result)

import {execFileSync, spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {cpus, tmpdir} from 'node:os'
import {basename, dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import minimist from 'minimist'

const SELF = fileURLToPath(import.meta.url)
const HERE = dirname(SELF)
const ROOT = resolve(HERE, '..', '..')
const LIBRARIES = join(HERE, 'libraries.cjs')
const require = createRequire(import.meta.url)
const libraries = require(LIBRARIES)
const conformance = require('../../test/conformance/run.js')

// Installed in node_modules/.cache/compare, so that none of them becomes a dependency of this package
const VERSIONS = {
  'json-schema-to-ts': '3.1.1',
  'openapi-typescript': '7.13.0',
  'quicktype-core': '27.0.0',
  typescript: '5.9.3', // for openapi-typescript, which doesn't take 6 yet. The results are checked with ours
}

const ALL_DRAFTS = ['draft4', 'draft6', 'draft7', 'draft2019-09', 'draft2020-12']

// With `onlyDraft7`, only the real schemas of that draft count.
// `run` is a function in libraries.cjs, `speed` the one to time if that differs. `drafts` is what the library says it supports
const COMPARED = [
  {name: 'json-schema-to-typescript', package: null, run: 'ours', drafts: ALL_DRAFTS},
  {name: 'quicktype', package: 'quicktype-core', run: 'quicktype', speed: 'quicktypeSource', drafts: ALL_DRAFTS},
  {
    name: 'json-schema-to-ts',
    package: 'json-schema-to-ts',
    run: 'jsonSchemaToTs',
    drafts: ['draft7'],
    onlyDraft7: true,
  },
  {
    name: 'json-schema-to-ts, `parseNotKeyword` and `parseIfThenElseKeywords`',
    run: 'jsonSchemaToTsAllKeywords',
    drafts: ['draft7'],
  },
  {name: 'openapi-typescript', package: 'openapi-typescript', run: 'openapiTypescript', drafts: ['draft2020-12']},
  {name: 'openapi-typescript, `additionalProperties`', run: 'openapiTypescriptOpen', drafts: ['draft2020-12']},
]

const SPEED_RUNS = 3

// With VERBOSE, this library logs every step
const env = {...process.env}
delete env.VERBOSE

function main({report}) {
  if (!existsSync(join(ROOT, 'dist', 'src'))) throw new Error('dist/ not found: run `bun run build:server` first')
  install()
  const dir = report ? resolve(report) : mkdtempSync(join(tmpdir(), 'jstt-compare-'))
  mkdirSync(dir, {recursive: true})
  const today = new Date().toISOString().slice(0, 10)
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {cwd: ROOT, encoding: 'utf8'}).trim()
  const versions = ['quicktype-core', 'json-schema-to-ts', 'openapi-typescript'].map(
    n => `${n} ${libraries.version(n)}`,
  )
  console.log(`${today}, json-schema-to-typescript at ${commit}, ${versions.join(', ')}`)
  console.log(`Node.js ${process.version}, TypeScript ${require('typescript').version}, ${cpus()[0].model}\n`)

  compliance(dir)
  schemaStore(dir)
  realApis(dir)
  installSizes()
  realSchemas(dir)
}

function install() {
  const dir = dirname(libraries.PACKAGES)
  const installed = join(dir, 'installed.json')
  if (existsSync(installed) && readFileSync(installed, 'utf8') === JSON.stringify(VERSIONS)) return
  rmSync(dir, {recursive: true, force: true}) // a failed install must not pass for a finished one next time
  mkdirSync(dir, {recursive: true})
  const packages = Object.entries(VERSIONS).map(([name, version]) => `${name}@${version}`)
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', '.', ...packages], {
    cwd: dir,
    stdio: 'inherit',
    shell: process.platform === 'win32', // npm is a .cmd file there
  })
  writeFileSync(installed, JSON.stringify(VERSIONS))
}

// ---------------------------------------------------------------- the official test suite

function compliance(dir) {
  const results = COMPARED.map(l => {
    const file = join(dir, `${l.run}.json`)
    rmSync(file, {force: true}) // from an earlier run
    const args = ['test/conformance/run.js', '--filter', 'draft', '--report', file]
    if (l.run !== 'ours') args.push('--compiler', `${LIBRARIES}#${l.run}`)
    const {status, stdout, stderr} = spawnSync(process.execPath, args, {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    })
    // For this library, run.js also compares with its baselines, and exits with 1 if they differ
    if (!existsSync(file) || (status && l.run !== 'ours')) throw new Error(`${l.run}: ${stdout}${stderr}`)
    const rows = JSON.parse(readFileSync(file, 'utf8')).filter(r => r.variant === 'default')
    return {...l, rows: new Map(rows.map(r => [r.id, r]))}
  })
  const suite = conformance.loadSuite(conformance.fetchSuite()).filter(g => isSelfContained(g.schema))

  for (const draft of ALL_DRAFTS) {
    const groups = suite.filter(g => g.draft === draft)
    const count = valid => groups.flatMap(g => g.tests).filter(t => t.valid === valid).length
    console.log(`### ${draft}: ${groups.length} schemas, ${count(true)} valid values, ${count(false)} invalid values\n`)
    console.log(
      '| | schemas without a type | valid values accepted | …and with implied types | invalid values rejected |\n|-|-|-|-|-|',
    )
    for (const l of results.filter(l => l.drafts.includes(draft))) {
      const n = {failed: 0, accepted: 0, implied: 0, rejected: 0}
      for (const g of groups) {
        const row = l.rows.get(g.id)
        if (row.state !== 'ok') {
          n.failed++
          continue
        }
        const [validRejected, valid, invalidAccepted, invalid] = row.counts
        n.accepted += valid - validRejected
        n.rejected += invalid - invalidAccepted
        n.implied += row.detail.rejectsValid.filter(v => impliesAnotherType(g.schema, v.data)).length
      }
      const share = (a, b) => `${a} (${Math.round((100 * a) / b)}%)`
      console.log(
        `| ${l.name} | ${n.failed} | ${share(n.accepted, count(true))} | ` +
          `${share(n.accepted + n.implied, count(true))} | ${share(n.rejected, count(false))} |`,
      )
    }
    console.log()
  }
}

// ---------------------------------------------------------------- SchemaStore

/** The types of public schemas, checked against real files: see test/schemastore */
function schemaStore(dir) {
  const compared = [
    ...COMPARED.filter(l => !l.onlyDraft7 && l.run !== 'jsonSchemaToTsAllKeywords'),
    {name: 'openapi-typescript, `additionalProperties`, no `defaultNonNullable`', run: 'openapiTypescriptLoose'},
  ]
  const results = compared.map(l => {
    const file = join(dir, `schemastore-${l.run}.json`)
    rmSync(file, {force: true})
    const args = ['test/schemastore/run.js', '--self-contained', '--report', file]
    if (l.run !== 'ours') args.push('--compiler', `${LIBRARIES}#${l.run}`)
    const {status, stdout, stderr} = spawnSync(process.execPath, args, {cwd: ROOT, env, encoding: 'utf8', maxBuffer: 1 << 28})
    if (status) throw new Error(`${l.run}: ${stdout}${stderr}`)
    return {...l, rows: JSON.parse(readFileSync(file, 'utf8'))}
  })
  // We type all of these. Files of a schema that a library can't type count as neither accepted nor rejected
  const all = results[0].rows.filter(r => r.state === 'ok')
  const sum = (rows, count) => rows.filter(r => r.state === 'ok').reduce((n, r) => n + count(r.counts), 0)
  const valid = sum(all, c => c[1])
  const invalid = sum(all, c => c[3])
  console.log(`### SchemaStore: ${results[0].rows.length} schemas, ${valid} valid files, ${invalid} invalid files\n`)
  console.log('| | schemas without a type | valid files accepted | invalid files rejected |\n|-|-|-|-|')
  const share = (a, b) => `${a} (${((100 * a) / b).toFixed(1)}%)`
  for (const {name, rows} of results) {
    const failed = rows.filter(r => r.state !== 'ok').length
    console.log(
      `| ${name} | ${failed} | ${share(sum(rows, c => c[1] - c[0]), valid)} | ${share(sum(rows, c => c[3] - c[2]), invalid)} |`,
    )
  }
  console.log()
}

// ---------------------------------------------------------------- real APIs

/** openapi-typescript downloads the examples in this document, so its result would depend on that server */
const NEEDS_NETWORK = 'cpy.re/peertube'

/** The types of the OpenAPI documents of real APIs: see test/apis */
function realApis(dir) {
  const compared = [
    {name: 'json-schema-to-typescript', run: 'ours'},
    {name: 'openapi-typescript', run: 'openapiTypescriptApi'},
  ]
  const results = compared.map(l => {
    const file = join(dir, `apis-${l.run}.json`)
    rmSync(file, {force: true})
    const args = ['test/apis/run.js', '--all', '--report', file]
    if (l.run !== 'ours') args.push('--compiler', `${LIBRARIES}#${l.run}`)
    const {status, stdout, stderr} = spawnSync(process.execPath, args, {cwd: ROOT, env, encoding: 'utf8', maxBuffer: 1 << 28})
    // For this library, run.js also exits with 1 if it finds a problem
    if (!existsSync(file) || (status && l.run !== 'ours')) throw new Error(`${l.run}: ${stdout}${stderr}`)
    return {...l, rows: JSON.parse(readFileSync(file, 'utf8')).filter(r => r.name !== NEEDS_NETWORK)}
  })
  console.log(`### ${results[0].rows.length} real APIs\n`)
  console.log('| | fails | types with errors | types without errors |\n|-|-|-|-|')
  for (const {name, rows} of results) {
    const count = (...states) => rows.filter(r => states.includes(r.state)).length
    const [ok, errors] = [count('ok'), count('type errors', 'incomplete')]
    console.log(`| ${name} | ${rows.length - ok - errors} | ${errors} | ${ok} |`)
  }
  console.log()
}

/** Whether a schema needs no other file: a library that only reads the schema it is given can't load one */
function isSelfContained(schema) {
  const ids = new Set()
  const refs = []
  const visit = (node, base) => {
    if (!node || typeof node !== 'object') return
    const id = node.$id ?? node.id
    if (typeof id === 'string') {
      base = new URL(id, base).href
      ids.add(base.split('#')[0])
    }
    for (const key of ['$ref', '$dynamicRef', '$recursiveRef']) {
      if (typeof node[key] === 'string') refs.push(new URL(node[key], base).href.split('#')[0])
    }
    if (typeof node.$schema === 'string') refs.push(...(/json-schema\.org/.test(node.$schema) ? [] : [node.$schema]))
    Object.values(node).forEach(child => visit(child, base))
  }
  const root = 'root://root/'
  ids.add(root)
  visit(schema, root)
  return refs.every(ref => ids.has(ref))
}

const OBJECT_KEYWORDS = ['additionalProperties', 'patternProperties', 'properties', 'required', 'unevaluatedProperties']
const ARRAY_KEYWORDS = ['additionalItems', 'items', 'maxItems', 'minItems', 'prefixItems', 'unevaluatedItems']

/**
 * Whether a schema that has `properties` but no `type` is given something other than an object, or one with
 * `items` something other than an array. The spec allows that, but few people who write such a schema mean it.
 */
function impliesAnotherType(schema, value) {
  if (schema.type !== undefined) return false
  const isObject = value !== null && typeof value === 'object' && !Array.isArray(value)
  return (
    (OBJECT_KEYWORDS.some(k => k in schema) && !isObject) ||
    (ARRAY_KEYWORDS.some(k => k in schema) && !Array.isArray(value))
  )
}

// ---------------------------------------------------------------- install size

/** What `npm install` of each library alone adds to node_modules, without TypeScript, which its users have already */
function installSizes() {
  console.log('### Install size\n\n| | packages | size |\n|-|-|-|')
  const npm = (args, cwd) =>
    execFileSync('npm', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      shell: process.platform === 'win32',
    })
  for (const l of COMPARED.filter(l => 'package' in l)) {
    const dir = mkdtempSync(join(tmpdir(), 'jstt-size-'))
    try {
      const spec = l.package
        ? `${l.package}@${VERSIONS[l.package]}`
        : `./${npm(['pack', '--silent', '--ignore-scripts', '--pack-destination', dir], ROOT).trim()}`
      writeFileSync(join(dir, 'package.json'), '{"private": true}')
      npm(['install', '--silent', '--ignore-scripts', '--no-audit', '--no-fund', spec], dir)
      const modules = join(dir, 'node_modules')
      rmSync(join(modules, 'typescript'), {recursive: true, force: true})
      const files = readdirSync(modules, {recursive: true, withFileTypes: true}).filter(f => f.isFile())
      const bytes = files.reduce((sum, f) => sum + statSync(join(f.parentPath, f.name)).size, 0)
      // node_modules/foo/package.json or node_modules/@scope/foo/package.json, also when nested
      const packages = files.filter(
        f => f.name === 'package.json' && /[\\/]node_modules[\\/](@[^\\/]+[\\/])?[^\\/]+$/.test(f.parentPath),
      )
      console.log(`| ${l.name} | ${packages.length} | ${(bytes / 1e6).toFixed(1)} MB |`)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  }
  console.log()
}

// ---------------------------------------------------------------- real schemas

/** The published schemas that this repo tests with, without those that are only a set of definitions */
function schemaFiles() {
  const corpus = join(ROOT, 'test', 'corpus', 'schemas')
  const fixtures = join(HERE, '..', 'fixtures')
  return [
    ...readdirSync(corpus)
      .filter(f => f !== 'github-rest-api.json')
      .map(f => join(corpus, f)),
    join(fixtures, 'github-workflow.json'),
    join(fixtures, 'tsconfig.json'),
  ]
}

function realSchemas(dir) {
  const timed = COMPARED.filter(l => 'package' in l)
  const run = (l, skip) => {
    const {status, stdout, stderr} = spawnSync(process.execPath, [SELF, '--worker', l.speed ?? l.run, l.run, ...skip], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    })
    if (status) throw new Error(`${l.name}: ${stderr}`)
    return JSON.parse(stdout.split('\n').find(line => line.startsWith('{"memory"')))
  }

  // A library that gives up on a schema is done sooner, so time and memory are for the schemas that all of them type
  const typed = new Map(timed.map(l => [l, run(l, []).rows]))
  const failed = new Set([...typed.values()].flatMap(rows => rows.filter(r => r.problem).map(r => r.schema)))
  const runs = new Map(timed.map(l => [l, []]))
  for (let i = 0; i < SPEED_RUNS; i++) for (const [l, results] of runs) results.push(run(l, [...failed]))
  writeFileSync(
    join(dir, 'real-schemas.json'),
    JSON.stringify(Object.fromEntries([...runs].map(([l, r]) => [l.name, {typed: typed.get(l), runs: r}])), null, 1),
  )

  const median = numbers => numbers.sort((a, b) => a - b)[Math.floor(numbers.length / 2)]
  const total = ({rows}, key) => rows.reduce((sum, r) => sum + r[key], 0)
  const seconds = ms => `${(ms / 1000).toFixed(1)} s`
  console.log(`### ${schemaFiles().length} real schemas\n`)
  const shared = schemaFiles().length - failed.size
  console.log(`| | schemas typed | generate ${shared} | type-check ${shared} | memory for ${shared} |\n|-|-|-|-|-|`)
  for (const [l, results] of runs) {
    const supported = typed.get(l).filter(r => !l.onlyDraft7 || r.draft7)
    const count = `${supported.filter(r => !r.problem).length} of ${supported.length}`
    console.log(
      `| ${l.name} | ${count} | ${seconds(median(results.map(r => r.load + total(r, 'generate'))))} | ${seconds(median(results.map(r => total(r, 'check'))))} | ${Math.round(median(results.map(r => r.memory)))} MB |`,
    )
  }
  console.log('\nNot typed:\n')
  for (const [l, rows] of typed)
    for (const r of rows)
      if (r.problem && (!l.onlyDraft7 || r.draft7)) console.log(`- ${l.name}, ${r.schema}: ${r.problem}`)
}

/**
 * Runs one library over every schema, in a process of its own: loading the library counts, as it does for a CLI.
 * `withRoot` is the function whose output is sure to export `Root`, if that takes more work than `library` does.
 * `skip` names the schemas to leave out. Without any, this is the run that finds out which ones the library types.
 */
async function worker(library, withRoot, ...skip) {
  // Its first schema, however small, loads the library
  const loading = performance.now()
  await libraries[library]({schema: {type: 'object', properties: {a: {type: 'string'}}}})
  const load = performance.now() - loading

  const generated = []
  for (const file of schemaFiles()) {
    const name = basename(file, '.json')
    if (skip.includes(name)) continue
    const schema = JSON.parse(readFileSync(file, 'utf8'))
    const row = {schema: name, draft7: /draft-07/.test(schema.$schema), generate: 0, check: 0}
    const started = performance.now()
    let source
    try {
      source = await libraries[library]({schema})
    } catch (e) {
      row.problem = e.message.split('\n')[0].slice(0, 200)
    }
    row.generate = performance.now() - started
    generated.push({schema, row, source})
  }

  // openapi-typescript has loaded a TypeScript of its own. Its users wouldn't load a second one, so measure with that.
  const loaded = Object.values(require.cache).find(m => /[\\/]typescript[\\/]lib[\\/]typescript\.js$/.test(m.id))
  const check = typeChecker((skip.length && loaded?.exports) || require('typescript'))
  check('export type Root = 1') // reads TypeScript's own files, which is not to be timed
  for (const {schema, row, source} of generated) {
    if (row.problem) continue
    const started = performance.now()
    row.problem = check(source)
    row.check = performance.now() - started
    if (skip.length) continue // the other run looks for problems
    if (row.problem === NO_ROOT && withRoot !== library) row.problem = check(await libraries[withRoot]({schema}))
    if (row.problem === NO_ROOT) throw new Error(`${library}, ${row.schema}: ${NO_ROOT}`)
  }
  // The most that the process has used, with TypeScript: json-schema-to-ts does its work while TypeScript checks
  const memory = process.resourceUsage().maxRSS / 1024
  console.log(JSON.stringify({memory, load, rows: generated.map(g => g.row)}))
  process.exit(0)
}

const NO_ROOT = 'no exported `Root`'

/** Returns what is wrong with a module, if anything: its first error, or a `Root` that says nothing */
function typeChecker(ts) {
  const options = {strict: true, noEmit: true, types: [], lib: ['lib.es2022.d.ts']}
  const FILE = join(HERE, 'generated.ts').replaceAll('\\', '/') // only in memory, and TypeScript's paths have no \
  const host = ts.createCompilerHost(options)
  const {fileExists, getSourceFile} = host
  const parsed = new Map()
  let text = ''
  host.fileExists = f => f === FILE || fileExists.call(host, f)
  host.getSourceFile = (f, ...rest) => {
    if (f === FILE) return ts.createSourceFile(f, text, ts.ScriptTarget.ES2020)
    if (!parsed.has(f)) parsed.set(f, getSourceFile.call(host, f, ...rest))
    return parsed.get(f)
  }
  return source => {
    text = source
    const program = ts.createProgram({rootNames: [FILE], options, host})
    const file = program.getSourceFile(FILE)
    const [error] = [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]
    if (error) return `TS${error.code}: ${ts.flattenDiagnosticMessageText(error.messageText, ' ').slice(0, 200)}`
    const checker = program.getTypeChecker()
    const root = checker.getExportsOfModule(checker.getSymbolAtLocation(file)).find(s => s.name === 'Root')
    if (!root) return NO_ROOT
    const {flags} = checker.getDeclaredTypeOfSymbol(root)
    if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return 'the type is `any` or `unknown`'
  }
}

if (process.argv[2] === '--worker') await worker(...process.argv.slice(3))
else main(minimist(process.argv.slice(2), {string: ['report']}))
