#!/usr/bin/env node
/**
 * Runs the CLI on random folders of schemas with random arguments, and checks what must hold for all of them
 * (test/fuzz/README.md lists it). fast-check makes the cases and shrinks one that fails.
 *
 * Usage, after `bun run build:server`:
 *   node test/fuzz/cli.js [--seed N] [--runs N] [--processes N] [--path P]
 */

const {spawnSync} = require('child_process')
const fc = require('fast-check')
const fs = require('fs')
const {dump} = require('js-yaml')
const minimist = require('minimist')
const {tmpdir} = require('os')
const {basename, dirname, extname, join, relative, resolve, sep} = require('path')
const {Readable} = require('stream')
const {escapePath, isDynamicPattern} = require('tinyglobby')
const {isDeepStrictEqual} = require('util')
const {Worker} = require('worker_threads')

const CLI = resolve(__dirname, '../../dist/src/cli.js')
const {compile, compileFromFile, DEFAULT_OPTIONS} = require('../../dist/src')

const TIME_LIMIT = 20_000 // ms for one run of the CLI, which takes a few

// --- What a case is made of

const NAMES = [
  'cat',
  'dog',
  'c.v1',
  'my file',
  'é',
  '日本',
  '[id]',
  '(x)',
  '{cat,dog}',
  '-dash',
  '!not',
  '#1',
  '50%',
  '%20',
  "it's",
  '$ref',
]
if (process.platform !== 'win32') {
  NAMES.push('cat*', 'what?', 'back\\slash', 'c:d')
}
// (the plain ones more often, so that paths collide and `$ref`s lead somewhere)
const name = fc.oneof(
  {weight: 2, arbitrary: fc.constantFrom('cat', 'dog')},
  {weight: 1, arbitrary: fc.constantFrom(...NAMES)},
)
const extension = fc.oneof(
  {weight: 6, arbitrary: fc.constant('.json')},
  {weight: 3, arbitrary: fc.constantFrom('.yaml', '.yml', '.jsonschema', '.JSON', '')},
)
const folder = fc.array(name, {maxLength: 2}).map(_ => _.join('/'))
const filePath = fc.tuple(folder, name, extension).map(([dir, base, ext]) => join(dir, base + ext))

/** `{$file: n}` stands for a `$ref` to the nth file */
const {schema} = fc.letrec(tie => ({
  schema: fc.oneof(
    {depthSize: 'small'},
    fc.record({type: fc.constantFrom('string', 'number', 'boolean', 'null', 'object')}),
    fc.record({enum: fc.uniqueArray(fc.constantFrom('x', 'y z', 1, null, true), {minLength: 1, maxLength: 3})}),
    fc.record({$file: fc.nat(4)}),
    fc.record({type: fc.constant('string'), format: fc.constant('date')}),
    fc.record({type: fc.constant('array'), items: tie('schema'), maxItems: fc.constantFrom(1, 4)}),
    fc.record(
      {
        title: fc.constantFrom('A', 'B', 'Some title'),
        type: fc.constant('object'),
        properties: fc.dictionary(fc.constantFrom('p', 'q', 'r s', 'é'), tie('schema'), {maxKeys: 3}),
        definitions: fc.dictionary(fc.constantFrom('D', 'e'), tie('schema'), {maxKeys: 1}),
      },
      {requiredKeys: ['type', 'properties']},
    ),
  ),
}))

const document = fc.oneof(
  {weight: 12, arbitrary: fc.record({schema, titled: fc.boolean()})},
  {
    weight: 1,
    arbitrary: fc.record({
      schema: fc.constantFrom(
        true,
        false,
        null,
        7,
        'text',
        [],
        ['x'],
        {type: 'array', minItems: -1},
        {$ref: 'nowhere.json'},
        {$ref: '#/nowhere'},
        {type: 'nonsense'},
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      text: fc.constantFrom('', ' \n', '{', '{"type": }', 'a: [', '\0\xff', 'type: string', '# nothing'),
    }),
  },
  {weight: 1, arbitrary: fc.record({nested: fc.constantFrom(40, 400, 20_000)})},
)
const file = fc.record({
  path: filePath,
  document,
  format: fc.record({
    bom: fc.oneof({weight: 5, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)}),
    crlf: fc.boolean(),
    indent: fc.constantFrom(0, 2),
  }),
  isUnreadable: fc.oneof({weight: 20, arbitrary: fc.constant(false)}, {weight: 1, arbitrary: fc.constant(true)}),
})
const link = fc.record({path: filePath, to: fc.oneof(filePath, folder, fc.constantFrom('.', '..', 'nowhere'))})

