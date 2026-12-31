#!/usr/bin/env node
/**
 * Compiles every schema of SchemaStore, and checks the types against the valid and invalid example files that it keeps for
 * them. Compares with baseline.json, which also says which commit of SchemaStore to use. See README.md.
 *
 *   bun run build:server
 *   node test/schemastore/run.js               # check against the baseline (exit 1 on any difference)
 *   node test/schemastore/run.js --update      # rewrite the baseline
 *        [--latest]                            # with SchemaStore as it is now. Without --update, only new problems count
 *        [--filter <part of a schema's name>] [--jobs <n>] [--report <file>]
 *   node test/schemastore/run.js --self-contained [--compiler <module>#<export>] --report <file>
 *                                              # measure any library, for bench/compare
 */
const {execFileSync} = require('child_process')
const {existsSync, readdirSync, readFileSync, writeFileSync} = require('fs')
const {load: loadYaml} = require('js-yaml')
const minimist = require('minimist')
const {availableParallelism} = require('os')
const {extname, join} = require('path')
const {parse: parseToml} = require('smol-toml')
const conformance = require('../conformance/run')

const REPOSITORY = 'https://github.com/SchemaStore/schemastore'
/** Where SchemaStore serves its schemas */
const BASE = 'https://www.schemastore.org/'
const BASELINE = join(__dirname, 'baseline.json')
const KNOWN_REJECTIONS = join(__dirname, 'known-rejections.json')

module.exports = {REPOSITORY, loadSchemas}

if (require.main === module) {
  main().catch(e => {
    console.error(e)
    process.exit(1)
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {}
  const commit = args.latest ? latestCommit() : baseline.commit
  const checkout = conformance.fetchRepository(REPOSITORY, commit)
  const {groups, skipped, unread} = loadSchemas(checkout, args)
  console.log(`${groups.length} schemas of SchemaStore @ ${commit.slice(0, 7)}; ${skipped} need a file from elsewhere`)
  console.log(`Example files that can't be read: ${unread.join(', ') || 'none'}`)

  const started = Date.now()
  const rows = await conformance.runAll(groups, ['default'], {...args, suite: checkout})
  rows.sort((a, b) => (a.id < b.id ? -1 : 1))
  console.log(`${rows.length} results in ${((Date.now() - started) / 1000).toFixed(1)} s`)
  const totals = conformance.totals(rows)
  conformance.printTotals(totals)
  if (args.report) writeFileSync(args.report, JSON.stringify(rows, null, 1))
  if (args.compiler || args['self-contained']) return

  if (args.latest && !args.update) return reportNew(rows, baseline)

  const problems = args.filter ? [] : conformance.checkRejections(rows, groups, KNOWN_REJECTIONS)
  if (args.update && rows.every(_ => _.state === 'ok')) {
    const current = {
      '//': 'Written by `node test/schemastore/run.js --update`; compared row by row in CI. See test/schemastore/README.md.',
      commit,
      columns: ['valid files rejected', 'valid files', 'invalid files accepted', 'invalid files'],
      totals,
      groups: conformance.summaries(rows),
    }
    writeFileSync(BASELINE, conformance.stringify(current))
    console.log('\nwrote test/schemastore/baseline.json')
  }
  const matches =
    args.update ||
    conformance.compare(
      () => baseline.groups,
      rows,
      Boolean(args.filter) || JSON.stringify(baseline.totals) === JSON.stringify(totals),
      {...args, script: 'test/schemastore/run.js', baseline: BASELINE},
    )
  if (problems.length) {
    console.log('\nFAIL: fix these, or bring known-rejections.json up to date (see README.md):\n')
    problems.forEach(_ => console.log(_ + '\n'))
  }
  process.exit(matches && !problems.length ? 0 : 1)
}

function parseArgs(argv) {
  const defaults = {
    update: false,
    latest: false,
    'self-contained': false,
    jobs: Math.min(4, availableParallelism()),
    filter: '',
    report: '',
    compiler: '',
  }
  const args = minimist(argv, {
    default: defaults,
    boolean: ['update', 'latest', 'self-contained'],
    string: ['filter', 'report', 'compiler'],
  })
  const unknown = [...Object.keys(args).filter(_ => _ !== '_' && !(_ in defaults)), ...args._]
  if (unknown.length) throw new Error(`unknown arguments: ${unknown.join(' ')}; usage: see the header of ${__filename}`)
  if (args.update && (args.filter || args.compiler)) throw new Error('--update needs a full run of this library')
  return {...args, jobs: Math.max(1, Number(args.jobs) || 1)}
}

function latestCommit() {
  return execFileSync('git', ['ls-remote', REPOSITORY, 'HEAD'], {encoding: 'utf8'}).split('\t')[0]
}

/** Schemas that broke since the baseline was recorded, or came with a problem. SchemaStore's other changes don't matter */
function reportNew(rows, baseline) {
  const problems = rows.flatMap(({id, state, detail}) => {
    const was = baseline.groups[id]
    if (state !== 'ok') {
      return was === state ? [] : [`${id}: ${state}, ${JSON.stringify(detail)}`]
    }
    const known = JSON.parse(readFileSync(KNOWN_REJECTIONS, 'utf8'))
    return detail.rejectsValid
      .filter(_ => !known[_.description])
      .map(_ => `${id}: the type rejects a valid file, ${_.description}\n    ${_.message}`)
  })
  console.log(problems.length ? `\nFAIL: new problems on the latest schemas:\n\n${problems.join('\n\n')}` : '\nOK: nothing new')
  process.exit(problems.length ? 1 : 0)
}

/** Every schema that can be read without the network, with its example files */
function loadSchemas(checkout, {filter, names: only, 'self-contained': isSelfContained}) {
  const folder = join(checkout, 'src', 'schemas', 'json')
  const read = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\ufeff/, ''))
  const unread = []
  const names =
    only ??
    readdirSync(folder)
      .filter(_ => _.endsWith('.json') && _.includes(filter))
      .map(_ => _.slice(0, -5))
  const groups = names.map(name => {
    const file = join(folder, `${name}.json`)
    return canRead(checkout, file, read, isSelfContained) && {
      id: `schemastore/${name}`,
      description: `${name}.json`,
      schema: absolute(read(file)),
      tests: [
        ...loadFiles(checkout, 'test', name, true, unread),
        ...loadFiles(checkout, 'negative_test', name, false, unread),
      ],
    }
  })
  return {groups: groups.filter(Boolean), skipped: groups.filter(_ => !_).length, unread}
}

