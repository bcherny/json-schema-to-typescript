#!/usr/bin/env node
/**
 * Compiles the OpenAPI documents of real APIs, from a pinned version of the npm package `openapi-directory`. Then has
 * TypeScript check the types, that each request and schema has one, and that the examples in the document fit them. See
 * README.md.
 *
 *   bun run build:server
 *   node test/apis/run.js                  # up to 3 documents of each provider
 *        [--all]                           # every document
 *        [--filter <part of a name>] [--jobs <n>] [--out <dir>] [--report <file>]
 *        [--compiler <module>#<export>]    # measure another library, for bench/compare
 */
const {execFileSync, fork, spawnSync} = require('child_process')
const {createHash} = require('crypto')
const {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} = require('fs')
const minimist = require('minimist')
const {availableParallelism, tmpdir} = require('os')
const {basename, dirname, join, resolve} = require('path')
const {codeOf, examplesOf, FIRST_LINE, validatorFor, withoutUnlisted} = require('./examples')

const VERSION = '1.3.17'
const INTEGRITY = 'sha512-KNwaKEo+m5ahl0MdlfKOC6+e3oTpI0v5y4EX9uadfBsrUyXSTGg/k3XSRw5rlGhDlWUOItBPDutBDiHxgRS6vg=='
const PER_PROVIDER = 3
/** Too large for a check of every document: 20 and 47 MB */
const SKIPPED = ['microsoft.com/graph', 'microsoft.com/graph-beta']

/** Examples that a schema allows and our type doesn't, each with the reason */
const KNOWN_REJECTIONS = join(__dirname, 'known-rejections.json')

const ROOT = join(__dirname, '..', '..')
const TIMEOUT_MS = 60_000 // the largest takes a few seconds; this only has to tell a hang from a slow machine
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']

