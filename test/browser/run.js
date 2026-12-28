#!/usr/bin/env node
/**
 * Runs the built package in Chrome, bundled by esbuild without any plugin or setting, and checks that it does the same
 * as in Node. Exits non-zero if not.
 *
 *   bun run build:server
 *   bun run browser          # CHROME=<path> to choose the browser
 *
 * browser.test.ts covers more, but without a real browser.
 */
const assert = require('assert')
const {spawn} = require('child_process')
const {buildSync} = require('esbuild')
const {mkdtempSync, readdirSync, readFileSync, rmSync} = require('fs')
const {createServer} = require('http')
const {tmpdir} = require('os')
const {join} = require('path')
const {compile} = require('../../dist/src')

const SCHEMAS = join(__dirname, '..', 'corpus', 'schemas')
const TIMEOUT = 60_000

/** Runs in the browser */
async function test(files) {
  const result = {outputs: {}}
  try {
    for (const file of files) {
      const schema = await (await fetch(`/schemas/${file}`)).json()
      result.outputs[file] = await compile(schema, file)
    }
    const schema = {properties: {pet: {$ref: 'pet.yaml'}}, additionalProperties: false}
    result.withRef = await compile(schema, 'Owner', {bannerComment: '', cwd: `${location.origin}/refs`})
    try {
      result.withFile = await compileFromFile('owner.json')
    } catch (error) {
      result.withFile = error.message
    }
  } catch (error) {
    result.error = String(error?.stack ?? error)
  }
  await fetch('/result', {method: 'POST', body: JSON.stringify(result)})
}

async function main() {
  const {outputFiles} = buildSync({
    bundle: true,
    entryPoints: [join(__dirname, 'entry.mjs')],
    platform: 'browser',
    write: false,
  })
  const files = readdirSync(SCHEMAS)
  const pages = {
    '/': ['text/html', '<!doctype html><script src="library.js"></script><script src="test.js"></script>'],
    '/library.js': ['text/javascript', outputFiles[0].text],
    '/test.js': [
      'text/javascript',
      `addEventListener('error', _ => fetch('/result', {method: 'POST', body: JSON.stringify({error: _.message})}))
      ;(${test})(${JSON.stringify(files)})`,
    ],
    '/refs/pet.yaml': ['text/yaml', 'title: Pet\nproperties:\n  name:\n    type: string\nadditionalProperties: false\n'],
    ...Object.fromEntries(
      files.map(_ => [`/schemas/${_}`, ['application/json', readFileSync(join(SCHEMAS, _), 'utf8')]]),
    ),
  }

  const {promise, resolve, reject} = Promise.withResolvers()
  const server = createServer(async (request, response) => {
    if (request.url === '/result') {
      const chunks = await request.toArray()
      response.end()
      return resolve(JSON.parse(Buffer.concat(chunks).toString()))
    }
    const [type, body] = pages[request.url] ?? []
    response.writeHead(body ? 200 : 404, {'content-type': `${type}; charset=utf-8`}).end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

  const profile = mkdtempSync(join(tmpdir(), 'json2ts-chrome-'))
  const chrome = spawn(
    process.env.CHROME || 'google-chrome',
    [
      '--headless',
      '--no-sandbox', // (it needs rights that containers don't give, and all it opens is ours)
      '--no-first-run',
      '--disable-background-networking',
      '--disable-component-update',
      `--user-data-dir=${profile}`,
      `http://127.0.0.1:${server.address().port}/`,
    ],
    {detached: true, stdio: 'ignore'}, // (in a group of its own, to stop all of its processes)
  )
  const closed = new Promise(resolve => chrome.on('close', resolve))
  chrome.on('error', error => reject(new Error(`Can't start Chrome (${error.message}). Set CHROME to its path`)))
  chrome.on('exit', code => reject(new Error(`Chrome stopped, with code ${code}`)))
  const timeout = setTimeout(() => reject(new Error(`No result after ${TIMEOUT / 1000} seconds`)), TIMEOUT)
  let result
  try {
    result = await promise
  } finally {
    clearTimeout(timeout)
    server.close()
    server.closeAllConnections()
    if (chrome.exitCode === null && chrome.pid) {
      process.kill(-chrome.pid, 'SIGKILL')
      await closed
    }
    rmSync(profile, {recursive: true, force: true, maxRetries: 10})
  }

  assert.equal(result.error, undefined)
  for (const file of files) {
    const schema = JSON.parse(pages[`/schemas/${file}`][1])
    assert.equal(result.outputs[file], await compile(schema, file), `${file} compiles to something else in the browser`)
  }
  assert.equal(
    result.withRef,
    'export interface Owner {\n  pet?: Pet;\n}\nexport interface Pet {\n  name?: string;\n}\n',
  )
  assert.equal(result.withFile, 'Unable to read file "owner.json" (there are no files in a browser)')
  console.log(`${files.length} schemas compile to the same types in Chrome as in Node.js`)
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
