#!/usr/bin/env node
/**
 * Compiles random schemas, and has TypeScript check random values against the types. Fails if a type rejects
 * a value that Ajv says is valid and known-values.json doesn't list it: README.md, "Values", has more.
 *
 * Usage, after `bun run build:server`:
 *   node test/fuzz/values.js [--start N] [--seeds N] [--any-seed]
 */
const Ajv = require('ajv').default
const Ajv2020 = require('ajv/dist/2020').default
const {mkdtempSync, readFileSync, rmSync, writeFileSync} = require('fs')
const minimist = require('minimist')
const {tmpdir} = require('os')
const {join} = require('path')
const ts = require('typescript')
const {literal, typeChecker} = require('../conformance/run')
const {compile, compileFiles, compileToOneFile} = require('../../dist/src')
const {makeRng} = require('./schemaGen')
const {DRAFT_7, generateCase, isFair} = require('./valueCases')

const KNOWN = join(__dirname, 'known-values.json')
const BATCH = 100 // schemas per run of the type checker
const MAX_SHRUNK = 5 // findings to shrink, which takes up to a minute each
const OUTPUTS = ['compile', 'compileFiles', 'compileToOneFile']

/** Options that have no reason to reject a value. (Enums do: TypeScript takes no string for one) */
const OPTIONS = {
  declarationStyle: 'type',
  ignoreMinAndMaxItems: true,
  maxItems: 2,
  readonly: true,
  strictIndexSignatures: true,
  undefinedOptionalProperties: true,
  unknownAny: false,
  unreachableDefinitions: true,
}

const check = typeChecker(ts)
const workDir = mkdtempSync(join(tmpdir(), 'jstt-values-'))

function generate(seed) {
  const random = makeRng(seed ^ 0x9e3779b9)
  const names = Object.keys(OPTIONS).filter(() => random() < 0.2)
  const options = random() < 0.5 ? {} : Object.fromEntries(names.map(name => [name, OPTIONS[name]]))
  return {seed, options, ...generateCase(seed)}
}

const definitionsKey = schema => (schema.$schema === DRAFT_7 ? 'definitions' : '$defs')

/** Only the values that are valid. Those for a definition are under its name, and those for the root under '' */
function onlyValid({schema, values}) {
  const ajv = new (schema.$schema === DRAFT_7 ? Ajv : Ajv2020)({strict: false, validateFormats: false, logger: false})
  ajv.addSchema(schema, 'schema')
  return Object.fromEntries(
    Object.entries(values).map(([name, list]) => {
      const validate = ajv.getSchema(name ? `schema#/${definitionsKey(schema)}/${name}` : 'schema')
      return [name, validate ? list.filter(value => isValid(validate, value)) : []]
    }),
  )
}

/** Ajv's code for `unevaluatedProperties` crashes on a few schemas, which says nothing about the value */
function isValid(validate, value) {
  try {
    return validate(value)
  } catch (e) {
    if (e instanceof TypeError) return false
    throw e
  }
}

