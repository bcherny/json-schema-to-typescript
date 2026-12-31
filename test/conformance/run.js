#!/usr/bin/env node
/**
 * Spec-conformance gate: push every JSON-Schema-Test-Suite group (and a fixed,
 * seeded set of recombinations of them, see mutate.js) through compile() and the
 * TypeScript compiler, count for each group how many spec-valid instances the
 * generated type rejects and how many spec-invalid ones it accepts, and compare
 * with test/conformance/baseline.json. The same groups are then compiled under each
 * option set in variants.js; the groups an option set changes are compared with
 * test/conformance/baseline-options.json. The same goes for the metaschemas, documents/ and files/. See README.md.
 *
 *   bun run build:server
 *   node test/conformance/run.js               # check against the baselines (exit 1 on any difference)
 *   node test/conformance/run.js --update      # rewrite the baselines
 *        [--suite <JSON-Schema-Test-Suite checkout>] [--jobs <n>] [--filter <substring of a group id>]
 *        [--variant <name in variants.js>] [--report <file>]
 *   node test/conformance/run.js --compiler <module>#<export> --report <file>
 *                                              # measure another compiler, for bench/compare
 *
 * Without --suite the suite is fetched once, at the pinned commit, into
 * node_modules/.cache/. --report writes every group's row, with the offending
 * instances and compiler messages, as JSON (for an option set, only the rows that
 * differ from the defaults).
 */
const {execFileSync, fork} = require('child_process')
const {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} = require('fs')
const minimist = require('minimist')
const {availableParallelism} = require('os')
const {basename, join, relative, resolve} = require('path')
const {VARIANTS, assertCovered} = require('./variants')

const SUITE_REPO = 'https://github.com/json-schema-org/JSON-Schema-Test-Suite'
const SUITE_COMMIT = '3c25e5f709192aadf67cf7f2eb19771a57131fec'
const DRAFTS = ['draft4', 'draft6', 'draft7', 'draft2019-09', 'draft2020-12']
const $SCHEMAS = {
  draft4: 'http://json-schema.org/draft-04/schema#',
  draft6: 'http://json-schema.org/draft-06/schema#',
  draft7: 'http://json-schema.org/draft-07/schema#',
  'draft2019-09': 'https://json-schema.org/draft/2019-09/schema',
  'draft2020-12': 'https://json-schema.org/draft/2020-12/schema',
}
// The suite's optional tests that say something about types. README.md says why the others are left out.
const OPTIONAL = ['anchor', 'cross-draft', 'dynamicRef', 'id', 'refOfUnknownKeyword', 'unknownKeyword']
const MUTATION_SEED = 1
const MUTATION_COUNT = 1000
const BASELINE = join(__dirname, 'baseline.json')
const OPTIONS_BASELINE = join(__dirname, 'baseline-options.json')
const DEFAULT = 'default' // the variant that baseline.json records
// These run with the default options only: README.md says why
const onlyWithDefaults = id => /^(metaschemas|files)\//.test(id)
const COLUMNS = ['valid instances rejected', 'valid instances', 'invalid instances accepted', 'invalid instances']

const ROOT = join(__dirname, '..', '..')
const GROUP_TIMEOUT_MS = 30_000 // a suite schema compiles in milliseconds; this only has to tell a hang from a slow machine
const BATCH = 40 // groups, under every variant, per compile + type-check round trip in a worker

if (require.main === module) {
  if (process.argv[2] === '--worker') worker(process.argv[3], process.argv[4])
  else
    main().catch(e => {
      console.error(e)
      process.exit(1)
    })
}

// --------------------------------------------------------------------------- parent

function parseArgs(argv) {
  const defaults = {update: false, suite: '', jobs: Math.min(4, availableParallelism()), filter: '', variant: '', report: '', compiler: ''}
  const args = minimist(argv, {default: defaults, boolean: ['update'], string: ['suite', 'filter', 'variant', 'report', 'compiler']})
  const unknown = Object.keys(args)
    .filter(k => k !== '_' && !(k in defaults))
    .concat(args._)
  if (unknown.length) throw new Error(`unknown arguments: ${unknown.join(' ')}; usage: see the header of ${__filename}`)
  if (args.variant && !VARIANTS[args.variant])
    throw new Error(`unknown variant ${args.variant}; there are: ${Object.keys(VARIANTS).join(', ')}`)
  if (args.compiler && !args.report) throw new Error('--compiler needs --report: the baselines are only for this library')
  return {...args, suite: args.suite ? resolve(args.suite) : fetchSuite(), jobs: Math.max(1, Number(args.jobs) || 1)}
}

function fetchSuite() {
  return fetchRepository(SUITE_REPO, SUITE_COMMIT)
}