/** Each option in every way to write it, and as the API takes it */
const OPTIONS = [
  [[['--readonly'], ['--readonly=true'], ['--readonly', 'true']], {readonly: true}],
  [
    [['--no-additionalProperties'], ['--additionalProperties=false'], ['--additionalProperties', 'false']],
    {additionalProperties: false},
  ],
  [[['--maxItems=2'], ['--maxItems', '2']], {maxItems: 2}],
  [[['--maxItems=-1'], ['--maxItems', '-1']], {maxItems: -1}],
  [[['--declarationStyle=type'], ['--declarationStyle', 'type']], {declarationStyle: 'type'}],
  [[['--no-style.semi'], ['--style.semi=false'], ['--style.semi', 'false']], {style: {semi: false}}],
  [[['--bannerComment='], ['--no-bannerComment']], {bannerComment: ''}],
  [[['--formatTypes.date=Date'], ['--formatTypes.date', 'Date']], {formatTypes: {date: 'Date'}}],
  [[['--unreachableDefinitions'], ['--unreachableDefinitions=true']], {unreachableDefinitions: true}],
  [[['--imports'], ['--imports=true']], {imports: true}],
]

/** How the same command is written */
const spelling = fc.record({
  input: fc.constantFrom('positional', '-i', '--input', '--input='),
  output: fc.constantFrom('positional', '-o', '--output', '--output='),
  paths: fc.constantFrom('relative', 'dotted', 'absolute'),
  hasTrailingSlash: fc.boolean(),
  optionsFirst: fc.boolean(),
  outputFirst: fc.boolean(),
  options: fc.nat(2),
})