/** SchemaStore checks in its own CI that the files in `test` are valid, and those in `negative_test` aren't */
function loadFiles(checkout, folder, name, valid, unread) {
  const dir = join(checkout, 'src', folder, name)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .sort()
    .flatMap(file => {
      const parse = {'.json': JSON.parse, '.yaml': loadYaml, '.yml': loadYaml, '.toml': parseToml}[extname(file)]
      try {
        // (JSON has no dates, for example)
        const data = JSON.parse(JSON.stringify(parse(readFileSync(join(dir, file), 'utf8'))))
        return [{description: `${folder}/${name}/${file}`, data, valid}]
      } catch {
        unread.push(`${folder}/${name}/${file}`) // such as several documents in a YAML file
        return []
      }
    })
}

/** Whether all `$ref`s lead to other schemas here, or, if it `isSelfContained`, are all like `#/definitions/foo` */
function canRead(checkout, file, read, isSelfContained) {
  const files = new Set([file])
  for (const one of files) {
    const schema = read(one)
    const ids = new Set(idsOf(schema))
    for (const ref of refsOf(schema)) {
      const url = new URL(ref, BASE).href
      if (ids.has(url.split('#')[0]) && !isSelfContained) continue
      const other = conformance.metaschemaFile(url) ?? conformance.schemaStoreFile(checkout, url)
      if (!other || isSelfContained) return false
      files.add(other)
    }
  }
  return true
}

/** The addresses that a schema, and those in it, say they have */
function idsOf(schema) {
  if (!schema || typeof schema !== 'object') return []
  const own = [schema.$id, schema.id].filter(_ => typeof _ === 'string' && URL.canParse(_)).map(_ => _.split('#')[0])
  return [...own, ...Object.values(schema).flatMap(idsOf)]
}

/** The addresses in the `$ref`s of a schema, but not `#/definitions/foo` */
function refsOf(schema) {
  if (!schema || typeof schema !== 'object') return []
  const own = typeof schema.$ref === 'string' && !schema.$ref.startsWith('#') ? [schema.$ref] : []
  return [...own, ...Object.values(schema).flatMap(refsOf)]
}

/** The schema as it is on the web, where `./foo.json` leads to another one */
function absolute(schema) {
  if (Array.isArray(schema)) return schema.map(absolute)
  if (!schema || typeof schema !== 'object') return schema
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [
      key,
      key === '$ref' && typeof value === 'string' && !value.startsWith('#') ? new URL(value, BASE).href : absolute(value),
    ]),
  )
}
