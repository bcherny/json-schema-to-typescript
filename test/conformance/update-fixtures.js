#!/usr/bin/env node
/**
 * Fetches the files in metaschemas/, documents/ and files/ again, from the commits below. To move to a newer
 * version, change its commit, run this, record new baselines (see README.md) and commit it all.
 *
 *   node test/conformance/update-fixtures.js
 */
const {execFileSync} = require('child_process')
const {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} = require('fs')
const yaml = require('js-yaml')
const {tmpdir} = require('os')
const {basename, dirname, join} = require('path')
const {setTimeout} = require('timers/promises')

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

// Real files for schemas that the corpus has, a few for each that together use its common features.
// They are `valid` or `invalid` against that schema: run.js checks each with Ajv.
const raw = (repo, commit, ...files) => files.map(f => `https://raw.githubusercontent.com/${repo}/${commit}/${f}`)
const SCHEMASTORE = ['SchemaStore/schemastore', '3da93b2a129e53ba2f37c4405581060d50b2b6d2']
const COMPOSE_GO = ['compose-spec/compose-go', '24017bbea108de82082eaf7957341bc2c2c776cc']
const gitlab = (folder, ...files) => files.map(f => `https://gitlab.com/gitlab-org/gitlab/-/raw/v18.3.1-ee/${folder}/${f}`)
const GITLAB_TESTS = 'spec/frontend/editor/schema/ci/yaml_tests'
const FILES = [
  {
    name: 'github-workflow',
    license: 'MIT (actions/starter-workflows), Apache-2.0 (SchemaStore/schemastore)',
    schemaFile: 'bench/fixtures/github-workflow.json',
    valid: [
      ...raw(
        'actions/starter-workflows',
        'e3c451d60f119b71caebf13c98ac45da6e15b4b7',
        'ci/blank.yml',
        'ci/docker-publish.yml',
        'ci/node.js.yml',
        'ci/python-publish.yml',
      ),
      ...raw(
        ...SCHEMASTORE,
        'src/test/github-workflow/call-reusable-workflow.yaml',
        'src/test/github-workflow/concurrency.yaml',
        'src/test/github-workflow/containers.yaml',
        'src/test/github-workflow/matrix_include.yaml',
        'src/test/github-workflow/reusable-workflow.yaml',
        'src/test/github-workflow/with-from-json.yaml',
        'src/test/github-workflow/workflow_dispatch-inputs.yaml',
      ),
    ],
    invalid: raw(
      ...SCHEMASTORE,
      'src/negative_test/github-workflow/container-command-is-invalid.yaml',
      'src/negative_test/github-workflow/issue-comment-invalid-type.yaml',
      'src/negative_test/github-workflow/permissions-event-has-wrong-level.yaml',
      'src/negative_test/github-workflow/steps-must-contain-run-or-uses.yaml',
    ),
  },
  {
    name: 'compose',
    license: 'CC0-1.0 (docker/awesome-compose), Apache-2.0 (compose-spec/compose-go)',
    schemaFile: 'test/corpus/schemas/compose-spec.json',
    valid: [
      ...raw(
        'docker/awesome-compose',
        '2fee7d3e736cd8a6576bdbc8ac8b85508b5f5959',
        'elasticsearch-logstash-kibana/compose.yaml',
        'nextcloud-redis-mariadb/compose.yaml',
        'nginx-flask-mysql/compose.yaml',
      ),
      ...raw(
        ...COMPOSE_GO,
        'loader/testdata/compose-include.yaml',
        'loader/testdata/golden/runtime-flags.yaml',
        'loader/testdata/golden/web-stack.yaml',
      ),
    ],
    invalid: raw(...COMPOSE_GO, 'loader/testdata/extends/base.yaml'),
  },
  {
    name: 'gitlab-ci',
    license: 'MIT (gitlab-org/gitlab, outside ee/)',
    schemaFile: 'test/corpus/schemas/gitlab-ci.json',
    // A file's jobs are next to its settings, under any name. TypeScript has no type for "all other
    // keys", so ours says `unknown`, and run.js checks each job by itself too.
    otherKeys: '#/definitions/job',
    valid: [
      ...gitlab(
        'lib/gitlab/ci/templates',
        'Docker.gitlab-ci.yml',
        'Nodejs.gitlab-ci.yml',
        'Jobs/Build.gitlab-ci.yml',
      ),
      ...gitlab(
        `${GITLAB_TESTS}/positive_tests`,
        'artifacts.yml',
        'cache.yml',
        'include.yml',
        'needs_parallel_matrix.yml',
        'rules.yml',
        'services.yml',
        'trigger.yml',
        'variables.yml',
      ),
    ],
    invalid: gitlab(
      `${GITLAB_TESTS}/negative_tests`,
      'include.yml',
      'script.yml',
      'stages.yml',
      'variables/invalid_options.yml',
    ),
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
const parseText = text => yaml.load(text, {schema: yaml.CORE_SCHEMA})
const parse = file => parseText(readFileSync(file, 'utf8'))

async function download(url) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url)
    if (res.ok) return res.text()
    // GitLab turns away a burst of requests, and says for how long
    if (res.status !== 429 || attempt === 4) throw new Error(`HTTP ${res.status} for ${url}`)
    await setTimeout(1000 * (Number(res.headers.get('retry-after')) || 30))
  }
}

function write(file, text) {
  mkdirSync(dirname(file), {recursive: true})
  writeFileSync(file, text)
}

async function main() {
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
    writeDocuments('documents', head, tests)
  }

  for (const {name, license, schemaFile, otherKeys, valid, invalid} of FILES) {
    const tests = []
    for (const url of [...valid, ...invalid])
      tests.push({description: url, data: parseText(await download(url)), valid: valid.includes(url)})
    writeDocuments('files', {description: name, license, schemaFile, otherKeys}, tests)
  }
}

/** One document per line, so that an update reads as a diff */
function writeDocuments(folder, head, tests) {
  const text = `${JSON.stringify(head).slice(0, -1)},\n"tests": [\n${tests.map(t => JSON.stringify(t)).join(',\n')}\n]}\n`
  write(join(__dirname, folder, `${head.description}.json`), text)
  console.log(`${head.description}: ${tests.length} documents`)
}

main().finally(() => {
  for (const dir of checkouts.values()) rmSync(dir, {recursive: true, force: true})
})