const scenario = fc
  .record({
    // The folder of the schemas
    root: fc.oneof({weight: 4, arbitrary: fc.constant('schemas')}, {weight: 1, arbitrary: fc.constantFrom(...NAMES)}),
    // Whether the CLI runs in there, or next to it
    isInRoot: fc.boolean(),
    files: fc.array(file, {maxLength: 5}),
    links: fc.oneof({weight: 3, arbitrary: fc.constant([])}, {weight: 1, arbitrary: fc.array(link, {maxLength: 2})}),
    input: fc.oneof(
      {weight: 4, arbitrary: fc.record({file: fc.nat(4)})},
      {
        weight: 4,
        arbitrary: fc.record({
          folder: fc.oneof({weight: 3, arbitrary: fc.constant('')}, {weight: 1, arbitrary: folder}),
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({
          glob: fc.constantFrom('*', '**/*', '*.json', '**/*.json', '**/*.{json,yaml}', '{cat,dog}/*'),
        }),
      },
      {weight: 1, arbitrary: fc.record({stdin: fc.nat(4)})},
      {weight: 1, arbitrary: fc.record({missing: filePath})},
    ),
    // Relative to the folder of the schemas; undefined for stdout
    output: fc.oneof(
      {weight: 2, arbitrary: fc.constant(undefined)},
      {weight: 4, arbitrary: fc.constantFrom('../out', '../some/new/out', '../out.d.ts', '../types.d.ts/out')},
      {weight: 1, arbitrary: fc.constantFrom('.', 'out', 'cat')},
      {weight: 1, arbitrary: filePath},
    ),
    options: fc.uniqueArray(fc.nat(OPTIONS.length - 1), {maxLength: 2, selector: i => Object.keys(OPTIONS[i][1])[0]}),
    spellings: fc.tuple(spelling, spelling),
  })
  .map(_ => ({
    ..._,
    // Types without a banner can't be told from someone's own, so the CLI doesn't replace those that are in its input
    options: _.options.filter(
      i => (_.output?.startsWith('..') !== false && !_.links.length) || OPTIONS[i][1].bannerComment === undefined,
    ),
  }))

// --- Making one

function textOf({document: {schema, titled, text, nested}, format}, path, files) {
  if (text !== undefined) {
    return text
  }
  if (nested) {
    return '{"items":'.repeat(nested) + '{}' + '}'.repeat(nested)
  }
  const resolved = JSON.parse(JSON.stringify(schema), (_, value) => {
    if (!value || value.$file === undefined) {
      return value
    }
    const target = files[value.$file % files.length].path
    return {$ref: relative(dirname(path), target).split(sep).map(encodeURIComponent).join('/')}
  })
  const document = titled ? {title: 'Titled', ...resolved} : resolved
  const written = /\.ya?ml$/.test(path) ? dump(document) : JSON.stringify(document, null, format.indent)
  return (format.bom ? '\uFEFF' : '') + (format.crlf ? written.replace(/\n/g, '\r\n') : written)
}

function build(parent, {root, files, links}) {
  const top = join(parent, root)
  fs.mkdirSync(top)
  const attempt = make => {
    try {
      make()
    } catch (e) {
      if (!['EEXIST', 'ENOTDIR', 'EISDIR', 'ELOOP', 'ENOENT'].includes(e.code)) {
        throw e // (those: something else in the case has that path)
      }
    }
  }
  for (const file of files) {
    attempt(() => {
      fs.mkdirSync(join(top, dirname(file.path)), {recursive: true})
      fs.writeFileSync(join(top, file.path), textOf(file, file.path, files), {flag: 'wx'})
      fs.chmodSync(join(top, file.path), file.isUnreadable ? 0 : 0o644) // (root can read it all the same)
    })
  }
  for (const {path, to} of links) {
    attempt(() => {
      fs.mkdirSync(join(top, dirname(path)), {recursive: true})
      fs.symlinkSync(relative(join(top, dirname(path)), join(top, to)) || '.', join(top, path))
    })
  }
  return top
}

const isFolder = path => fs.existsSync(path) && fs.statSync(path).isDirectory()

/** Where the input is below the folder of the schemas, unless it is a glob or stdin */
const pathOf = ({input, files}) =>
  input.file !== undefined
    ? files[input.file % files.length].path
    : input.missing !== undefined
      ? join('missing', input.missing)
      : input.folder

/** The arguments, or undefined if there is no such command */
function commandOf({input, output, options, files}, spelling, cwd, top) {
  if (!files.length && (input.file ?? input.stdin) !== undefined) {
    return
  }
  const path = pathOf({input, files})
  const takesSeveral = input.glob !== undefined || (path !== undefined && isFolder(join(top, path)))
  const spell = path => {
    let spelled = relative(cwd, path) || '.'
    if (spelling.paths === 'absolute') {
      spelled = path
    } else if (spelling.paths === 'dotted' || /^[-!]/.test(spelled)) {
      spelled = `./${spelled}`
    }
    // (it turns the name of a file, `types.ts`, into that of a folder)
    return spelling.hasTrailingSlash && takesSeveral && !/\.[cm]?ts$/i.test(spelled) ? `${spelled}/` : spelled
  }
  let from
  if (input.glob !== undefined) {
    from = `${escapePath(spell(top)).replace(/\/$/, '')}/${input.glob}`
  } else if (input.stdin === undefined) {
    from = spell(join(top, path))
  }
  const to = output === undefined ? undefined : spell(join(top, output))

  const flagged = (how, path) => (how.endsWith('=') ? [how + path] : [how, path])
  const paths = []
  // A positional output comes after a positional input
  const isPositional = spelling.input === 'positional'
  if (from !== undefined) {
    paths.push(isPositional ? [from] : flagged(spelling.input, from))
  }
  if (to !== undefined) {
    if (spelling.output !== 'positional') {
      paths.push(flagged(spelling.output, to))
    } else {
      paths.push(isPositional && from !== undefined ? [to] : ['-o', to])
    }
  }
  if (spelling.outputFirst && paths.length === 2 && paths[1][0].startsWith('-')) {
    paths.reverse()
  }
  const flags = options.flatMap(i => OPTIONS[i][0][spelling.options % OPTIONS[i][0].length])
  return (spelling.optionsFirst ? [flags, ...paths] : [...paths, flags]).flat()
}

// --- Running it

const EXIT = new Error('process.exit')
let current // the run that is going on

process.on('unhandledRejection', e => crash(e))
process.on('uncaughtException', e => crash(e))
function crash(e) {
  if (e === EXIT) {
    return
  }
  if (!current) {
    console.error(e)
    process.exit(1)
  }
  current.stderr += `${e?.stack ?? e}\n`
  current.code = 1
}

/**
 * Runs the CLI in this process, which takes milliseconds: a process of its own takes 200 to start. It is loaded
 * again each time, as it starts on its own, and has ended once there is nothing left to do (`beforeExit`).
 */
async function runHere(args, cwd, stdin) {
  current = {code: undefined, stdout: '', stderr: ''}
  const {argv, exit, stdout, stderr} = process
  const writes = [stdout.write, stderr.write]
  const previousDirectory = process.cwd()
  watchdog.start({args, cwd})
  process.chdir(cwd)
  DEFAULT_OPTIONS.cwd = cwd // (read when the library is loaded, which is only once here)
  process.argv = [process.execPath, CLI, ...args]
  process.exit = code => {
    current.code ??= code ?? 0
    throw EXIT
  }
  stdout.write = text => Boolean((current.stdout += text))
  stderr.write = (text, onWritten) => {
    current.stderr += text
    if (typeof onWritten === 'function') {
      setImmediate(onWritten)
    }
    return true
  }
  Object.defineProperty(process, 'stdin', {value: Readable.from([Buffer.from(stdin ?? '')]), configurable: true})
  try {
    delete require.cache[CLI]
    try {
      require(CLI)
    } catch (e) {
      crash(e)
    }
    await new Promise(done => process.once('beforeExit', () => setImmediate(done)))
  } finally {
    ;[stdout.write, stderr.write] = writes
    Object.assign(process, {argv, exit})
    process.chdir(previousDirectory)
    watchdog.stop()
  }
  const result = {...current, code: current.code ?? 0}
  current = undefined
  return result
}

function runProcess(args, cwd, stdin) {
  const {status, signal, stdout, stderr} = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input: stdin ?? '',
    encoding: 'utf-8',
    timeout: TIME_LIMIT,
  })
  return {code: signal ?? status, stdout, stderr}
}