/** Downloads a commit once, into node_modules/.cache/. Returns where it is */
function fetchRepository(url, commit) {
  const dir = join(ROOT, 'node_modules', '.cache', `${basename(url)}-${commit.slice(0, 7)}`)
  if (existsSync(join(dir, '.done'))) return dir
  console.log(`fetching ${url} @ ${commit.slice(0, 7)} into ${dir}`)
  mkdirSync(dir, {recursive: true})
  // (a git hook sets these, and then git would change your repository instead)
  const {GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, ...env} = process.env
  const git = (...argv) => execFileSync('git', argv, {cwd: dir, env, stdio: ['ignore', 'ignore', 'inherit']})
  git('init', '-q')
  // a required CI job should not go red on one dropped connection
  for (let attempt = 1; ; attempt++) {
    try {
      git('fetch', '-q', '--depth', '1', url, commit)
      break
    } catch (e) {
      if (attempt === 4) throw e
      console.log(`fetch failed (attempt ${attempt} of 4); retrying in ${5 * attempt} s`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000 * attempt)
    }
  }
  git('checkout', '-q', '--force', '--detach', 'FETCH_HEAD')
  writeFileSync(join(dir, '.done'), '')
  return dir
}

/** Every top-level test file of every draft, or those of the optional ones in a list, one entry per group, in a stable order. */
function loadSuite(suite, optional) {
  const groups = []
  for (const draft of DRAFTS) {
    const dir = join(suite, 'tests', draft)
    const files = optional
      ? optional.map(name => `optional/${name}.json`).filter(f => existsSync(join(dir, f)))
      : readdirSync(dir).filter(f => f.endsWith('.json'))
    for (const file of files.sort()) {
      JSON.parse(readFileSync(join(dir, file), 'utf8')).forEach((g, index) =>
        groups.push({
          id: `${draft}/${file}#${index}`,
          draft,
          file,
          index,
          description: g.description,
          schema: g.schema,
          tests: g.tests,
        }),
      )
    }
  }
  return groups
}

