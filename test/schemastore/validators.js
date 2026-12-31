#!/usr/bin/env node
/**
 * Generates validators for every schema of SchemaStore, and has them check its valid and invalid example files. Does it
 * three times: with each schema alone, with all of them in a few outputs, and with files that import each other. It fails if
 * an answer is wrong that KNOWN doesn't have, or right that it has.
 *
 *   bun run build:server
 *   node test/schemastore/validators.js [--filter <part of a schema's name>] [--jobs <n>]
 */
const {fork} = require('child_process')
const {mkdtempSync, readFileSync, rmSync, writeFileSync} = require('fs')
const minimist = require('minimist')
const {availableParallelism, tmpdir} = require('os')
const {basename, join} = require('path')
const {pathToFileURL} = require('url')
const conformance = require('../conformance/run')
const {loadModules, loadValidators} = require('../loadValidators')
const {REPOSITORY, loadSchemas} = require('./run')
const {compileFiles, compileFromFile, compileToOneFile} = require('../../dist/src')

/** What we answer wrong, and why: the start of what is printed for each */
const KNOWN = {
  'negative_test/github-funding/custom-array-bad-format.json': 'we do not check the format "uri-reference"',
  'negative_test/github-funding/custom-string-bad-format.json': 'we do not check the format "uri-reference"',
  'negative_test/madge/exclude-regexp-invalid.json': 'we do not check the format "regex"',
  'schemastore/cloudify': 'a definition has an allOf that leads back to itself for the same value',
}

/** Schemas that go into one output, or import each other */
const PER_SET = 60

const {commit} = JSON.parse(readFileSync(join(__dirname, 'baseline.json'), 'utf8'))

const run = process.argv[2] === '--check-files' ? work : main
run().catch(e => {
  console.error(e)
  process.exit(1)
})

async function main() {
  const {filter, jobs} = minimist(process.argv.slice(2), {
    default: {filter: '', jobs: Math.min(4, availableParallelism())},
    string: ['filter'],
  })
  const checkout = conformance.fetchRepository(REPOSITORY, commit)
  const {groups} = loadSchemas(checkout, {filter})
  const names = groups.map(_ => basename(_.id))
  const sets = Array.from({length: Math.ceil(names.length / PER_SET)}, (_, i) =>
    names.slice(i * PER_SET, (i + 1) * PER_SET),
  )
  const results = []
  const worker = () =>
    new Promise((done, fail) => {
      const child = fork(__filename, ['--check-files', checkout])
      const next = () => {
        const set = sets.shift()
        set ? child.send(set) : child.disconnect()
      }
      child.on('message', _ => {
        results.push(_)
        next()
      })
      child.on('exit', (code, signal) =>
        code === 0 ? done() : fail(new Error(`a worker stopped with ${code ?? signal}`)),
      )
      next()
    })
  await Promise.all(Array.from({length: Number(jobs)}, worker))

  const wrong = new Set(results.flatMap(_ => _.wrong))
  const count = key => results.reduce((sum, _) => sum + _[key], 0)
  console.log(`${names.length} schemas, ${count('valid')} valid files and ${count('invalid')} invalid ones, each checked in 3 ways`)
  const isKnown = _ => Object.keys(KNOWN).some(known => _.includes(known))
  const news = [...wrong].filter(_ => !isKnown(_)).sort()
  const fixed = filter ? [] : Object.keys(KNOWN).filter(known => ![...wrong].some(_ => _.includes(known)))
  news.forEach(_ => console.log(`WRONG ${_}`))
  fixed.forEach(_ => console.log(`RIGHT now, so take it out of KNOWN: ${_}`))
  process.exitCode = news.length || fixed.length || !names.length ? 1 : 0
}

async function work() {
  const checkout = process.argv[3]
  process.on('message', async names => {
    const {groups} = loadSchemas(checkout, {filter: '', names})
    process.send(await check(checkout, groups))
  })
}

async function check(checkout, groups) {
  const read = ({url}) => {
    const file = conformance.metaschemaFile(url) ?? conformance.schemaStoreFile(checkout, url)
    return file && readFileSync(file, 'utf8')
  }
  const options = {$refOptions: {resolve: {http: false, store: {order: 1, canRead: /^https?:/, read}}}, validators: true}
  const wrong = []
  const fileOf = ({id}) => join(checkout, 'src', 'schemas', 'json', `${basename(id)}.json`)
  /** The groups that `compile` works for together */
  const attempt = async (how, groups, compile) => {
    try {
      const validators = await compile(groups.map(fileOf))
      groups.forEach(({id, tests}, i) => {
        if (!validators[i]) wrong.push(`${id}: no validator (${how})`)
        for (const {description, data, valid} of validators[i] ? tests : []) {
          const {is, errors} = validators[i]
          if (is(data) !== valid) wrong.push(`${description} is ${valid ? 'valid' : 'invalid'} (${how})`)
          if (is(data) !== !errors(data).length) wrong.push(`${description}: is() and errors() disagree (${how})`)
        }
      })
      return true
    } catch (e) {
      wrong.push(...(groups.length === 1 ? [`${groups[0].id}: ${e.message}`] : [`${how}: ${e.stack}`]))
      return false
    }
  }
  const usable = []
  for (const group of groups) {
    const isUsable = await attempt('alone', [group], async ([file]) => [
      Object.values(loadValidators(await compileFromFile(file, options)))[0],
    ])
    if (isUsable) usable.push(group)
  }
  if (usable.length > 1) {
    await attempt('one output', usable, async files => {
      // (two of them may have one main type, so a schema of our own for each says which is whose)
      const directory = mkdtempSync(join(tmpdir(), 'schemastore-'))
      try {
        const ours = files.map((_, i) => join(directory, `${i}.json`))
        files.forEach((file, i) => {
          const properties = {file: {$ref: pathToFileURL(file).href}}
          writeFileSync(ours[i], JSON.stringify({title: `WrapperOfFile${i}`, type: 'object', properties}))
        })
        const all = loadValidators(await compileToOneFile([...files, ...ours], options))
        return files.map((_, i) => {
          const {is, errors} = all[`WrapperOfFile${i}`]
          return {is: file => is({file}), errors: file => errors({file})}
        })
      } finally {
        rmSync(directory, {recursive: true})
      }
    })
    await attempt('imports', usable, async files => {
      const outputs = files.map(_ => `./${basename(_)}.ts`)
      const codes = await compileFiles(
        files.map((filename, i) => ({filename, outputPath: outputs[i]})),
        options,
      )
      const modules = loadModules(Object.fromEntries(codes.map((_, i) => [outputs[i].replace(/ts$/, 'js'), _])))
      return outputs.map(_ => Object.values(modules[_.replace(/ts$/, 'js')])[0])
    })
  }
  const count = valid => usable.flatMap(_ => _.tests).filter(_ => _.valid === valid).length
  return {wrong, valid: count(true), invalid: count(false)}
}