/** Ends this process if a run takes too long: a loop that never ends can't be stopped from the inside */
const watchdog = {
  start(what) {
    this.worker ??= new Worker(
      `const {parentPort} = require('worker_threads')
       let timer
       parentPort.on('message', what => {
         clearTimeout(timer)
         timer = what && setTimeout(() => {
           require('fs').writeSync(2, 'The CLI did not end within ${TIME_LIMIT} ms: ' + what + '\\n')
           process.kill(process.pid, 'SIGKILL')
         }, ${TIME_LIMIT})
       })`,
      {eval: true},
    )
    this.worker.unref()
    this.worker.postMessage(`${JSON.stringify(what)} in the case of ${process.argv.slice(2).join(' ')}`)
  },
  stop() {
    this.worker.postMessage('')
  },
}

/** Where a file is once links are followed, whether or not it is there yet */
function realPath(path) {
  return fs.existsSync(path) || path === dirname(path)
    ? fs.realpathSync(path)
    : join(realPath(dirname(path)), basename(path))
}

/** Every path below `parent`: the text of a file, where a link leads, or that it is a folder */
function snapshot(parent, below = '', paths = new Map()) {
  for (const entry of fs.readdirSync(join(parent, below), {withFileTypes: true})) {
    const path = join(below, entry.name)
    if (entry.isDirectory()) {
      paths.set(path, 'a folder')
      snapshot(parent, path, paths)
    } else if (entry.isSymbolicLink()) {
      paths.set(path, `a link to ${fs.readlinkSync(join(parent, path))}`)
    } else {
      paths.set(path, readable(join(parent, path)))
    }
  }
  return paths
}

