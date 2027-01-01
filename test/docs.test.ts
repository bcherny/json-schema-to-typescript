import {beforeAll, describe, expect, test} from 'bun:test'
import {spawnSync} from 'child_process'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {dirname, join, posix, resolve} from 'path'
import ts from 'typescript'
import {compile} from '../src'
import {hasOnly} from './e2eCases'
import {STANDARD} from './standardSchema'

const suite = hasOnly() ? describe.skip : describe

interface Example {
  /** Where it starts, such as `docs/api.md:3` */
  place: string
  language: string
  code: string
}

const DOCS = ['README.md', ...readdirSync('docs').map(_ => `docs/${_}`)]
const examples = new Map(DOCS.map(file => [file, examplesIn(file)]))

/** The code blocks of a Markdown file. One in a list is indented. */
function examplesIn(file: string): Example[] {
  const text = readFileSync(file, 'utf8')
  return [...text.matchAll(/^( *)```(\w+)\n([^]*?)^\1```$/gm)].map(({index, 1: indent, 2: language, 3: code}) => ({
    place: `${file}:${text.slice(0, index).split('\n').length}`,
    language,
    code: code.replace(new RegExp(`^${indent}`, 'gm'), ''),
  }))
}

/** Whether it is code to copy, and not types that we generate, which import nothing but types */
const isProgram = ({language, code}: Example) =>
  language === 'js' || (language === 'ts' && /^import (?!type )/m.test(code))

// What `./types/person.ts` is in the examples. (The test below checks that we generate it.)
const PERSON = examples.get('docs/cli.md')!.find(_ => _.code.startsWith('// types/person.ts\n'))!.code
// And `./person.ts`, with validators
const PERSON_SCHEMA = JSON.parse(examples.get('README.md')!.find(_ => _.language === 'json')!.code)
// And `./api.js` or `./api.ts`
const API = JSON.parse(examples.get('docs/openapi.md')!.find(_ => _.language === 'json')!.code)