/** The text of each file that an output has. `out.ts` has the type of the root */
async function generateOutput(output, {schema, options}) {
  const all = {...options, bannerComment: '', $refOptions: {resolve: {http: false}}}
  if (output === 'compile') return {'out.ts': await compile(schema, 'Main', all)}

  // The definitions go to a file of their own
  const key = definitionsKey(schema)
  const {[key]: definitions, ...root} = schema
  const move = (node, from, to) =>
    JSON.parse(JSON.stringify(node), (name, value) => (name === '$ref' && value.match(from) ? to + value : value))
  const dir = mkdtempSync(join(workDir, 'schemas-'))
  const files = {
    main: move(root, /^#\//, 'defs.json'),
    defs: move({$schema: schema.$schema, [key]: definitions}, /^#$/, 'main.json'),
  }
  for (const name in files) writeFileSync(join(dir, `${name}.json`), JSON.stringify(files[name]))

  if (output === 'compileToOneFile')
    return {'out.ts': await compileToOneFile(['main', 'defs'].map(name => join(dir, `${name}.json`)), all)}
  const [main, defs] = await compileFiles(
    [
      {filename: 'main.json', outputPath: 'out.ts'},
      {filename: 'defs.json', outputPath: 'defs.ts'},
    ],
    {...all, cwd: dir},
  )
  return {'out.ts': main, 'defs.ts': defs}
}

/**
 * Compiles cases, and tries their valid values on the types. Returns what is wrong with each, if anything:
 * its `kind`, a `message`, and for a value that is rejected the `value` and the `name` of its definition.
 */
async function tryCases(cases) {
  const problems = cases.map(() => [])
  const sources = new Map()
  const lines = new Map() // file of values -> what is on each line
  for (const [n, {valid, ...one}] of cases.entries()) {
    let files
    try {
      files = await generateOutput(one.output, one)
    } catch (e) {
      problems[n].push({kind: 'error', message: String(e.message).split('\n')[0]})
      continue
    }
    for (const file in files) sources.set(`${n}/${file}`, files[file])
    const tried = Object.entries(valid).flatMap(([name, values]) => {
      if (name && !one.options.unreachableDefinitions && !files['defs.ts']) return []
      if (isChanged(name, one.schema)) return []
      const file = name && files['defs.ts'] ? 'defs' : 'out'
      // (in one file, the type can be named after the file it is from: `DefsNode`)
      const type = [name || 'Main', `Defs${name}`].find(_ =>
        new RegExp(`^export (interface|type) ${_}\\b`, 'm').test(files[`${file}.ts`]),
      )
      if (type) return values.map(value => ({name, value, type: `import('./${file}').${type}`}))
      // One that is only `true` or a `$ref` needs no type
      const definition = one.schema[definitionsKey(one.schema)]?.[name]
      if (!name || (definition && definition !== true && !definition.$ref))
        problems[n].push({kind: 'invalid output', message: `There is no type ${name || 'Main'}`})
      return []
    })
    lines.set(`${n}/values.ts`, tried)
  }
  const write = (file, show) => {
    const tried = lines.get(file)
    return ['export {}', ...tried.map(({type, value}, i) => `const v${i}: ${type} = ${show(value)}`)].join('\n')
  }
  for (const file of lines.keys()) sources.set(file, write(file, literal))

  const rejected = new Map()
  for (const [file, diagnostics] of sources.size ? check(sources) : []) {
    const n = parseInt(file)
    if (!lines.has(file)) {
      if (diagnostics.length) problems[n].push({kind: 'invalid output', message: diagnostics[0].message})
      continue
    }
    const seen = new Set()
    for (const {line, message} of diagnostics) {
      if (seen.has(line)) continue
      seen.add(line)
      const {name, value} = lines.get(file)[line - 1] // (line 0 has no value)
      problems[n].push({kind: 'rejected', name, value, message, line})
    }
    if (seen.size) rejected.set(file, seen)
  }

  // Is it only that TypeScript inferred `string` for 'x', or `never[]` for []? Then it accepts `'x' as const`
  const again = new Map([...sources].filter(([file]) => rejected.has(`${parseInt(file)}/values.ts`)))
  for (const file of rejected.keys()) again.set(file, write(file, asConst))
  for (const [file, diagnostics] of again.size ? check(again) : [])
    if (lines.has(file)) {
      const still = new Set(diagnostics.map(_ => _.line))
      for (const problem of problems[parseInt(file)])
        if (problem.kind === 'rejected' && !still.has(problem.line)) problem.kind = 'inferred'
    }
  return problems
}

/** Whether a `$ref` to a definition adds something to it. The type of that can take the definition's name */
function isChanged(name, node) {
  if (node === null || typeof node !== 'object') return false
  const {$ref, description: _, ...rest} = node
  if (typeof $ref === 'string' && $ref.endsWith(`/${name}`) && Object.keys(rest).length) return true
  return Object.values(node).some(child => isChanged(name, child))
}

/**
 * A value whose strings, numbers, booleans and lists have the narrowest type, whatever is expected there. Objects
 * stay as they are, and so do lists of them: TypeScript finds no properties that shouldn't be there after an `as`.
 */
function asConst(value) {
  if (Array.isArray(value) && !hasObject(value)) return `${literal(value)} as ${literal(value)}`
  if (Array.isArray(value)) return `[${value.map(asConst).join(', ')}]`
  if (value === null) return 'null'
  if (typeof value !== 'object') return `${literal(value)} as const`
  return `{${Object.entries(value).map(([key, one]) => `${literal(key)}: ${asConst(one)}`).join(', ')}}`
}

const hasObject = value =>
  Array.isArray(value) ? value.some(hasObject) : value !== null && typeof value === 'object'

// ------------------------------------------------------------------------- shrinking

/** Everything that is left of some JSON after taking one thing out of it */
function* smaller(node, isSchema) {
  if (node === null || typeof node !== 'object') return
  for (const key of Object.keys(node)) {
    if (key === '$schema') continue
    const without = Array.isArray(node) ? node.filter((_, i) => i !== Number(key)) : {...node}
    if (!Array.isArray(node)) delete without[key]
    yield without
    if (isSchema && node[key] && typeof node[key] === 'object')
      for (const child of Object.values(node[key])) if (child && typeof child === 'object') yield replace(node, key, child)
    for (const less of smaller(node[key], isSchema)) yield replace(node, key, less)
  }
}

function replace(node, key, value) {
  const copy = Array.isArray(node) ? [...node] : {...node}
  copy[key] = value
  return copy
}

/** The smallest schema, options and value that still have the same kind of problem, and that problem */
async function shrink(one, problem) {
  const {kind, name, message} = problem
  const isAboutValue = kind === 'rejected' || kind === 'inferred'
  // Leaving things out can cause other errors, but those begin with other words
  const isSame = _ => _.kind === kind && (isAboutValue || _.message.slice(0, 20) === message.slice(0, 20))
  let now = problem
  let best = {...one, valid: isAboutValue ? {[name]: [problem.value]} : Object.fromEntries(Object.keys(one.valid).map(_ => [_, []]))}
  for (;;) {
    const candidates = []
    const add = change => {
      const candidate = {...best, ...change}
      if (!isFair(candidate.schema)) return
      try {
        const values = candidate.valid
        const valid = onlyValid({schema: candidate.schema, values})
        if (Object.keys(values).every(_ => valid[_].length === values[_].length)) candidates.push(candidate)
      } catch {
        // it isn't a schema any more
      }
    }
    for (const options of smaller(best.options)) add({options})
    for (const schema of smaller(best.schema, true)) add({schema})
    if (isAboutValue) for (const less of smaller(now.value)) add({valid: {[name]: [less]}})
    let next
    for (let i = 0; i < candidates.length && !next; i += BATCH) {
      const some = candidates.slice(i, i + BATCH)
      const found = (await tryCases(some)).map(_ => _.find(isSame))
      next = some.find((_, n) => found[n])
      now = found.find(Boolean) ?? now
    }
    if (!next) return {small: best, now}
    best = next
  }
}

// ------------------------------------------------------------------------------ main

function parseArgs(argv) {
  const defaults = {start: 1, seeds: 1000, 'any-seed': false}
  const args = minimist(argv, {default: defaults, boolean: ['any-seed']})
  const unknown = [...Object.keys(args).filter(k => k !== '_' && !(k in defaults)), ...args._]
  if (unknown.length) throw new Error(`unknown arguments: ${unknown.join(' ')}`)
  return args
}

/** Every kind of problem that some seeds have, once for each seed, and how many values were tried */
async function run(start, end) {
  const findings = new Map()
  let tried = 0
  for (let first = start; first < end; first += BATCH) {
    const cases = []
    for (let seed = first; seed < Math.min(first + BATCH, end); seed++) {
      const one = generate(seed)
      one.valid = onlyValid(one)
      tried += Object.values(one.valid).flat().length
      const hasDefinitions = Object.keys(one.valid).length > 1
      for (const output of hasDefinitions ? OUTPUTS : ['compile']) cases.push({...one, output})
    }
    const problems = await tryCases(cases)
    cases.forEach((one, n) => {
      for (const problem of problems[n]) {
        const key = `${one.seed} ${problem.kind}`
        if (!findings.has(key)) findings.set(key, {...one, problem})
      }
    })
  }
  return {findings: [...findings.values()], tried}
}

async function report(finding) {
  const {seed, problem} = finding
  const {small, now} = await shrink(finding, problem)
  console.log(`\nseed ${seed}: ${EXPLAINED[problem.kind]}, with ${small.output}(). The smallest case:`)
  console.log(`  schema:  ${JSON.stringify(small.schema)}`)
  if (Object.keys(small.options).length) console.log(`  options: ${JSON.stringify(small.options)}`)
  if ('value' in now) console.log(`  value:   ${JSON.stringify(now.value)}${now.name && ` for the definition ${now.name}`}`)
  console.log(`  error:   ${now.message}`)
  if (problem.kind === 'error') return
  for (const [file, text] of Object.entries(await generateOutput(small.output, small)))
    console.log(`  ${file}:\n${text.trim().replace(/^/gm, '    ')}`)
}

const EXPLAINED = {
  error: "the schema doesn't compile",
  'invalid output': 'the output has a type error',
  rejected: 'the type rejects a valid value',
  inferred: 'the type rejects a valid value, unless its strings, numbers and booleans are written `as const`',
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const started = Date.now()
  const end = args.start + args.seeds
  const {findings, tried} = await run(args.start, end)
  console.log(`${args.seeds} schemas and ${tried} valid values in ${((Date.now() - started) / 1000).toFixed(1)} s`)

  const known = JSON.parse(readFileSync(KNOWN, 'utf8')).findings
  const isKnown = ({seed, problem: {kind, message}}) =>
    known.some(
      _ => _.kind === kind && message.startsWith(_.message ?? '') && (args['any-seed'] || _.seeds.includes(seed)),
    )
  const fresh = findings.filter(_ => !isKnown(_))
  console.log(`${findings.length} findings, ${fresh.length} of them new`)
  for (const {kind, seeds} of known)
    for (const seed of seeds)
      if (seed >= args.start && seed < end && !findings.some(_ => _.seed === seed && _.problem.kind === kind))
        console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : ''}seed ${seed} is fine now: take it out of known-values.json`)
  if (!fresh.length) return

  process.exitCode = 1
  console.log(`\nFAIL: ${fresh.map(({seed, problem}) => `seed ${seed} (${problem.kind})`).join(', ')}`)
  console.log('To try one again: node test/fuzz/values.js --seeds 1 --start <seed>')
  for (const finding of fresh.slice(0, MAX_SHRUNK)) await report(finding)
}

main()
  .catch(e => {
    console.error(e)
    process.exitCode = 2
  })
  .finally(() => rmSync(workDir, {recursive: true, force: true}))