/** Where the metaschema with a URL is, if it is one */
function metaschemaFile(url) {
  const [, name, path] = url.match(/^https?:\/\/json-schema\.org\/(draft-0\d(?=\/schema)|draft\/([^#]*))/) ?? []
  const file = name && join(__dirname, 'metaschemas', `${path ?? name}.json`)
  return file && existsSync(file) ? file : undefined
}

/** Where the schema with a URL is in a checkout of SchemaStore, if it is one: see test/schemastore */
function schemaStoreFile(checkout, url) {
  const [, name] = url.match(/^https?:\/\/(?:json|www)\.schemastore\.org\/([\w.-]+?)(?:\.json)?(?:#.*)?$/) ?? []
  const file = name && join(checkout, 'src', 'schemas', 'json', `${name}.json`)
  return file && existsSync(file) ? file : undefined
}

/** Each draft's metaschema, which describes schemas, with every schema that the suite has for that draft as a valid value. */
function loadMetaschemas(suite) {
  return DRAFTS.map(draft => ({
    id: `metaschemas/${draft}`,
    description: `the suite's schemas are valid ${draft} schemas`,
    schema: JSON.parse(readFileSync(metaschemaFile($SCHEMAS[draft]), 'utf8')),
    tests: suite.filter(g => g.draft === draft).map(g => ({data: g.schema, valid: true})),
  }))
}

function readFolder(folder) {
  const dir = join(__dirname, folder)
  return readdirSync(dir)
    .sort()
    .map(file => JSON.parse(readFileSync(join(dir, file), 'utf8')))
}

/** Published schemas, with the example documents of the projects that publish them: see update-fixtures.js */
function loadDocuments() {
  return readFolder('documents').map(({description, schema, tests}) => ({
    id: `documents/${description}`,
    description: `${description} documents`,
    schema,
    tests,
  }))
}

/** Schemas of the corpus, with real files for them: see update-fixtures.js */
function loadFiles() {
  return readFolder('files').flatMap(({description, schemaFile, otherKeys, tests}) => {
    const schema = JSON.parse(readFileSync(join(ROOT, schemaFile), 'utf8'))
    // Nobody but us says whether a real file is valid, so have a validator confirm it
    const validate = validator(schema)
    for (const {description, data, valid} of tests)
      if (validate(data) !== valid)
        throw new Error(`${description} is ${valid ? 'invalid' : 'valid'}, says Ajv: ${JSON.stringify(validate.errors)}`)
    const group = {id: `files/${description}`, description: `real ${description} files`, schema, tests}
    return otherKeys ? [group, checkOtherKeys(group, otherKeys)] : [group]
  })
}

/** The value of every key that the schema has no name or pattern for, against the definition that they all follow */
function checkOtherKeys({id, description, schema, tests}, $ref) {
  const {$schema, definitions, properties, patternProperties} = schema
  const patterns = Object.keys(patternProperties ?? {}).map(p => new RegExp(p, 'u'))
  const own = {$schema, definitions, allOf: [{$ref}]}
  const validate = validator(own)
  return {
    id: `${id}/${basename($ref)}`,
    description: `each ${basename($ref)} in ${description}`,
    schema: own,
    tests: tests.flatMap(t =>
      Object.entries(t.data)
        .filter(([key]) => !Object.hasOwn(properties, key) && !patterns.some(p => p.test(key)))
        .map(([key, data]) => ({description: `${t.description} ${key}`, data, valid: validate(data)})),
    ),
  }
}

function validator(schema) {
  const {default: Ajv} = schema.$schema.includes('2020-12') ? require('ajv/dist/2020') : require('ajv')
  return new Ajv({strict: false, validateFormats: false}).compile(schema)
}

/**
 * Every valid file has to fit its type, or be in known-rejections.json with the reason. The baseline
 * only has counts, which `--update` would raise without a word. Returns what is wrong, a line for each.
 */
function checkRejections(rows, files, knownFile = join(__dirname, 'known-rejections.json')) {
  const known = JSON.parse(readFileSync(knownFile, 'utf8'))
  const problems = []
  for (const row of rows.filter(r => files.some(f => f.id === r.id))) {
    if (row.state !== 'ok') {
      problems.push(`${row.id}: ${row.state}, ${JSON.stringify(row.detail)}`)
      continue
    }
    const rejected = new Map(row.detail.rejectsValid.map(f => [f.description, f.message]))
    for (const [name, message] of rejected)
      if (!known[name]) problems.push(`${row.id}: the type rejects a valid file, ${name}\n    ${message}`)
    for (const {description} of files.find(f => f.id === row.id).tests)
      if (known[description] && !rejected.has(description))
        problems.push(`${row.id}: the type now accepts ${description}; remove it from known-rejections.json`)
  }
  const names = new Set(files.flatMap(f => f.tests.filter(t => t.valid).map(t => t.description)))
  for (const name of Object.keys(known))
    if (!names.has(name)) problems.push(`known-rejections.json lists ${name}, which is not a valid file here`)
  return problems
}

/**
 * Neither the suite's draft 4, 6 and 7 schemas nor the recombinations say which draft they are for.
 * Adds it, so that each is compiled as its own draft. A boolean schema has no room for a `$schema`.
 */
function declareDraft(group) {
  const $schema = $SCHEMAS[group.id.split('/')[0]]
  return $schema && typeof group.schema === 'object' ? {...group, schema: {$schema, ...group.schema}} : group
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.update && (args.filter || args.variant))
    throw new Error('--update needs a full run; drop --filter and --variant')
  assertCovered(require(join(ROOT, 'dist', 'src')).DEFAULT_OPTIONS)
  const suite = loadSuite(args.suite)
  const {mutate} = require('./mutate')
  const mutations = mutate(suite, {seed: MUTATION_SEED, count: MUTATION_COUNT})
  const optional = loadSuite(args.suite, OPTIONAL)
  const metaschemas = loadMetaschemas([...suite, ...optional])
  const documents = loadDocuments()
  const files = loadFiles()
  const own = loadOwnGroups()
  const all = args.compiler ? suite : [...metaschemas, ...documents, ...files, ...suite, ...optional, ...mutations, ...own]
  const groups = all.map(declareDraft).filter(g => !args.filter || g.id.includes(args.filter))
  const variants = args.compiler ? [DEFAULT] : args.variant ? [...new Set([DEFAULT, args.variant])] : Object.keys(VARIANTS)
  console.log(
    `${suite.length} suite groups + ${optional.length} optional + ${mutations.length} recombinations + ` +
      `${metaschemas.length} metaschemas + ${documents.length} document sets + ${files.length} sets of real files + ${own.length} of our own` +
      `${args.filter ? `, ${groups.length} selected` : ''}; ${variants.length} option sets; ${args.jobs} workers`,
  )

  const started = Date.now()
  const rows = await runAll(groups, variants, args)
  rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  console.log(`${rows.length} results in ${((Date.now() - started) / 1000).toFixed(1)} s`)
  const byVariant = new Map(variants.map(v => [v, rows.filter(r => r.variant === v)]))
  const defaults = byVariant.get(DEFAULT)
  const header = {suite: SUITE_COMMIT, mutations: {seed: MUTATION_SEED, count: MUTATION_COUNT}}
  const current = {
    '//': 'Written by `node test/conformance/run.js --update`; compared row by row in CI. See test/conformance/README.md.',
    ...header,
    columns: COLUMNS,
    totals: totals(defaults),
    groups: summaries(defaults),
  }
  if (args.report) {
    const reported = rows.filter(r => r.variant === DEFAULT || !same(summary(r), current.groups[r.id]))
    writeFileSync(args.report, JSON.stringify(reported, null, 1))
  }
  printTotals(current.totals)
  if (args.compiler) return
  for (const v of variants) if (v !== DEFAULT) printVariant(v, byVariant.get(v), current.groups)

  const problems = checkRejections(defaults, files)
  const fail = () => {
    console.log(`\nFAIL: real files and their types are not as known-rejections.json says (see README.md):\n`)
    problems.forEach(p => console.log(p + '\n'))
    process.exit(1)
  }

  if (args.update) {
    if (problems.length) fail() // before it is recorded
    writeFileSync(BASELINE, stringify(current))
    const changed = v => Object.entries(summaries(byVariant.get(v))).filter(([id, s]) => !same(s, current.groups[id]))
    writeFileSync(
      OPTIONS_BASELINE,
      stringifyOptions({
        '//': 'Written by `node test/conformance/run.js --update`: per option set in variants.js, the groups whose result is not the one in baseline.json.',
        ...header,
        variants: Object.fromEntries(
          variants.filter(v => v !== DEFAULT).map(v => [v, Object.fromEntries(changed(v))]),
        ),
      }),
    )
    console.log(`\nwrote ${show(BASELINE)} and ${show(OPTIONS_BASELINE)}`)
    return
  }

  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'))
  const options = JSON.parse(readFileSync(OPTIONS_BASELINE, 'utf8'))
  if ([baseline, options].some(b => b.suite !== header.suite || !same(b.mutations, header.mutations))) {
    console.log(`\nFAIL: the baselines were recorded for another suite commit or mutation seed; ${RERECORD}`)
    process.exit(1)
  }
  if (!same(Object.keys(options.variants), Object.keys(VARIANTS).filter(v => v !== DEFAULT))) {
    console.log(`\nFAIL: ${show(OPTIONS_BASELINE)} does not list the option sets in variants.js; ${RERECORD}`)
    process.exit(1)
  }
  const expected = v => (v === DEFAULT ? baseline.groups : {...baseline.groups, ...options.variants[v]})
  const totalsMatch = Boolean(args.filter) || same(baseline.totals, current.totals)
  const matches = compare(expected, rows, totalsMatch, args)
  if (problems.length) fail()
  process.exit(matches ? 0 : 1)
}

const RERECORD = 're-record them with `node test/conformance/run.js --update`.'
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const show = file => relative(ROOT, file).replace(/\\/g, '/')

/** Schemas the suite has no reason to contain, for keywords and names that only matter to an option: see options.json */
function loadOwnGroups() {
  return JSON.parse(readFileSync(join(__dirname, 'options.json'), 'utf8')).map(g => ({
    ...g,
    id: `options/${g.description}`,
  }))
}

const summaries = rows => Object.fromEntries(rows.map(r => [r.id, summary(r)]))

/** What the baseline records for a group: its four counts, or the name of the state that prevented counting. */
const summary = row => (row.state === 'ok' ? row.counts : row.state)

function totals(rows) {
  const t = {groups: rows.length, crash: 0, 'invalid-output': 0, timeout: 0}
  COLUMNS.forEach(c => (t[c] = 0))
  for (const r of rows) {
    if (r.state !== 'ok') t[r.state]++
    else COLUMNS.forEach((c, i) => (t[c] += r.counts[i]))
  }
  return t
}

function printTotals(t) {
  console.log(
    `\n${t.groups} groups: ${t.crash} do not compile, ${t['invalid-output']} compile to TypeScript that does not type-check` +
      (t.timeout ? `, ${t.timeout} timed out` : '') +
      `;\nof the rest, ${t[COLUMNS[0]]} of ${t[COLUMNS[1]]} valid instances are rejected by the generated type ` +
      `and ${t[COLUMNS[2]]} of ${t[COLUMNS[3]]} invalid instances are accepted.`,
  )
}

/** How an option set differs from the defaults, in one line */
function printVariant(variant, rows, defaults) {
  const n = {crash: 0, invalid: 0, rejects: 0, accepts: 0}
  for (const row of rows) {
    const was = defaults[row.id],
      now = summary(row)
    if (same(was, now)) continue
    if (now === 'crash' || now === 'timeout') n.crash++
    else if (now === 'invalid-output') n.invalid++
    else if (Array.isArray(was)) {
      if (now[0] > was[0]) n.rejects++
      if (now[2] > was[2]) n.accepts++
    }
  }
  console.log(
    `  ${variant}: against the defaults, ${n.crash} more groups do not compile, ${n.invalid} more do not type-check, ` +
      `${n.rejects} reject more valid instances, ${n.accepts} accept more invalid ones`,
  )
}

const entries = (groups, indent) =>
  Object.entries(groups)
    .map(([id, v]) => `${indent}${JSON.stringify(id)}: ${JSON.stringify(v)}`)
    .join(',\n')

/** One row per line, so a baseline update reads as a diff. */
function stringify({groups, ...head}) {
  return JSON.stringify(head, null, 2).replace(/\n}$/, `,\n  "groups": {\n${entries(groups, '    ')}\n  }\n}\n`)
}

function stringifyOptions({variants, ...head}) {
  const blocks = Object.entries(variants).map(([name, groups]) =>
    Object.keys(groups).length
      ? `    ${JSON.stringify(name)}: {\n${entries(groups, '      ')}\n    }`
      : `    ${JSON.stringify(name)}: {}`,
  )
  return JSON.stringify(head, null, 2).replace(/\n}$/, `,\n  "variants": {\n${blocks.join(',\n')}\n  }\n}\n`)
}

/**
 * Regressions (a group got worse) and improvements (it got better) both fail the
 * job: the first because that is the point, the second so the baseline keeps
 * saying what master actually does. Prints what moved; returns true if nothing did.
 */
function compare(expected, rows, totalsMatch, {filter, script = 'test/conformance/run.js', baseline = BASELINE}) {
  const worse = [],
    better = [],
    gone = []
  const defaults = new Map(rows.filter(r => r.variant === DEFAULT).map(r => [r.id, summary(r)]))
  let alike = 0 // results that moved exactly as the same group did under the defaults
  const seen = new Map() // variant -> ids in this run
  for (const row of rows) {
    if (!seen.has(row.variant)) seen.set(row.variant, {was: expected(row.variant), ids: new Set()})
    const {was: groups, ids} = seen.get(row.variant)
    ids.add(row.id)
    const was = groups[row.id],
      now = summary(row)
    if (was === undefined) gone.push(`${label(row)}: not in the baseline`)
    else if (same(was, now)) continue
    else if (row.variant !== DEFAULT && same(was, expected(DEFAULT)[row.id]) && same(now, defaults.get(row.id))) alike++
    else (isWorse(was, now) ? worse : better).push(describe(row, was, now))
  }
  if (!filter)
    for (const [v, {was, ids}] of seen)
      for (const id of Object.keys(was))
        if (!ids.has(id) && (v === DEFAULT || !onlyWithDefaults(id))) gone.push(`${label({id, variant: v})}: in the baseline but not in this run`)

  if (!worse.length && !better.length && !gone.length) {
    // the rows all match, so totals that do not were edited or merged by hand
    if (!totalsMatch) {
      console.log(`\nFAIL: every group matches ${show(baseline)} but its "totals" do not add up;`)
      console.log(`re-record it with \`node ${script} --update\` rather than editing it.`)
      return false
    }
    console.log(`\nOK: all ${rows.length} results match the baselines`)
    return true
  }
  const annotate = process.env.GITHUB_ACTIONS
    ? (level, s) => console.log(`::${level}::${s.replace(/\n/g, '%0A')}`)
    : () => {}
  if (worse.length) {
    console.log(`\nFAIL: ${worse.length} result(s) regressed against the baseline:\n`)
    worse.forEach(s => console.log(s + '\n'))
    annotate('error', `${script}: ${worse.length} result(s) regressed, first: ${worse[0].split('\n')[0]}`)
  }
  if (better.length) {
    console.log(`\n${worse.length ? 'Also, ' : 'FAIL: '}${better.length} result(s) improved on the baseline:\n`)
    better.forEach(s => console.log(s + '\n'))
    if (!worse.length) {
      console.log(`That is good news, but the baseline has to say so: run \`node ${script} --update\``)
      console.log('(after `bun run build:server`) and commit the baselines with this change.')
      annotate(
        'error',
        `${script}: ${better.length} result(s) improved; re-record the baselines (see the job log)`,
      )
    }
  }
  if (alike) console.log(`\n${alike} more result(s) moved under an option set just as they did under the defaults.`)
  if (gone.length) {
    console.log(`\nFAIL: the set of groups changed (${gone.length}); re-record the baseline with --update:\n`)
    gone.slice(0, 20).forEach(s => console.log('  ' + s))
  }
  return false
}

const RANK = {ok: 0, 'invalid-output': 1, crash: 2, timeout: 3}
function isWorse(was, now) {
  if (Array.isArray(was) && Array.isArray(now)) {
    return now[0] > was[0] || now[2] > was[2] || now[1] < was[1] || now[3] < was[3]
  }
  return RANK[Array.isArray(now) ? 'ok' : now] > RANK[Array.isArray(was) ? 'ok' : was]
}

const label = row => (row.variant === DEFAULT ? row.id : `[${row.variant}] ${row.id}`)

function describe(row, was, now) {
  const score = v => (Array.isArray(v) ? `rejects ${v[0]}/${v[1]} valid, accepts ${v[2]}/${v[3]} invalid` : v)
  let s = `${label(row)} (${row.description})\n    was: ${score(was)}\n    now: ${score(now)}`
  if (row.state === 'crash' || row.state === 'timeout') s += `\n    ${row.detail.message}`
  if (row.state === 'invalid-output') s += row.detail.diagnostics.map(d => `\n    ${d}`).join('')
  if (row.state === 'ok' && Array.isArray(was)) {
    const show = f => (/^(files|schemastore)\//.test(row.id) ? f.description : JSON.stringify(f.data)) // files are long
    if (now[0] > was[0])
      s += row.detail.rejectsValid.map(f => `\n    rejects ${show(f)}: ${f.message}`).join('')
    if (now[2] > was[2]) s += row.detail.acceptsInvalid.map(f => `\n    accepts ${show(f)}`).join('')
  }
  return s
}

/**
 * Hand every group under every variant to `jobs` worker processes, BATCH groups or one large one at a time; a
 * worker that goes quiet is killed and replaced.
 */
function runAll(groups, variants, args) {
  const queue = groups.flatMap(g => (onlyWithDefaults(g.id) ? [DEFAULT] : variants).map(variant => ({...g, variant})))
  const rows = []
  let live = 0
  return new Promise(done => {
    const spawn = () => {
      live++
      const child = fork(__filename, ['--worker', args.suite, args.compiler], {stdio: ['ignore', 'inherit', 'inherit', 'ipc']})
      let batch = [],
        current = null,
        checking = false,
        timer = null
      const feed = () => {
        const [first] = queue
        const alone = first && (first.alone || /^(metaschemas|documents|files)\//.test(first.id)) // takes seconds
        batch = queue.splice(0, alone ? queue.filter(g => g.id === first.id).length : BATCH * variants.length)
        child.send(batch.length ? {type: 'batch', groups: batch} : {type: 'done'})
      }
      const hung = () => {
        child.removeAllListeners('exit')
        child.kill('SIGKILL')
        live--
        // A batch is type-checked as a whole. If that hangs, check its groups one by one to find the one that does
        if (checking && batch.some(g => g.id !== batch[0].id)) {
          queue.unshift(...batch.map(g => ({...g, alone: true})))
          return spawn()
        }
        // Its other option sets likely hang too, and waiting for each would outlast the CI job
        const message = `no answer within ${GROUP_TIMEOUT_MS / 1000} s while ${checking ? 'type-checking' : 'compiling'} this group with: ${current.variant}`
        for (const {id, variant, description} of batch.filter(g => g.id === current.id))
          rows.push({id, variant, description, state: 'timeout', detail: {message}})
        queue.unshift(...batch.filter(g => g.id !== current.id)) // the rest of its batch goes back on the queue
        spawn()
      }
      child.on('message', m => {
        clearTimeout(timer)
        if (m.type === 'start') {
          current = batch[m.index]
          checking = false
          timer = setTimeout(hung, GROUP_TIMEOUT_MS)
        } else if (m.type === 'check') {
          checking = true
          timer = setTimeout(hung, GROUP_TIMEOUT_MS)
        } else if (m.type === 'rows') {
          rows.push(...m.rows)
          current = null
          feed()
        }
      })
      child.on('exit', code => {
        clearTimeout(timer)
        live--
        if (batch.length && code !== 0) throw new Error(`worker exited with ${code} mid-batch`)
        if (!live && !queue.length) done(rows)
      })
      feed()
    }
    for (let i = 0; i < Math.min(args.jobs, Math.max(1, Math.ceil(groups.length / BATCH))); i++) spawn()
  })
}

// --------------------------------------------------------------------------- worker

function worker(suite, compiler) {
  const ts = require('typescript')
  const {compile} = require(join(ROOT, 'dist', 'src'))
  // The root has to be called `Root` whatever `$id` it declares, and nothing on a schema says that it
  // is the root: note each one as the normalizer is handed it, for `customName` below to recognise.
  // A root of several types at once (`allOf` next to `properties`, say) comes back split, with the
  // type that is declared in its `Intersection`; naming the rest too would declare a `Root1`.
  const normalizer = require(join(ROOT, 'dist', 'src', 'normalizer'))
  const {normalize} = normalizer
  const {Intersection} = require(join(ROOT, 'dist', 'src', 'types', 'JSONSchema'))
  // `customName` gets a copy of such a root, in one piece again: one with all that both halves have.
  const roots = new Set()
  let halves = []
  const isRoot = schema =>
    roots.has(schema) ||
    (halves.length > 0 &&
      halves[1].$id === schema.$id &&
      // (in lists, it gets the members as they are in the document)
      Object.keys(halves[0]).every(key => /^(any|one)Of$/.test(key) || schema[key] === halves[0][key]))
  normalizer.normalize = (root, ...rest) => {
    roots.add(root)
    const normalized = normalize(root, ...rest)
    if (normalized[Intersection]) {
      roots.clear()
      roots.add(normalized[Intersection])
    }
    halves = normalized[Intersection] ? [normalized, normalized[Intersection]] : []
    return normalized
  }
  const check = typeChecker(ts)

  // Remote $refs in the suite point at http://localhost:1234/, which is its remotes/ directory.
  // Validators know the metaschemas; we are given them. Nothing else is served.
  const remotes = {
    order: 1,
    canRead: /^https?:\/\//i,
    read({url}) {
      const m = url.match(/^https?:\/\/localhost:1234\/([^#]*)/)
      if (m) return readFileSync(join(suite, 'remotes', decodeURIComponent(m[1])))
      const metaschema = metaschemaFile(url)
      if (metaschema) return readFileSync(metaschema)
      const schema = schemaStoreFile(suite, url)
      if (schema) return readFileSync(schema)
      throw new Error(`remote ${url} is not part of the test suite`)
    },
  }
  const harnessOptions = {
    bannerComment: '',
    customName: schema => (isRoot(schema) ? 'Root' : undefined),
    cwd: join(suite, 'remotes') + '/',
    $refOptions: {resolve: {file: false, http: false, suite: remotes}},
  }

  let compileGroup = g => compile(g.schema, 'Root', {...harnessOptions, ...VARIANTS[g.variant]})
  if (compiler) {
    // Another library: `compiler` is "<module>#<export>", a function that takes a group and
    // returns TypeScript source that exports `Root`
    const [file, name] = compiler.split(/#(?=[^#]*$)/) // the path may have a # too
    compileGroup = require(resolve(file))[name]
    if (!compileGroup) throw new Error(`${file} doesn't export ${name}`)
  }

  process.on('message', async m => {
    if (m.type === 'done') return process.exit(0)
    const rows = []
    const sources = new Map() // `${n}/out.ts` is result n's output, `${n}/instances.ts` its instances, one per line
    // Most options leave most groups alone: a group that comes out the same under several
    // variants is type-checked once, as the first of them. `sameAs[n]` is that one's index.
    const sameAs = []
    const firstWith = new Map()
    for (const [n, g] of m.groups.entries()) {
      process.send({type: 'start', index: n})
      const row = {id: g.id, variant: g.variant, description: g.description, state: 'ok'}
      rows.push(row)
      sameAs.push(n)
      let output
      try {
        roots.clear()
        output = await compileGroup(g)
      } catch (e) {
        row.state = 'crash'
        row.detail = {
          message: String((e && e.message) || e)
            .split('\n')[0]
            .slice(0, 200),
        }
        continue
      }
      const key = JSON.stringify([g.id, output])
      if (firstWith.has(key)) {
        sameAs[n] = firstWith.get(key)
        continue
      }
      firstWith.set(key, n)
      sources.set(`${n}/out.ts`, output)
      const type = /^export (const )?enum /m.test(output) ? 'EnumValues<Root>' : 'Root'
      // A valid file can have properties that the schema doesn't list. The option forbids them on purpose, so let them
      // pass, to see what else is wrong: TypeScript doesn't look for them in an argument that a type parameter is for.
      const mayHaveOthers = g.otherKeys && VARIANTS[g.variant].additionalProperties === false
      const instances = g.tests.map((t, i) =>
        mayHaveOthers && t.valid ? `fits(${literal(t.data)})` : `export const v${i}: ${type} = ${literal(t.data)}`,
      )
      const fits = `declare function fits<T extends ${type}>(value: T): void`
      sources.set(
        `${n}/instances.ts`,
        [`import type {Root} from './out'; ${ENUM_VALUES}; ${mayHaveOthers ? fits : ''}`, ...instances].join('\n'),
      )
    }
    process.send({type: 'check'})
    const diagnostics = check(sources)
    for (const [n, row] of rows.entries()) {
      if (row.state !== 'ok') continue
      if (sameAs[n] !== n) {
        const {state, detail, counts} = rows[sameAs[n]]
        Object.assign(row, {state, detail, counts})
        continue
      }
      const own = diagnostics.get(`${n}/out.ts`)
      if (own.length || !/^export (interface|type|enum|const enum) Root\b/m.test(sources.get(`${n}/out.ts`))) {
        row.state = 'invalid-output'
        row.detail = {
          diagnostics: own.length ? own.slice(0, 5).map(d => d.message) : ['no `Root` declaration in the output'],
        }
        continue
      }
      const rejected = new Map() // instance index -> first diagnostic
      for (const d of diagnostics.get(`${n}/instances.ts`))
        if (d.line > 0 && !rejected.has(d.line - 1)) rejected.set(d.line - 1, d)
      const {tests} = m.groups[n]
      row.detail = {rejectsValid: [], acceptsInvalid: []}
      tests.forEach((t, i) => {
        if (t.valid && rejected.has(i)) {
          const {message, isExtraProperty, hasOnlyExtraProperties} = rejected.get(i)
          const isForOthers = isExtraProperty || hasOnlyExtraProperties
          row.detail.rejectsValid.push({description: t.description, data: t.data, message, isForOthers})
        }
        if (!t.valid && !rejected.has(i)) row.detail.acceptsInvalid.push({description: t.description, data: t.data})
      })
      const valid = tests.filter(t => t.valid).length
      row.counts = [row.detail.rejectsValid.length, valid, row.detail.acceptsInvalid.length, tests.length - valid]
    }
    process.send({type: 'rows', rows})
  })
}

/**
 * TypeScript never takes the literal "a" for a member of an `enum` whose value is "a". To see
 * whether an enum holds the right values all the same, instances are checked against the type
 * with each enum replaced by the union of its values. On one line, since line 0 is the preamble.
 */
const ENUM_VALUES =
  'type EnumValues<T> = unknown extends T ? T : T extends string ? `${T}` ' +
  ': T extends number ? (`${T}` extends `${infer N extends number}` ? N : never) ' +
  ': T extends object ? {[K in keyof T]: EnumValues<T[K]>} : T'

/** JSON is valid TypeScript, except that U+2028/9 may not appear raw in a string literal before ES2019. */
const literal = data =>
  JSON.stringify(data)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')

/**
 * Type-check a set of in-memory files as one program (strict, without the DOM's types) and
 * return the diagnostics per file. Each group is its own directory with its own
 * modules, so groups cannot see each other; sharing the program just saves setup,
 * as does parsing the lib files once per worker rather than once per program.
 */
function typeChecker(ts) {
  const options = {strict: true, noEmit: true, types: [], lib: ['lib.es2022.d.ts']}
  const VROOT = '/conformance/'
  const host = ts.createCompilerHost(options)
  const {getSourceFile, fileExists, directoryExists} = host
  const libs = new Map()
  let files = new Map() // path -> SourceFile, for the current call
  host.getCurrentDirectory = () => VROOT
  host.fileExists = f => files.has(f) || fileExists.call(host, f)
  host.directoryExists = d => VROOT.startsWith(d) || files.has(d + '/out.ts') || directoryExists.call(host, d)
  host.getSourceFile = (f, ...rest) => {
    if (files.has(f)) return files.get(f)
    if (!libs.has(f)) libs.set(f, getSourceFile.call(host, f, ...rest))
    return libs.get(f)
  }
  return sources => {
    files = new Map(
      [...sources].map(([name, text]) => [
        VROOT + name,
        ts.createSourceFile(VROOT + name, text, ts.ScriptTarget.ES2020),
      ]),
    )
    const program = ts.createProgram({rootNames: [...files.keys()], options, host})
    const setup = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]
    if (setup.length)
      throw new Error(
        'compiler setup: ' + setup.map(d => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('; '),
      )
    const out = new Map()
    for (const [name, sf] of files) {
      out.set(
        name.slice(VROOT.length),
        [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].map(d => ({
          line: d.start === undefined ? -1 : sf.getLineAndCharacterOfPosition(d.start).line,
          message: `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 240)}`,
          // (the message can be too long to get to this)
          isExtraProperty: ts.flattenDiagnosticMessageText(d.messageText, ' ').includes('known properties'),
          hasOnlyExtraProperties: ts.flattenDiagnosticMessageText(d.messageText, ' ').includes('no properties in common'),
        })),
      )
    }
    return out
  }
}

// for bench/compare, test/schemastore and test/fuzz/values.js
module.exports = {
  $SCHEMAS,
  checkRejections,
  compare,
  fetchRepository,
  fetchSuite,
  literal,
  loadSuite,
  metaschemaFile,
  printTotals,
  runAll,
  schemaStoreFile,
  stringify,
  summaries,
  totals,
  typeChecker,
}