test('the docs only link to files that are in the npm package', () => {
  const {files}: {files: string[]} = JSON.parse(readFileSync('package.json', 'utf8'))
  // (npm adds the README itself. The others are for people who work on this library, and have the repository)
  const packed = [...files, 'README.md', 'CONTRIBUTING.md', 'ARCHITECTURE.md']
  const missing = DOCS.flatMap(file =>
    [...readFileSync(file, 'utf8').matchAll(/\]\((?!\w+:|#)([^)#]+)/g)]
      .map(_ => posix.join(posix.dirname(file), _[1]))
      .filter(_ => !existsSync(_) || !packed.some(path => _ === path || _.startsWith(`${path}/`)))
      .map(_ => `${file} links to ${_}`),
  )
  expect(missing).toEqual([])
})

// Most are JavaScript, for everyone to copy, but have to work in a strict TypeScript project too
suite('the code in the docs has no type errors', () => {
  // For an example that shows a call alone
  const PRELUDE = `import {compileFromFile} from 'json-schema-to-typescript'
declare function loadSchema(url: string): Promise<string>
`
  /** What the examples use of packages that we don't install */
  const PACKAGES = {
    ai: `
export declare function tool<Input, Output>(_: {
  description: string
  inputSchema: Standard<unknown, Input>
  execute(input: Input): Promise<Output>
}): Output`,
    '@modelcontextprotocol/server': `
export declare class McpServer {
  constructor(_: {name: string; version: string})
  registerTool<Input>(
    name: string,
    _: {inputSchema: Standard<unknown, Input>},
    execute: (input: Input) => Promise<{content: {type: 'text'; text: string}[]}>,
  ): void
}`,
  }
  const scripts = [...examples.values()].flat().filter(isProgram)
  const files = scripts.map(({place}) => resolve(`${place.replace(/\W/g, '-')}.mts`))
  const sources = new Map([
    ...scripts.map(({code}, i) => [files[i], code.includes('import ') ? code : PRELUDE + code] as const),
    [resolve('types/person.ts'), PERSON],
    ...Object.entries(PACKAGES).map(([name, code]) => [resolve(`${name}.ts`), STANDARD + code] as const),
  ])
  const options: ts.CompilerOptions = {
    allowImportingTsExtensions: true,
    module: ts.ModuleKind.NodeNext,
    noEmit: true,
    paths: {
      'json-schema-to-typescript': [resolve('dist/src/index.d.ts')],
      ...Object.fromEntries(Object.keys(PACKAGES).map(_ => [_, [resolve(`${_}.ts`)]])),
    },
    skipLibCheck: true,
    strict: true,
    types: ['node'],
  }
  const host = ts.createCompilerHost(options)
  const {fileExists, readFile} = host
  host.directoryExists = undefined // or it would not look in types/, which doesn't exist
  host.fileExists = _ => sources.has(resolve(_)) || fileExists(_)
  host.readFile = _ => sources.get(resolve(_)) ?? readFile(_)
  let program: ts.Program
  beforeAll(async () => {
    sources.set(resolve('person.ts'), await compile(PERSON_SCHEMA, 'Person', {exportSchema: true, validators: true}))
    sources.set(resolve('api.ts'), await compile(API, 'Api', {validators: true}))
    program = ts.createProgram([...sources.keys()], options, host)
  })

  test.each(scripts.map((_, i) => [_.place, files[i]]))('%s', (_, file) => {
    const errors = ts.getPreEmitDiagnostics(program, program.getSourceFile(file))
    expect(errors.map(_ => ts.flattenDiagnosticMessageText(_.messageText, '\n'))).toEqual([])
  })
})

// The schema is the last JSON above it. If that names its files (`// schemas/person.json`), so does the output, and the
// command that makes it is the last one above it.
suite('the TypeScript in the docs is what the JSON above it gives', () => {
  for (const all of examples.values()) {
    all.forEach((example, i) => {
      const {place, language, code} = example
      if (language !== 'ts' || isProgram(example)) {
        return
      }
      const above = (language: string) =>
        all
          .slice(0, i)
          .filter(_ => _.language === language)
          .pop()!.code
      test(place, async () => {
        const schemas = filesIn(above('json'))
        if (schemas.size) {
          expect(runCommand(above('sh'), schemas, [...filesIn(code).keys()])).toEqual(filesIn(code))
        } else {
          // (the docs may leave out the other types)
          expect(await compile(JSON.parse(above('json')), 'Example')).toContain(code)
        }
      })
    })
  }
})

/** The files in an example that has a comment with the path above each */
function filesIn(code: string): Map<string, string> {
  const [, ...parts] = code.split(/^\/\/ (\S+\.\w+)\n/m)
  return new Map(parts.flatMap((path, i) => (i % 2 ? [] : [[path, parts[i + 1]]])))
}

/** @returns the `outputs` that the command writes, without the comment at the top */
function runCommand(command: string, inputs: Map<string, string>, outputs: string[]): Map<string, string> {
  const [npx, json2ts, ...args] = command.trim().split(/\s+/)
  expect([npx, json2ts]).toEqual(['npx', 'json2ts'])
  const directory = mkdtempSync(join(tmpdir(), 'json2ts-docs-'))
  try {
    for (const [path, text] of inputs) {
      mkdirSync(dirname(join(directory, path)), {recursive: true})
      writeFileSync(join(directory, path), text)
    }
    const cli = resolve('dist/src/cli.js')
    const {stderr} = spawnSync('node', [cli, ...args, '--bannerComment='], {cwd: directory, encoding: 'utf8'})
    expect(stderr).toBe('')
    return new Map(outputs.map(_ => [_, readFileSync(join(directory, _), 'utf8')]))
  } finally {
    rmSync(directory, {recursive: true, force: true})
  }
}
