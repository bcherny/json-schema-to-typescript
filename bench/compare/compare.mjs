#!/usr/bin/env node
// Compares this library with others that turn JSON Schema into TypeScript types. See README.md.
//
//   bun run build:server
//   node bench/compare/compare.mjs            (add `--report <dir>` to keep every result)

import {execFileSync, spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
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

// Installed in node_modules/.cache/compare, so that none of them becomes a dependency of this package
const VERSIONS = {
  'json-schema-to-ts': '3.1.1',
  'openapi-typescript': '7.13.0',
  'quicktype-core': '27.0.0',
  typescript: '5.9.3', // for openapi-typescript, which doesn't take 6 yet. The results are checked with ours
}

const ALL_DRAFTS = ['draft4', 'draft6', 'draft7', 'draft2019-09', 'draft2020-12']

// What a library can't type in another draft doesn't count against it with `onlyDraft7`.
// `run` is a function in libraries.cjs, `speed` the one to time if that differs. `drafts` is what the library says it supports
const COMPARED = [
  {name: 'json-schema-to-typescript', run: 'ours', drafts: ALL_DRAFTS},
  {name: 'json-schema-to-typescript, `format: false`', speed: 'oursUnformatted'},
  {name: 'quicktype', run: 'quicktype', speed: 'quicktypeSource', drafts: ALL_DRAFTS},
  {name: 'json-schema-to-ts', run: 'jsonSchemaToTs', drafts: ['draft7'], onlyDraft7: true},
  {
    name: 'json-schema-to-ts, `parseNotKeyword` and `parseIfThenElseKeywords`',
    run: 'jsonSchemaToTsAllKeywords',
    drafts: ['draft7'],
  },
  {name: 'openapi-typescript', run: 'openapiTypescript', drafts: ['draft2020-12']},
  {name: 'openapi-typescript, `additionalProperties`', run: 'openapiTypescriptOpen', drafts: ['draft2020-12']},
]

const SPEED_RUNS = 3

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
  realSchemas(dir)
}

function install() {
  const dir = dirname(libraries.PACKAGES)
  mkdirSync(dir, {recursive: true})
  const manifest = JSON.stringify({private: true, dependencies: VERSIONS})
  const file = join(dir, 'package.json')
  if (existsSync(file) && readFileSync(file, 'utf8') === manifest && existsSync(libraries.PACKAGES)) return
  writeFileSync(file, manifest)
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {cwd: dir, stdio: 'inherit'})
}

// ---------------------------------------------------------------- the official test suite

