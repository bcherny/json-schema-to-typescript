#!/usr/bin/env node
/**
 * Compiles every schema of SchemaStore, and checks the types against the valid and invalid example files that it keeps for
 * them, with the default options and with `additionalProperties: false`. Compares with baseline.json, which also says which
 * commit of SchemaStore to use, and baseline-closed.json. See README.md.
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
/** The same with `additionalProperties: false`: only the schemas for which that makes a difference */
const CLOSED = 'additionalProperties=false'
const CLOSED_BASELINE = join(__dirname, 'baseline-closed.json')
const CLOSED_KNOWN_REJECTIONS = join(__dirname, 'known-rejections-closed.json')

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
  const isForComparison = Boolean(args.compiler || args['self-contained'])
  const all = await conformance.runAll(groups, ['default', ...(isForComparison ? [] : [CLOSED])], {...args, suite: checkout})
  all.sort((a, b) => (a.id < b.id ? -1 : 1))
  console.log(`${all.length} results in ${((Date.now() - started) / 1000).toFixed(1)} s`)
  const rows = all.filter(_ => _.variant === 'default')
  const closed = all.filter(_ => _.variant === CLOSED)
  const totals = conformance.totals(rows)
  conformance.printTotals(totals)
  if (args.report) writeFileSync(args.report, JSON.stringify(all, null, 1))
  if (isForComparison) return
  const closedTotals = conformance.totals(closed)
  console.log('\nWith `additionalProperties: false`, and other properties than the schema lists in the valid files:')
  conformance.printTotals(closedTotals)

  if (args.latest && !args.update) return reportNew(rows, closed, baseline)

  const problems = args.filter
    ? []
    : [
        ...conformance.checkRejections(rows, groups, KNOWN_REJECTIONS),
        ...conformance.checkRejections(withoutExpected(closed), groups, CLOSED_KNOWN_REJECTIONS),
      ]
  if (args.update && all.every(_ => _.state === 'ok')) {
    const current = {
      '//': 'Written by `node test/schemastore/run.js --update`; compared row by row in CI. See test/schemastore/README.md.',
      commit,
      columns: ['valid files rejected', 'valid files', 'invalid files accepted', 'invalid files'],
      totals,
      groups: conformance.summaries(rows),
    }
    writeFileSync(BASELINE, conformance.stringify(current))
    const isChanged = ([id, counts]) => JSON.stringify(counts) !== JSON.stringify(current.groups[id])
    const changed = Object.fromEntries(Object.entries(conformance.summaries(closed)).filter(isChanged))
    writeFileSync(
      CLOSED_BASELINE,
      conformance.stringify({
        '//': 'As baseline.json, with `additionalProperties: false`: the schemas for which that makes a difference.',
        totals: closedTotals,
        groups: changed,
      }),
    )
    console.log('\nwrote test/schemastore/baseline.json and baseline-closed.json')
  }
  const closedBaseline = existsSync(CLOSED_BASELINE) ? JSON.parse(readFileSync(CLOSED_BASELINE, 'utf8')) : {}
  const areSame = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const matches =
    args.update ||
    conformance.compare(
      variant => (variant === CLOSED ? {...baseline.groups, ...closedBaseline.groups} : baseline.groups),
      all,
      Boolean(args.filter) || (areSame(baseline.totals, totals) && areSame(closedBaseline.totals, closedTotals)),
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

/**
 * The rows without the valid files that the type rejects only for a property that the schema doesn't list, as the option
 * is meant to, and those that the default type rejects too
 */
function withoutExpected(rows) {
  const known = JSON.parse(readFileSync(KNOWN_REJECTIONS, 'utf8'))
  return rows.map(row =>
    row.state === 'ok'
      ? {
          ...row,
          detail: {
            ...row.detail,
            rejectsValid: row.detail.rejectsValid.filter(_ => !_.isForOthers && !known[_.description]),
          },
        }
      : row,
  )
}

/** Schemas that broke since the baseline was recorded, or came with a problem. SchemaStore's other changes don't matter */
function reportNew(rows, closed, baseline) {
  const find = (rows, knownFile, suffix) => {
    const known = JSON.parse(readFileSync(knownFile, 'utf8'))
    return rows.flatMap(({id, state, detail}) =>
      state !== 'ok'
        ? baseline.groups[id] === state
          ? []
          : [`${id}${suffix}: ${state}, ${JSON.stringify(detail)}`]
        : detail.rejectsValid
            .filter(_ => !known[_.description])
            .map(_ => `${id}${suffix}: the type rejects a valid file, ${_.description}\n    ${_.message}`),
    )
  }
  const problems = [
    ...find(rows, KNOWN_REJECTIONS, ''),
    ...find(withoutExpected(closed), CLOSED_KNOWN_REJECTIONS, ` with ${CLOSED}`),
  ]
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
      otherKeys: true, // (in valid files, for `additionalProperties: false`)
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
