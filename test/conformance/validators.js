#!/usr/bin/env node
/**
 * Runs the validators that we generate on the required tests of the official JSON-Schema-Test-Suite: each has a schema,
 * a value and whether that is valid. It fails if an answer is wrong that KNOWN doesn't have, or right that it has.
 *
 *   bun run build:server
 *   node test/conformance/validators.js [<part of the id of a group, such as draft7/ref.json>]
 */
const {existsSync, readFileSync} = require('fs')
const {join} = require('path')
const {$SCHEMAS, fetchSuite, loadSuite, metaschemaFile} = require('./run')
const {loadValidators} = require('../loadValidators')
const {compile} = require('../../dist/src')

// What we answer wrong, and why
const SIBLINGS = 'our types follow the keywords beside a $ref in these drafts too, so the validators do'
const VOCABULARY = "a schema can't turn off a set of keywords through its $schema"
const KNOWN = {
  'draft4/ref.json: ref overrides any sibling keywords: ref valid, maxItems ignored': SIBLINGS,
  'draft6/ref.json: ref overrides any sibling keywords: ref valid, maxItems ignored': SIBLINGS,
  'draft7/ref.json: ref overrides any sibling keywords: ref valid, maxItems ignored': SIBLINGS,
  'draft2019-09/vocabulary.json: schema that uses custom metaschema with with no validation vocabulary: no validation: invalid number, but it still validates':
    VOCABULARY,
  'draft2020-12/vocabulary.json: schema that uses custom metaschema with with no validation vocabulary: no validation: invalid number, but it still validates':
    VOCABULARY,
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})

async function main() {
  const suite = fetchSuite()
  const filter = process.argv[2] ?? ''
  const read = ({url}) => {
    const [, remote] = url.match(/^http:\/\/localhost:1234\/([^#]*)/) ?? []
    const file = remote ? join(suite, 'remotes', decodeURIComponent(remote)) : metaschemaFile(url)
    return file && existsSync(file) ? readFileSync(file, 'utf8') : undefined
  }
  const options = {
    $refOptions: {resolve: {http: false, suite: {order: 1, canRead: /^http/, read}}},
    cwd: '/nowhere/',
    validators: true,
  }
  const [failures, seen] = [new Set(), new Set()]
  let count = 0
  for (const {id, draft, file, description, schema, tests} of loadSuite(suite)) {
    if (!id.includes(filter)) continue
    const name = `${draft}/${file}: ${description}`
    const typed = typeof schema === 'object' ? {$schema: $SCHEMAS[draft], ...schema} : schema
    let validator
    try {
      validator = Object.values(loadValidators(await compile(typed, 'Root', options)))[0]
    } catch (e) {
      failures.add(`${name}: ${e.message}`)
      continue
    }
    for (const {description, data, valid} of tests) {
      count++
      const test = `${name}: ${description}`
      seen.add(test)
      const errors = validator.errors(data)
      if (validator.is(data) !== valid) failures.add(test)
      if (validator.is(data) !== (errors.length === 0)) failures.add(`${test} (is() and errors() disagree)`)
    }
  }
  const wrong = [...failures].filter(_ => !(_ in KNOWN))
  const fixed = Object.keys(KNOWN).filter(_ => seen.has(_) && !failures.has(_))
  wrong.forEach(_ => console.log(`WRONG ${_}`))
  fixed.forEach(_ => console.log(`RIGHT now, so take it out of KNOWN: ${_}`))
  console.log(`${count} tests, ${wrong.length} wrong answers, ${failures.size - wrong.length} known ones`)
  process.exitCode = wrong.length || fixed.length || !count ? 1 : 0
}