function compliance(dir) {
  const results = COMPARED.filter(l => l.run).map(l => {
    const file = join(dir, `${l.run}.json`)
    const args = ['test/conformance/run.js', '--filter', 'draft', '--report', file]
    if (l.run !== 'ours') args.push('--compiler', `${LIBRARIES}#${l.run}`)
    const {status, stdout, stderr} = spawnSync(process.execPath, args, {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    })
    // for this library, run.js also compares with its baselines and exits with 1 if they differ
    if (status && l.run !== 'ours') throw new Error(`${l.run}: ${stdout}${stderr}`)
    const rows = JSON.parse(readFileSync(file, 'utf8')).filter(r => r.variant === 'default')
    return {...l, rows: new Map(rows.map(r => [r.id, r]))}
  })
  const suite = loadSuite()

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

/** The groups that need no other file: a library that only reads the schema it is given can't pass the rest */
function loadSuite() {
  const cache = join(ROOT, 'node_modules', '.cache')
  const tests = join(
    cache,
    readdirSync(cache).find(d => d.startsWith('JSON-Schema-Test-Suite-')),
    'tests',
  )
  return ALL_DRAFTS.flatMap(draft =>
    readdirSync(join(tests, draft))
      .filter(f => f.endsWith('.json'))
      .flatMap(file =>
        JSON.parse(readFileSync(join(tests, draft, file), 'utf8')).map((g, i) => ({
          ...g,
          draft,
          id: `${draft}/${file}#${i}`,
        })),
      ),
  ).filter(g => isSelfContained(g.schema))
}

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
  const timed = COMPARED.filter(l => l.speed || (l.run && !l.name.includes(',')))
  const runs = new Map(timed.map(l => [l, []]))
  for (let i = 0; i < SPEED_RUNS; i++) {
    for (const [l, results] of runs) {
      const {status, stdout, stderr} = spawnSync(process.execPath, [SELF, '--worker', l.speed ?? l.run], {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 1 << 28,
      })
      if (status) throw new Error(`${l.name}: ${stderr}`)
      results.push(JSON.parse(stdout.split('\n').find(line => line.startsWith('['))))
    }
  }
  writeFileSync(
    join(dir, 'real-schemas.json'),
    JSON.stringify(Object.fromEntries([...runs].map(([l, r]) => [l.name, r])), null, 1),
  )

  // A library that gives up on a schema is done sooner, so the times are for the schemas that all of them type
  const failed = new Set([...runs.values()].flatMap(([rows]) => rows.filter(r => r.problem).map(r => r.schema)))
  const median = numbers => numbers.sort((a, b) => a - b)[Math.floor(numbers.length / 2)]
  const total = (rows, key) => rows.filter(r => !failed.has(r.schema)).reduce((sum, r) => sum + r[key], 0)
  const seconds = ms => `${(ms / 1000).toFixed(1)} s`
  console.log(`### ${schemaFiles().length} real schemas\n`)
  console.log(
    `| | schemas typed | generate ${schemaFiles().length - failed.size} | type-check ${schemaFiles().length - failed.size} |\n|-|-|-|-|`,
  )
  for (const [l, results] of runs) {
    const supported = results[0].filter(r => !r.problem || !l.onlyDraft7 || r.draft7)
    const typed = `${supported.filter(r => !r.problem).length} of ${supported.length}`
    console.log(
      `| ${l.name} | ${typed} | ${seconds(median(results.map(r => total(r, 'generate'))))} | ${seconds(median(results.map(r => total(r, 'check'))))} |`,
    )
  }
  console.log('\nNot typed:\n')
  for (const [l, [rows]] of runs)
    for (const r of rows) if (r.problem) console.log(`- ${l.name}, ${r.schema}: ${r.problem}`)
}

/** Runs one library over every schema, in a process of its own: loading the library counts, as it does for a CLI */
async function worker(library) {
  const ts = require('typescript')
  const check = typeChecker(ts)
  check('export type Root = 1') // reads TypeScript's own files, which is not to be timed
  const rows = []
  for (const file of schemaFiles()) {
    const schema = JSON.parse(readFileSync(file, 'utf8'))
    const draft7 = /draft-07/.test(schema.$schema)
    const row = {schema: basename(file, '.json'), draft7, generate: 0, check: 0}
    rows.push(row)
    let source
    const started = performance.now()
    try {
      source = await libraries[library]({schema})
    } catch (e) {
      row.problem = e.message.split('\n')[0].slice(0, 200)
      continue
    } finally {
      row.generate = performance.now() - started
    }
    const generated = performance.now()
    row.problem = check(source)
    row.check = performance.now() - generated
  }
  console.log(JSON.stringify(rows))
  process.exit(0)
}

/** Returns what is wrong with a module, if anything: its first error, or a `Root` that says nothing */
function typeChecker(ts) {
  const options = {strict: true, noEmit: true, types: [], lib: ['lib.es5.d.ts']}
  const FILE = join(HERE, 'generated.ts') // only in memory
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
    if (!root) return undefined // this library names the root type after the schema's title
    const {flags} = checker.getDeclaredTypeOfSymbol(root)
    if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return 'the type is `any` or `unknown`'
  }
}

if (process.argv[2] === '--worker') await worker(process.argv[3])
else main(minimist(process.argv.slice(2), {string: ['report']}))