function readable(path) {
  try {
    return `text: ${fs.readFileSync(path, 'utf-8')}`
  } catch (e) {
    return e.code
  }
}

// --- What must hold

/** Whether a file in a snapshot has a schema in it. One with a mistake counts too, if its name says that it is one */
function isSchema(path, content) {
  const text = content.replace(/^text: \uFEFF?/, '')
  if (/\.(json|jsonschema|ya?ml)$/i.test(path)) {
    return /[{:]|^\s*(true|false)\s*$/.test(text)
  }
  try {
    return ['object', 'boolean'].includes(typeof (JSON.parse(text) ?? 0))
  } catch {
    return false
  }
}

/** The errors of several files are printed in the order that they are found, which can be any */
// (what it wrote, and how long that took. It says so on stderr if stdout, here that of this process, is a file)
const withoutTime = output => output.replace(/^Wrote .* \(\d+ ms\)\n/m, '')
const sorted = result => ({
  ...result,
  stdout: withoutTime(result.stdout),
  stderr: withoutTime(result.stderr).split('\n').sort(),
})

class Broken extends Error {}
function must(holds, rule, ...details) {
  if (!holds) {
    throw new Broken([rule, ...details.map(_ => (typeof _ === 'string' ? _ : JSON.stringify(_, null, 2)))].join('\n'))
  }
}

/** The files that a folder has below it, also through so many links. A link back up is passed over */
function filesBelow(path, maxLinks, below = '', ancestors = []) {
  const real = fs.realpathSync(join(path, below))
  if (ancestors.includes(real)) {
    return []
  }
  return fs.readdirSync(join(path, below)).flatMap(entry => {
    const at = join(below, entry)
    if (!isFolder(join(path, at))) {
      return [at]
    }
    const isLink = fs.lstatSync(join(path, at)).isSymbolicLink()
    return isLink && !maxLinks ? [] : filesBelow(path, maxLinks - isLink, at, [...ancestors, real])
  })
}

const isList = path => /^\uFEFF?\s*\[/.test(fs.readFileSync(path, 'utf-8')) || isYAMLList(path)
const isYAMLList = path => /\.ya?ml$/.test(path) && /^\uFEFF?(\[\]|- )/.test(fs.readFileSync(path, 'utf-8'))
const typesFor = path => `${path.slice(0, path.length - extname(path).length)}.d.ts`

async function check(scenario, run = runHere) {
  const parent = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'json2ts-fuzz-')))
  try {
    const cases = scenario.spellings.map((spelling, i) => {
      const project = join(parent, String(i), 'project')
      fs.mkdirSync(project, {recursive: true})
      const top = build(project, scenario)
      const cwd = scenario.isInRoot ? top : project
      return {project, top, cwd, args: commandOf(scenario, spelling, cwd, top)}
    })
    const [{project, top, cwd, args}, other] = cases
    if (!args) {
      return
    }
    const {files, input, output, options} = scenario
    const path = pathOf(scenario)
    // (one that isn't there, but could be a glob, is a glob)
    if (
      path !== undefined &&
      !fs.existsSync(join(top, path)) &&
      cases.some(({args}) => args.some(_ => isDynamicPattern(_.replace('--input=', ''))))
    ) {
      return
    }
    const piped = input.stdin === undefined ? undefined : files[input.stdin % files.length]
    const stdin = piped && textOf(piped, 'stdin.json', files)
    const isMulti = input.glob !== undefined || (path !== undefined && isFolder(join(top, path)))
    // (before there are outputs, to which a link may lead)
    // Through two links there may be files that are listed already, which the CLI passes over
    const [inputs, allInputs] = [1, Infinity].map(maxLinks =>
      isMulti && path !== undefined ? filesBelow(join(top, path), maxLinks).map(_ => join(path, _)) : [],
    )
    const before = snapshot(project)
    const result = await run(args, cwd, stdin)
    const after = snapshot(project)
    const told = [{args, cwd: relative(parent, cwd)}, result]

    // A failure says what is wrong, and where
    must(result.code === 0 || result.code === 1, 'The exit code is 0 or 1', ...told)
    must(!/^\s+at /m.test(result.stderr), 'No stack trace is printed', ...told)
    if (result.code) {
      must(/^error: /m.test(result.stderr), 'A failure prints an error', ...told)
      must(!result.stdout, 'A failure prints nothing to stdout', ...told)
      const names = [scenario.root, output, path, input.glob, ...files, ...scenario.links]
        .map(_ => basename(_?.path ?? _ ?? ''))
        .flatMap(_ => [_, basename(_, extname(_))])
        .filter(Boolean)
      const isNamed =
        names.some(_ => result.stderr.includes(_) || result.stderr.includes(JSON.stringify(_).slice(1, -1))) ||
        args.some(_ => result.stderr.includes(`"${_.replace(/^--?\w+=/, '')}"`))
      // (`$ref` errors don't if there is one schema, as it is known then)
      const isKnown = piped || (!isMulti && /\$ref/.test(result.stderr)) || / --\w/.test(result.stderr)
      must(isNamed || isKnown, 'An error names the file, or the option', ...told)
    }

    // Only the output changes
    const target = output === undefined ? undefined : relative(project, realPath(join(top, output))) || '.'
    const changes = [...after].filter(([path, content]) => before.get(path) !== content)
    must(
      [...before.keys()].every(path => after.has(path)),
      'Nothing is deleted',
      ...told,
    )
    must(
      changes.every(([path]) => !before.has(path) || !isSchema(path, before.get(path))),
      'No schema is changed',
      ...told,
      changes,
    )
    // (links that are there are followed: whoever made them wants that)
    const linked = [...before].filter(([, content]) => content.startsWith('a link to'))
    const targets = [target, ...linked.map(([path]) => relative(project, realPath(join(project, path))))]
    const isWithin = path => target !== undefined && targets.some(target => !relative(target, path).startsWith('..'))
    must(
      changes.every(
        ([path, content]) => isWithin(path) || (content === 'a folder' && !relative(path, target).startsWith('..')),
      ),
      'Nothing is written outside the output path',
      ...told,
      changes,
    )
    must(!result.code || !changes.length, 'A failure writes nothing', ...told, changes)

    // A success has all the output there is to have
    const written = new Map(changes.filter(([, content]) => content !== 'a folder'))
    if (!result.code) {
      const given = Object.assign({}, ...options.map(i => OPTIONS[i][1]))
      const fromAPI = path =>
        compileFromFile(join(top, path), given).then(
          _ => _,
          e => `(the API fails: ${e})`,
        )
      if (piped) {
        if (piped.document.titled && !/\$ref/.test(stdin)) {
          const types = await compile(JSON.parse(stdin.replace(/^\uFEFF/, '')), 'NoName', given)
          must(
            (output === undefined ? result.stdout : written.get(target)?.slice(6)) === types,
            'stdin gives what the API gives',
            ...told,
            types,
          )
        }
      } else if (!isMulti) {
        const types = await fromAPI(path)
        must(
          (output === undefined ? result.stdout : written.get(target)?.slice(6)) === types,
          'A file gives what the API gives',
          ...told,
          types,
        )
      } else if (output === undefined || (/\.[cm]?ts$/.test(output) && fs.statSync(join(top, output)).isFile())) {
        const types = output === undefined ? result.stdout : written.get(target)?.slice(6)
        const names = [...(types ?? '').matchAll(/^export (?:interface|type|(?:const )?enum) (\S+)/gm)].map(_ => _[1])
        must(names.length, 'Several schemas give types', ...told, [...written.keys()])
        must(new Set(names).size === names.length, 'Each type is declared once', ...told, types)
        must(target === undefined || written.size === 1, 'There are no other files', ...told, [...written.keys()])
      } else if (path !== undefined) {
        const outputOf = schema =>
          relative(project, realPath(join(project, target, typesFor(relative(path, schema)))))
        const schemas = inputs.filter(_ => !isList(join(top, _)))
        must(schemas.length, 'It is an error if there is nothing to compile', ...told)
        for (const schema of schemas) {
          const out = outputOf(schema)
          must(written.has(out), `There are types for ${schema}`, ...told, [...written.keys()])
          if (!given.imports) {
            const types = await fromAPI(schema)
            must(
              written.get(out).slice(6) === types,
              `A folder gives what the API gives for ${schema}`,
              ...told,
              types,
            )
          }
        }
        must(
          [...written.keys()].every(_ => allInputs.map(outputOf).includes(_)),
          'There are no other files',
          ...told,
          [...written.keys()],
        )
      } else {
        must(written.size, 'A glob gives files', ...told)
      }
    }

    // Again, and written in another way
    const again = await run(args, cwd, stdin)
    must(
      isDeepStrictEqual(sorted(again), sorted(result)) && isDeepStrictEqual(snapshot(project), after),
      'The same again does the same',
      ...told,
      again,
    )
    if (result.code === 0 && output !== undefined) {
      const checked = await run([...args, '--check'], cwd, stdin)
      must(checked.code === 0, 'What was just written is up to date', ...told, checked)
      must(isDeepStrictEqual(snapshot(project), after), 'A check writes nothing', ...told, checked)
    }
    const {code, stdout, stderr} = await run(other.args, other.cwd, stdin)
    must(
      code === result.code &&
        withoutTime(stdout) === withoutTime(result.stdout) &&
        isDeepStrictEqual(snapshot(other.project), after),
      'The same command written in another way does the same',
      ...told,
      {args: other.args, code, stdout, stderr},
    )
    return {code: result.code, files: written.size, isMulti}
  } finally {
    fs.rmSync(parent, {recursive: true, force: true})
  }
}

