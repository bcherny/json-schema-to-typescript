#!/usr/bin/env node
/**
 * Fetches the files in metaschemas/ and documents/ again, from the commits below. To move to a newer
 * version, change its commit, run this, record new baselines (see README.md) and commit it all.
 *
 *   node test/conformance/update-fixtures.js
 */
const {execFileSync} = require('child_process')
const {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} = require('fs')
const yaml = require('js-yaml')
const {tmpdir} = require('os')
const {basename, dirname, join} = require('path')

// The official repository has a branch per draft.
const SPEC = 'https://github.com/json-schema-org/json-schema-spec'
const VOCABULARIES = ['core', 'applicator', 'validation', 'meta-data', 'content']
const inFolder = (folder, vocabularies) =>
  Object.fromEntries(['schema', ...vocabularies.map(v => `meta/${v}`)].map(file => [file, `${folder}/${file}`]))
// `files` maps the name of a file there to its name in metaschemas/
const METASCHEMAS = [
  {commit: '955d185db846cfca84269d9d711b10f4f3353d38', files: {schema: 'draft-04'}},
  {commit: '59ed5f6fc6f6386e23ca51d7f31d7fe9cf696713', files: {schema: 'draft-06'}},
  {commit: '20a3fee852db88519dcb3bb329b7a872ebad8953', files: {schema: 'draft-07'}},
  {
    commit: 'c8eb3d320f60eca7cfb18da25337a426ceb40eaa',
    files: inFolder('2019-09', [...VOCABULARIES, 'format']),
  },
  {
    commit: '601a66c8b0f25246bf0e1fb488c5b5f030a79b72',
    files: inFolder('2020-12', [...VOCABULARIES, 'unevaluated', 'format-annotation', 'format-assertion']),
  },
]

// A schema, and documents that are `valid` or `invalid` against it according to the project that publishes them.
const DOCUMENTS = [
  {
    name: 'arazzo-1.1',
    license: 'Apache-2.0',
    schema: {
      repo: 'https://github.com/OAI/Arazzo-Specification',
      commit: 'a840ae51586046487d5db64e4a831f44790d3b7f',
      file: 'src/schemas/validation/schema.yaml',
    },
    documents: {
      repo: 'https://github.com/OAI/Arazzo-Specification',
      commit: 'a840ae51586046487d5db64e4a831f44790d3b7f',
      valid: 'tests/schema/pass',
      invalid: 'tests/schema/fail',
    },
  },
  {
    name: 'asyncapi-3.1',
    license: 'Apache-2.0',
    schema: {
      repo: 'https://github.com/asyncapi/spec-json-schemas',
      commit: '1ae5c69d7679f1925a20ab93fd2c7faeef0916cf',
      file: 'schemas/3.1.0.json',
    },
    documents: {
      repo: 'https://github.com/asyncapi/spec',
      commit: 'f98baaf014502fbcb73e75a28800f01d145c5758',
      valid: 'examples',
    },
  },
]

const checkouts = new Map()

/** The directory of a repository at a commit, fetched on first use */
function checkout(repo, commit) {
  const key = `${repo}@${commit}`
  if (!checkouts.has(key)) {
    const dir = mkdtempSync(join(tmpdir(), 'conformance-'))
    checkouts.set(key, dir)
    const git = (...argv) => execFileSync('git', argv, {cwd: dir, stdio: ['ignore', 'ignore', 'inherit']})
    git('init', '-q')
    git('fetch', '-q', '--depth', '1', repo, commit)
    git('checkout', '-q', '--detach', 'FETCH_HEAD')
  }
  return checkouts.get(key)
}

// JSON has no dates, so neither do these documents: an unquoted one is a string
const parse = file => yaml.load(readFileSync(file, 'utf8'), {schema: yaml.JSON_SCHEMA})

function write(file, text) {
  mkdirSync(dirname(file), {recursive: true})
  writeFileSync(file, text)
}

function main() {
  for (const {commit, files} of METASCHEMAS)
    for (const [file, name] of Object.entries(files)) {
      const text = readFileSync(join(checkout(SPEC, commit), `${file}.json`), 'utf8')
      write(join(__dirname, 'metaschemas', `${name}.json`), text.trimEnd() + '\n')
    }

  for (const {name, license, schema, documents} of DOCUMENTS) {
    const load = (folder, valid) => {
      if (!folder) return []
      const dir = join(checkout(documents.repo, documents.commit), folder)
      return readdirSync(dir)
        .filter(f => /\.(json|ya?ml)$/.test(f))
        .sort()
        .map(f => ({description: `${basename(folder)}/${f}`, data: parse(join(dir, f)), valid}))
    }
    const tests = [...load(documents.valid, true), ...load(documents.invalid, false)]
    const head = {
      description: name,
      license,
      sources: [`${schema.repo}/blob/${schema.commit}/${schema.file}`, `${documents.repo}/tree/${documents.commit}`],
      schema: parse(join(checkout(schema.repo, schema.commit), schema.file)),
    }
    // one document per line, so that an update reads as a diff
    const text = JSON.stringify(head).replace(/}$/, `,\n"tests": [\n${tests.map(t => JSON.stringify(t)).join(',\n')}\n]}\n`)
    write(join(__dirname, 'documents', `${name}.json`), text)
    console.log(`${name}: ${tests.length} documents`)
  }
}

try {
  main()
} finally {
  for (const dir of checkouts.values()) rmSync(dir, {recursive: true, force: true})
}