if (process.argv[2] === '--worker') {
  worker(process.argv[3])
} else {
  main().catch(e => {
    console.error(e)
    process.exit(1)
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const folder = await download()
  const names = select(namesIn(folder), args)
  console.log(`${names.length} documents of openapi-directory ${VERSION}`)
  const out = args.out ? resolve(args.out) : mkdtempSync(join(tmpdir(), 'jstt-apis-'))
  mkdirSync(out, {recursive: true})
  try {
    const started = Date.now()
    const rows = await compileAll(names, folder, out, args)
    console.log(`compiled in ${seconds(started)} s`)
    const checking = Date.now()
    typeCheck(rows, out)
    console.log(`type-checked in ${seconds(checking)} s`)
    const comparing = Date.now()
    await explainRejections(rows, folder, out, args)
    console.log(`looked at the examples that don't fit in ${seconds(comparing)} s`)
    const unread = rows.reduce((sum, _) => sum + (_.unread ?? 0), 0)
    if (unread) console.log(`Ajv can't read ${unread} of their schemas, so those examples don't count`)
    if (args.report) writeFileSync(args.report, JSON.stringify(rows, null, 1))
    process.exitCode = summarize(rows, args) ? 0 : 1
  } finally {
    if (!args.out) rmSync(out, {recursive: true, force: true})
  }
}

function parseArgs(argv) {
  const defaults = {all: false, filter: '', jobs: Math.min(4, availableParallelism()), out: '', report: '', compiler: ''}
  const args = minimist(argv, {default: defaults, boolean: ['all'], string: ['filter', 'out', 'report', 'compiler']})
  const unknown = [...Object.keys(args).filter(_ => _ !== '_' && !(_ in defaults)), ...args._]
  if (unknown.length) throw new Error(`unknown arguments: ${unknown.join(' ')}; usage: see the header of ${__filename}`)
  return {...args, jobs: Math.max(1, Number(args.jobs) || 1)}
}

/** Downloads the documents once, into node_modules/.cache/. Returns where they are */
async function download() {
  const dir = join(ROOT, 'node_modules', '.cache', `openapi-directory-${VERSION}`)
  const api = join(dir, 'package', 'api')
  if (existsSync(dir)) return api
  const url = `https://registry.npmjs.org/openapi-directory/-/openapi-directory-${VERSION}.tgz`
  console.log(`fetching ${url}`)
  const archive = await fetchWithRetries(url)
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`
  if (integrity !== INTEGRITY) throw new Error(`${url} has changed: it is ${integrity}`)
  mkdirSync(dirname(dir), {recursive: true})
  const partial = mkdtempSync(`${dir}-`) // so that a run that stops halfway leaves nothing that looks complete
  execFileSync('tar', ['-xzf', '-', '-C', partial, 'package/api'], {input: archive})
  renameSync(partial, dir)
  return api
}

async function fetchWithRetries(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`${url}: ${response.status}`)
      return Buffer.from(await response.arrayBuffer())
    } catch (e) {
      if (attempt === 4) throw e
      console.log(`${e.message} (attempt ${attempt} of 4); retrying in ${5 * attempt} s`)
      await new Promise(_ => setTimeout(_, 5000 * attempt))
    }
  }
}

/** Such as `github.com/api.github.com` or `adafruit.com` */
function namesIn(folder) {
  return readdirSync(folder, {recursive: true})
    .filter(_ => _.endsWith('.json'))
    .map(_ => _.slice(0, -5).replaceAll('\\', '/'))
    .filter(_ => !SKIPPED.includes(_))
    .sort()
}

/** A provider's documents are much alike, so without `--all` this takes a few of each, spread over its list */
function select(names, {all, filter}) {
  if (all || filter) return names.filter(_ => _.includes(filter))
  return Object.values(Object.groupBy(names, _ => _.split('/')[0])).flatMap(ofOne => {
    const step = Math.max(1, ofOne.length / PER_PROVIDER)
    return ofOne.filter((_, i) => Math.floor(i / step) !== Math.floor((i - 1) / step))
  })
}

async function compileAll(names, folder, out, args) {
  const rows = names.map((name, i) => ({name, file: `${i}.ts`, state: 'waiting'}))
  await askAll(rows, args, ({name, file}) => ({from: join(folder, `${name}.json`), to: join(out, file)}))
  return rows
}

/**
 * An example that doesn't fit its type is a bug, unless
 * - it doesn't fit its schema either, which Ajv says: that is the author's mistake;
 * - it only fails for properties that the schema doesn't list. Our types for an API leave these out on purpose, so such an
 *   example has to fit without them.
 */
async function explainRejections(rows, folder, out, args) {
  const again = rows.filter(_ => _.rejected).map(row => ({row, name: row.name, file: row.file}))
  await askAll(again, args, ({name, file, row}) => ({
    from: join(folder, `${name}.json`),
    to: join(out, file),
    rejected: Object.keys(row.rejected).map(Number),
  }))
  typeCheck(again, out)
  for (const {row, state, detail, rejected, places, unread} of again) {
    row.unread = unread
    row.rejected = Object.entries(rejected ?? {}).map(([i, message]) => ({at: places[i], message}))
    if (state !== 'ok') Object.assign(row, {state, detail})
  }
}

/** Hands the documents to a few processes, one at a time, so that a crash or a hang is about one document */
async function askAll(rows, {jobs, compiler}, messageFor) {
  const queue = [...rows]
  await Promise.all(
    Array.from({length: jobs}, async () => {
      let child
      for (let row = queue.shift(); row; row = queue.shift()) {
        child ??= fork(__filename, ['--worker', compiler], {stdio: ['ignore', 'ignore', 'inherit', 'ipc']})
        Object.assign(row, await ask(child, messageFor(row)))
        if (child.exitCode !== null || child.signalCode !== null || row.state === 'timeout') {
          child.kill('SIGKILL')
          child = undefined
        }
      }
      child?.kill()
    }),
  )
}

function ask(child, message) {
  return new Promise(done => {
    const finish = result => {
      clearTimeout(timer)
      child.off('message', finish).off('exit', onExit)
      done(result)
    }
    const onExit = code => finish({state: 'crashed', detail: [`exit code ${code}`]})
    const timer = setTimeout(() => finish({state: 'timeout', detail: [`over ${TIMEOUT_MS / 1000} s`]}), TIMEOUT_MS)
    child.on('message', finish).on('exit', onExit)
    child.send(message)
  })
}

function worker(compiler) {
  const [module, name] = compiler ? compiler.split('#') : []
  const compile = compiler ? require(resolve(module))[name] : ours
  process.on('message', async ({from, to, rejected}) => {
    const document = JSON.parse(readFileSync(from, 'utf8'))
    if (rejected) return process.send(recheck(document, to, rejected))
    const uses = usesOf(document)
    const started = performance.now()
    try {
      const output = await compile(document)
      const ms = Math.round(performance.now() - started)
      writeFileSync(to, `${output}\n${USES}\n${uses.join('\n')}\n]\n`)
      const examples = compiler ? [] : examplesOf(document)
      if (examples.length) writeExamples(to, examples)
      process.send({state: 'ok', ms, uses: uses.length, examples: examples.length})
    } catch (e) {
      process.send({state: 'failed', detail: [String(e?.message ?? e).slice(0, 500)]})
    }
  })
}

/** Writes those of the examples that fit their schemas once more, without the properties that these don't list */
function recheck(document, to, rejected) {
  try {
    const all = examplesOf(document)
    const unread = new Set()
    const isValid = validatorFor(document, unread)
    const examples = rejected
      .map(_ => all[_])
      .filter(isValid)
      .map(_ => ({..._, value: withoutUnlisted(document, _)}))
    writeExamples(to, examples)
    return {state: 'ok', examples: examples.length, places: examples.map(_ => _.at), unread: unread.size}
  } catch (e) {
    return {state: 'failed', detail: [String(e?.stack ?? e).slice(0, 500)]}
  }
}

const examplesFile = file => file.replace(/ts$/, 'examples.ts')

function writeExamples(to, examples) {
  writeFileSync(examplesFile(to), codeOf(examples, basename(to, '.ts')))
}

function ours(document) {
  const {compile} = require('../../dist/src')
  const offline = {read: ({url}) => Promise.reject(new Error(`this check must not fetch ${url}`))}
  return compile(document, 'Api', {bannerComment: '', $refOptions: {resolve: {http: offline}}})
}

const USES = 'export type Uses = ['

/** Code that has a type error for each request or schema without a type, one to a line */
function usesOf({paths, components}) {
  const at = (...keys) => keys.map(_ => `[${JSON.stringify(_)}]`).join('')
  const requests = Object.entries(paths ?? {}).flatMap(([path, item]) =>
    METHODS.filter(_ => item?.[_]).map(_ => `paths${at(path, _, 'responses')},`),
  )
  const schemas = Object.keys(components?.schemas ?? {}).map(_ => `components${at('schemas', _)},`)
  return [...requests, ...schemas]
}

function typeCheck(rows, out) {
  const compilerOptions = {
    ...{strict: true, noEmit: true, types: [], lib: ['es2022', 'dom']},
    ...{module: 'esnext', moduleResolution: 'bundler'},
  }
  const tsc = join(ROOT, 'node_modules', '@typescript', 'native', 'bin', 'tsc')
  // If a file has a syntax error, tsc doesn't look for type errors in any. So check the others again without it
  for (let hasSyntaxErrors = true; hasSyntaxErrors; ) {
    const byFile = new Map(rows.filter(_ => _.state === 'ok').map(_ => [_.file, _]))
    if (!byFile.size) return
    const withExamples = [...byFile.values()].filter(_ => _.examples)
    const files = [...byFile.keys(), ...withExamples.map(_ => examplesFile(_.file))]
    writeFileSync(join(out, 'tsconfig.json'), JSON.stringify({compilerOptions, files}))
    const {status, stdout, stderr, error} = spawnSync(process.execPath, [tsc, '-p', '.', '--pretty', 'false'], {
      cwd: out,
      encoding: 'utf8',
      maxBuffer: 2 ** 30 - 1,
    })
    if (error) throw error
    const errors = stdout.split('\n').flatMap(line => {
      const [, name, kind, at, code] = line.match(/^(\d+)\.(examples\.)?ts\((\d+),\d+\): error TS(\d+)/) ?? []
      if (!name) return []
      const found = {line, row: byFile.get(`${name}.ts`), at: Number(at), isSyntax: /^1\d{3}$/.test(code)}
      return [{...found, isExample: Boolean(kind) && !found.isSyntax}]
    })
    if (status !== 0 && !errors.length) throw new Error(`tsc failed: ${stdout}${stderr}`)
    for (const {line, row, at, isExample} of errors) {
      if (isExample) {
        row.rejected ??= {}
        row.rejected[at - FIRST_LINE] ??= line.replace(/^.*?: error /, '').slice(0, 500)
        continue
      }
      row.usesAt ??= readFileSync(join(out, row.file), 'utf8').split('\n').lastIndexOf(USES) + 1
      // (an error in the types comes first, and may be why a request has none)
      if (at < row.usesAt) row.state = 'type errors'
      else if (row.state === 'ok') row.state = 'incomplete'
      ;(row.detail ??= []).push(line.slice(0, 500))
    }
    hasSyntaxErrors = errors.some(_ => _.isSyntax)
  }
}

function summarize(rows, {out, compiler}) {
  const known = JSON.parse(readFileSync(KNOWN_REJECTIONS, 'utf8'))
  for (const row of rows.filter(_ => _.state === 'ok' && !compiler)) {
    const rejected = row.rejected ?? []
    const isKnown = _ => Object.hasOwn(known[row.name] ?? {}, _.at)
    const fixed = Object.keys(known[row.name] ?? {}).filter(at => !rejected.some(_ => _.at === at))
    const detail = [
      ...rejected.filter(_ => !isKnown(_)).map(_ => `${_.at}: ${_.message}`),
      ...fixed.map(_ => `${_}: fits now, so take it out of known-rejections.json`),
    ]
    if (detail.length) Object.assign(row, {state: 'wrong examples', detail})
  }
  const examples = rows.reduce((sum, _) => sum + (_.examples ?? 0), 0)
  const uses = rows.reduce((sum, _) => sum + (_.uses ?? 0), 0)
  const states = Object.entries(Object.groupBy(rows, _ => _.state)).map(([state, {length}]) => `${length} ${state}`)
  const problems = rows.filter(_ => _.state !== 'ok')
  for (const {name, state, file, detail} of problems) {
    console.log(`\n${name}: ${state}${out ? ` (${join(out, file)})` : ''}`)
    detail.slice(0, 5).forEach(_ => console.log(`    ${_}`))
  }
  console.log(`\n${problems.length ? 'FAIL' : 'OK'}: ${states.join(', ')}; ${uses} requests and schemas, ${examples} examples`)
  if (problems.length && !compiler) console.log('See test/apis/README.md for what to do.')
  return !problems.length || Boolean(compiler)
}

const seconds = since => ((Date.now() - since) / 1000).toFixed(1)