// --- All of them

async function main() {
  const defaults = {seed: 1, runs: 2000, processes: 20, path: undefined}
  const args = minimist(process.argv.slice(2), {default: defaults, string: ['path']})
  const unknown = Object.keys(args).filter(_ => _ !== '_' && !(_ in defaults))
  if (unknown.length || args._.length) {
    throw new Error(`Unknown arguments: ${[...unknown, ...args._].join(' ')}`)
  }
  if (!fs.existsSync(CLI)) {
    throw new Error('Run `bun run build:server` first')
  }

  const count = {}
  const test = async (run, numRuns, flags) => {
    let details
    await fc.assert(
      fc.asyncProperty(scenario, async case_ => {
        const outcome = await check(case_, run)
        const kind = !outcome ? 'no command' : outcome.code ? 'error' : outcome.isMulti ? 'several files' : 'one file'
        count[kind] = (count[kind] ?? 0) + 1
      }),
      {
        seed: args.seed,
        path: args.path,
        numRuns,
        noDefaultPlugins: true, // (they throw an error with less to go on)
        plugins: [() => ({onAllRunsComplete: _ => void (details = _)})],
      },
    )
    if (!details.failed) {
      return true
    }
    const {counterexample, counterexamplePath, errorInstance, numRuns: runs, numShrinks} = details
    console.log(`${errorInstance?.stack}\n\nThe case:\n${fc.stringify(counterexample?.[0])}\n`)
    console.log(`After ${runs} runs, and ${numShrinks} steps to make it smaller. To see it again:`)
    console.log(`  node test/fuzz/cli.js --seed ${args.seed} ${flags} --path ${counterexamplePath}`)
    process.exitCode = 1
    return false
  }
  if (args.runs && !(await test(runHere, args.runs, `--runs ${args.runs}`))) {
    return
  }
  if (args.processes && !(await test(runProcess, args.processes, `--runs 0 --processes ${args.processes}`))) {
    return
  }
  console.log(`Nothing broken with seed ${args.seed}. Cases:`, count)
}

main()
