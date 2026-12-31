import {afterAll, beforeAll, describe, expect, test} from 'bun:test'
import {ExecException, exec, execFileSync, spawnSync} from 'child_process'
import {
  closeSync,
  openSync,
  readFileSync,
  unlinkSync,
  readdirSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import {availableParallelism, tmpdir} from 'os'
import {dirname, join, resolve, posix} from 'path'
import * as rimraf from 'rimraf'
import {hasOnly} from './e2eCases'
import {withoutSuccess} from './successLine'

const suite = hasOnly() ? describe.skip : describe

type Result = {error: ExecException | null; stdout: string; stderr: string}

// Most of a CLI test is node starting up, so every invocation is spawned before the
// first CLI test runs (at most one per core at a time) and each test then awaits
// its own result. Tests that write to a file each use their own path, so they can
// overlap too.
const spawners: (() => void)[] = []
const results = new Map<string, Promise<Result>>()
let running = 0
const waiting: (() => void)[] = []
async function run(command: string, input?: string, cwd?: string): Promise<Result> {
  if (running >= availableParallelism()) {
    await new Promise<void>(_ => waiting.push(_))
  }
  running++
  try {
    return await new Promise<Result>(done => {
      const child = exec(command, {encoding: 'utf-8', cwd}, (error, stdout, stderr) =>
        done({error, stdout: withoutSuccess(stdout), stderr}),
      )
      child.stdin!.end(input)
    })
  } finally {
    running--
    waiting.shift()?.()
  }
}

// Piped input resolves its Prettier config from the working directory, so the
// stdin tests run from test/resources, whose .prettierrc pins the default style.
const STDIN_CWD = resolve('test/resources')
const CLI = resolve('dist/src/cli.js')

function cliTest(
  name: string,
  command: string,
  check: (output: Omit<Result, 'error'>) => void,
  input?: string,
  cwd?: string,
) {
  spawners.push(() => results.set(name, run(command, input, cwd)))
  test(name, async () => {
    const {error, ...output} = await results.get(name)!
    process.stderr.write(output.stderr) // keep it visible, as it is for a CLI run by hand
    if (error) {
      throw error
    }
    check(output)
  })
}

// Like cliTest, for an invocation that must fail: the check gets the exit code and both streams.
function cliFailTest(
  name: string,
  command: string,
  check: (output: {code?: number | string; stdout: string; stderr: string}) => void,
  input?: string,
) {
  spawners.push(() => results.set(name, run(command, input)))
  test(name, async () => {
    const {error, stdout, stderr} = await results.get(name)!
    expect(error).not.toBeNull()
    check({code: error!.code, stdout, stderr})
  })
}

/** A command that must fail, with `message` on stderr */
function cliErrorTest(name: string, command: string, message: string) {
  cliFailTest(name, command, ({stderr}) => expect(stderr).toContain(message))
}

const expectFile = (path: string) => () => {
  expect(readFileSync(path, 'utf-8')).toMatchSnapshot()
  unlinkSync(path)
}

// Everything the file-writing tests below create, for afterAll to clear when a
// filtered run spawned them all but only ran some.
const OUTPUTS = [
  ...[1, 2, 3, 4, 5, 6].map(n => `./test/resources/ReferencedType.${n}.d.ts`),
  './test/resources/prettier-output/Enum.d.ts',
  './test/resources/MultiSchema/out',
  './test/resources/MultiSchema/foo',
  './test/resources/MultiSchemaRefs/response/out',
  './test/resources/MultiSchema2/out',
  './test/resources/MultiSchema/extraArgs.d.ts',
  './test/resources/Imports/out',
  './test/resources/123',
  './test/resources/dup.1.d.ts',
  './test/resources/dup.2.d.ts',
  './test/resources/SameName/out',
  './test/resources/SameName/linked',
]

suite('CLI', () => {
  // bun skips these hooks when no CLI test is selected (`-t`, `only`), so such a
  // run spawns nothing; and afterAll waits for every child, so none outlives the
  // run to write into the working tree after bun has exited.
  beforeAll(() => {
    // Made here and not checked in: git on Windows writes a symlink as a text file by default
    rimraf.sync('./test/resources/SameName/linked')
    mkdirSync('./test/resources/SameName/linked')
    symlinkSync(resolve('test/resources/SameName/folders/nested'), './test/resources/SameName/linked/v2', 'junction')
    symlinkSync(
      resolve('test/resources/SameName/folders/nested'),
      './test/resources/SameName/linked/latest',
      'junction',
    )
    if (process.platform !== 'win32') {
      const nested = resolve('test/resources/SameName/folders/nested/a.json')
      mkdirSync('./test/resources/SameName/linked/file')
      symlinkSync(nested, './test/resources/SameName/linked/file/a.json')
      symlinkSync(nested, './test/resources/SameName/linked/file/a.yaml')
    }
    // Made here and not checked in: a multi-line banner for --bannerComment to read from a file (#255)
    mkdirSync('./test/resources/BannerComment')
    writeFileSync(
      './test/resources/BannerComment/banner.txt',
      '// Project Foo. Do not edit this file: it is generated.\n// And a second line, so the shell way (`--bannerComment "$(cat banner.txt)"`) hurts.',
    )
    spawners.forEach(spawn => spawn())
  })
  afterAll(async () => {
    await Promise.all(results.values())
    OUTPUTS.forEach(path => rimraf.sync(path))
    rmSync('./test/resources/BannerComment', {recursive: true, force: true})
  })

  cliTest(
    'pipe in, pipe out',
    `node ${CLI}`,
    ({stdout, stderr}) => {
      // stderr must stay clean too: no warnings (e.g. Node deprecation notices) for a plain stdin run
      expect(stderr).toBe('')
      expect(stdout).toMatchSnapshot()
    },
    readFileSync('./test/resources/ReferencedType.json', 'utf-8'),
    STDIN_CWD,
  )

  cliTest(
    'pipe in (schema without ID), pipe out',
    `node ${CLI}`,
    ({stdout}) => expect(stdout).toMatchSnapshot(),
    readFileSync('./test/resources/ReferencedTypeWithoutID.json', 'utf-8'),
    STDIN_CWD,
  )

  cliTest(
    'pipe in (schema without title or ID), pipe out',
    `node ${CLI}`,
    ({stdout}) => expect(stdout).toMatchSnapshot(),
    readFileSync('./test/resources/NoTitleOrID.json', 'utf-8'),
    STDIN_CWD,
  )

  cliTest('file in (no flags), pipe out', 'node dist/src/cli.js ./test/resources/ReferencedType.json', ({stdout}) =>
    expect(stdout).toMatchSnapshot(),
  )

  // The file name is the fallback type name, and `2024` has no identifier characters left
  // once the leading digits are stripped: the root used to get an empty name and the CLI
  // printed nothing but the banner comment.
  cliTest(
    'file in (untitled schema, digits-only file name), pipe out',
    'node dist/src/cli.js ./test/resources/DigitsOnlyName/2024.json',
    ({stdout}) => expect(stdout).toMatchSnapshot(),
  )

  // A file that is nothing but `false` (or `true`) is a boolean schema, declared under the file's name
  cliTest(
    'file in (boolean root schema), pipe out',
    'node dist/src/cli.js ./test/resources/BooleanRoot/Nothing.json',
    ({stdout}) => expect(stdout).toContain('export type Nothing = never;'),
  )

  cliTest(
    'pipe in (boolean root schema), pipe out',
    `node ${CLI}`,
    ({stdout}) => expect(stdout).toContain('export type NoName = unknown;'),
    'true',
    STDIN_CWD,
  )

  cliTest(
    'file in (--input), pipe out',
    'node dist/src/cli.js --input ./test/resources/ReferencedType.json',
    ({stdout}) => expect(stdout).toMatchSnapshot(),
  )

  cliTest('file in (-i), pipe out', 'node dist/src/cli.js -i ./test/resources/ReferencedType.json', ({stdout}) =>
    expect(stdout).toMatchSnapshot(),
  )

  cliTest(
    'file in (-i), unreachable definitions flag, pipe out',
    'node dist/src/cli.js -i ./test/resources/DefinitionsOnly.json --unreachableDefinitions',
    ({stdout}) => expect(stdout).toMatchSnapshot(),
  )

  cliTest(
    'file in (-i), style flags, pipe out',
    'node dist/src/cli.js -i ./test/resources/Enum.json --style.singleQuote --no-style.semi',
    ({stdout}) => expect(stdout).toMatchSnapshot(),
  )

  // https://github.com/bcherny/json-schema-to-typescript/issues/183: one dotted flag per format
  cliTest(
    'file in (-i), formatTypes flags, pipe out',
    'node dist/src/cli.js -i ./test/resources/FormatTypes.json --formatTypes.date-time=Date --formatTypes.uri URL',
    ({stdout}) => {
      expect(stdout).toContain('createdAt: Date;')
      expect(stdout).toContain('links?: URL[];')
      expect(stdout).toContain('email?: string;')
    },
  )

  // https://github.com/bcherny/json-schema-to-typescript/issues/631: `$refOptions` are dotted
  // flags like `style`; quoted, because of the `$`. These fixtures spell their `$ref`s relative
  // to the repository root, which only resolves with `externalReferenceResolution: 'root'`.
  const quote = process.platform === 'win32' ? '"' : "'"
  // 'false' used to stay a string, which is truthy: external files were read all the same
  cliErrorTest(
    '$refOptions: a flag set to false is off',
    `node dist/src/cli.js -i ./test/resources/cycle.3.json ${quote}--$refOptions.resolve.external=false${quote}`,
    'Unable to follow $ref "./cycle.4.json" to another file: $refOptions.resolve.external is off',
  )

  cliTest(
    'file in (-i), $refOptions flag, pipe out',
    `node dist/src/cli.js -i ./test/resources/refOptions/specific/specific.yml ${quote}--$refOptions.dereference.externalReferenceResolution=root${quote}`,
    ({stdout}) => {
      expect(stdout).toContain('export type Specific =')
      expect(stdout).toContain('export interface Common {')
    },
  )

  // https://github.com/bcherny/json-schema-to-typescript/issues/199: an explicit `false` for a
  // style flag has to become a boolean, however it is spelled
  for (const flag of ['--no-style.singleQuote', '--style.singleQuote false', '--style.singleQuote=false']) {
    cliTest(
      `file in (-i), style boolean with explicit false value (${flag}), pipe out`,
      `node dist/src/cli.js -i ./test/resources/Enum.json ${flag}`,
      ({stdout}) => expect(stdout).toContain('fstype?: "ext3" | "ext4" | "btrfs"'),
    )
  }

  // The same for an option flag: `=false` and ` false` only parse as booleans for flags
  // minimist knows are boolean, and inferStringEnumKeysFromValues was missing from that list
  for (const flag of [
    '--no-inferStringEnumKeysFromValues',
    '--inferStringEnumKeysFromValues false',
    '--inferStringEnumKeysFromValues=false',
  ]) {
    cliTest(
      `file in (-i), option boolean with explicit false value (${flag}), pipe out`,
      `node dist/src/cli.js -i ./test/resources/RefSiblings/country.json ${flag}`,
      ({stdout}) => expect(stdout).toContain('export type Country = "NL" | "DE" | "BE"'),
    )
  }

  // `--maxItems -1` (the spelling --help suggests) used to reach minimist as the flag `maxItems`
  // with no value plus a short flag `-1` that took the next argument as its own value, so
  // `--maxItems -1 schema.json` read stdin instead of the file and `-i schema.json --maxItems -1`
  // silently kept the tuple union. A negative number after a long flag is that flag's value.
  cliTest(
    'file in (-i), bounded array without --maxItems, pipe out',
    'node dist/src/cli.js -i ./test/resources/BoundedArray.json',
    ({stdout}) => expect(stdout).toContain('tags?: [string, string] | [string, string, string];'),
  )
  for (const flag of ['--maxItems=-1', '--maxItems -1']) {
    cliTest(
      `file in (-i), --maxItems -1 ignores maxItems (${flag}), pipe out`,
      `node dist/src/cli.js -i ./test/resources/BoundedArray.json ${flag}`,
      ({stdout}) => expect(stdout).toContain('tags?: [string, string, ...string[]];'),
    )
  }
  cliTest(
    'file in, --maxItems -1 before the input path does not swallow it, pipe out',
    'node dist/src/cli.js --maxItems -1 ./test/resources/BoundedArray.json',
    ({stdout}) => expect(stdout).toContain('tags?: [string, string, ...string[]];'),
  )
  cliErrorTest(
    '--maxItems without a number is an error, not a silent limit of 1',
    'node dist/src/cli.js -i ./test/resources/BoundedArray.json --maxItems',
    'Expected options.maxItems to be a number >= -1, but was given true',
  )

  // https://github.com/bcherny/json-schema-to-typescript/issues/131
  cliTest(
    'readOnly annotations are ignored by default',
    'node dist/src/cli.js -i ./test/resources/ReadOnly.json',
    ({stdout}) => expect(stdout).not.toContain('readonly'),
  )
  cliTest(
    '--readonlyKeyword',
    'node dist/src/cli.js -i ./test/resources/ReadOnly.json --readonlyKeyword',
    ({stdout}) => {
      expect(stdout).toContain('readonly id?: string;')
      expect(stdout).toContain('readonly tags?: readonly string[];')
      expect(stdout).not.toContain('readonly name')
    },
  )
  // https://github.com/bcherny/json-schema-to-typescript/issues/627
  cliTest('--readonly', 'node dist/src/cli.js -i ./test/resources/ReadOnly.json --readonly', ({stdout}) => {
    expect(stdout).toContain('readonly id?: string;')
    expect(stdout).toContain('readonly tags?: readonly string[];')
    expect(stdout).toContain('readonly name?: string;')
  })

  cliTest(
    'file in (-i), Prettier config, pipe out',
    'node dist/src/cli.js -i ./test/resources/prettier/Enum.json',
    ({stdout}) => {
      expect(stdout).toContain('    fstype?: "ext3" | "ext4" | "btrfs"')
      expect(stdout).not.toContain(';')
    },
  )

  cliTest(
    'file in (-i), style flags override Prettier config, pipe out',
    'node dist/src/cli.js -i ./test/resources/prettier/Enum.json --style.singleQuote --style.semi',
    ({stdout}) => expect(stdout).toContain("    fstype?: 'ext3' | 'ext4' | 'btrfs';"),
  )

  cliTest(
    'file in (-i), output Prettier config takes precedence',
    'node dist/src/cli.js -i ./test/resources/prettier/Enum.json -o ./test/resources/prettier-output/Enum.d.ts',
    () => {
      const path = './test/resources/prettier-output/Enum.d.ts'
      expect(readFileSync(path, 'utf-8')).toContain("  fstype?: 'ext3' | 'ext4' | 'btrfs';")
      unlinkSync(path)
    },
  )

  cliTest(
    'file in (-i), Prettier overrides for the generated .d.ts apply, *.json ones and `parser` do not, pipe out',
    'node dist/src/cli.js -i ./test/resources/prettier-overrides/Enum.json',
    ({stdout}) => expect(stdout).toContain("  fstype?: 'ext3' | 'ext4' | 'btrfs'\n"),
  )

  for (const flag of ['--no-bannerComment', '--bannerComment=']) {
    cliTest(`${flag} leaves out the banner`, `node dist/src/cli.js -i ./test/resources/Enum.json ${flag}`, ({stdout}) =>
      expect(stdout).toStartWith('export interface Enum {'),
    )
  }

  // @see https://github.com/bcherny/json-schema-to-typescript/issues/255
  cliTest(
    '--bannerComment reads a file',
    'node dist/src/cli.js -i ./test/resources/Enum.json --bannerComment ./test/resources/BannerComment/banner.txt',
    ({stdout}) => {
      expect(stdout).toStartWith('// Project Foo. Do not edit this file: it is generated.')
      expect(stdout).toContain('// And a second line, so the shell way (`--bannerComment "$(cat banner.txt)"`) hurts.')
      expect(stdout).toContain('export interface Enum {')
    },
  )

  cliTest(
    '--bannerComment reads a file by its absolute path',
    `node dist/src/cli.js -i ./test/resources/Enum.json --bannerComment ${quote}${resolve('test/resources/BannerComment/banner.txt')}${quote}`,
    ({stdout}) => expect(stdout).toStartWith('// Project Foo. Do not edit this file: it is generated.'),
  )

  cliTest(
    '--bannerComment that names no file stays the banner itself',
    'node dist/src/cli.js -i ./test/resources/Enum.json --bannerComment "// not a file" ',
    ({stdout}) => expect(stdout).toStartWith('// not a file'),
  )

  cliErrorTest(
    '--bannerComment with the path of a file that is not there is an error',
    'node dist/src/cli.js -i ./test/resources/Enum.json --bannerComment ./test/resources/BannerComment/baner.txt',
    'There is no file "./test/resources/BannerComment/baner.txt" to read the --bannerComment from.',
  )

  cliTest(
    '--bannerComment of a directory stays the banner itself',
    'node dist/src/cli.js -i ./test/resources/Enum.json --bannerComment ./test/resources/Imports/memo',
    ({stdout}) => expect(stdout).toStartWith('./test/resources/Imports/memo'),
  )

  // The config is read by the Prettier that is installed where the output goes or the command runs, if any
  for (const [installed, line] of [
    ['nowhere', '  fstype?: "ext3" | "ext4" | "btrfs";\n'],
    ['next to the output', "\tfstype?: 'ext3' | 'ext4' | 'btrfs';\n"],
    ['in the working directory', "\tfstype?: 'ext3' | 'ext4' | 'btrfs';\n"],
  ] as const) {
    test(`Prettier config, with Prettier installed ${installed}`, () => {
      const project = mkdtempSync(join(tmpdir(), 'json2ts-'))
      try {
        writeFileSync(join(project, '.prettierrc'), '{"semi": false}')
        mkdirSync(join(project, 'cwd'))
        if (installed !== 'nowhere') {
          const folder = installed === 'in the working directory' ? 'cwd' : '.'
          const prettier = join(project, folder, 'node_modules/prettier')
          mkdirSync(prettier, {recursive: true})
          writeFileSync(
            join(prettier, 'index.js'),
            'exports.resolveConfig = async path => path.endsWith(".d.ts") && {singleQuote: true, useTabs: true}',
          )
        }
        const output = join(project, 'Enum.d.ts')
        execFileSync('node', [CLI, '-i', resolve('test/resources/Enum.json'), '-o', output], {
          env: {...process.env, NODE_PATH: ''}, // (where a global Prettier can be)
          cwd: installed === 'in the working directory' ? join(project, 'cwd') : project,
        })
        expect(readFileSync(output, 'utf-8')).toContain(line)
      } finally {
        rmSync(project, {recursive: true})
      }
    })
  }

  cliTest(
    'pipe in, Prettier config from the working directory, pipe out',
    `node ${CLI}`,
    ({stdout}) => {
      expect(stdout).toContain('    fstype?: "ext3" | "ext4" | "btrfs"')
      expect(stdout).not.toContain(';')
    },
    readFileSync('./test/resources/prettier/Enum.json', 'utf-8'),
    resolve('test/resources/prettier'),
  )

  cliTest(
    'file in (-i), pipe out (absolute path)',
    `node dist/src/cli.js -i ${__dirname}/resources/ReferencedType.json`,
    ({stdout}) => expect(stdout).toMatchSnapshot(),
  )

  cliTest('file in (yaml), pipe out', 'node dist/src/cli.js ./test/resources/Schema.yaml', ({stdout}) =>
    expect(stdout).toMatchSnapshot(),
  )

  cliTest(
    'pipe in, file out (--output)',
    `node ${CLI} --output ${resolve('test/resources/ReferencedType.1.d.ts')}`,
    expectFile('./test/resources/ReferencedType.1.d.ts'),
    readFileSync('./test/resources/ReferencedType.json', 'utf-8'),
    STDIN_CWD,
  )

  cliTest(
    'pipe in, file out (-o)',
    `node ${CLI} -o ${resolve('test/resources/ReferencedType.2.d.ts')}`,
    expectFile('./test/resources/ReferencedType.2.d.ts'),
    readFileSync('./test/resources/ReferencedType.json', 'utf-8'),
    STDIN_CWD,
  )

  cliTest(
    'file in (no flags), file out (no flags)',
    'node dist/src/cli.js ./test/resources/ReferencedType.json ./test/resources/ReferencedType.3.d.ts',
    expectFile('./test/resources/ReferencedType.3.d.ts'),
  )

  cliTest(
    'file in (-i), file out (-o)',
    'node dist/src/cli.js -i ./test/resources/ReferencedType.json -o ./test/resources/ReferencedType.4.d.ts',
    expectFile('./test/resources/ReferencedType.4.d.ts'),
  )

  cliTest(
    'file in (--input), file out (--output)',
    'node dist/src/cli.js --input ./test/resources/ReferencedType.json --output ./test/resources/ReferencedType.5.d.ts',
    expectFile('./test/resources/ReferencedType.5.d.ts'),
  )

  cliTest(
    'file in, file out (-o)',
    'node dist/src/cli.js ./test/resources/ReferencedType.json -o ./test/resources/ReferencedType.6.d.ts',
    expectFile('./test/resources/ReferencedType.6.d.ts'),
  )

  cliTest(
    '--unknownAny',
    'node dist/src/cli.js --unknownAny=false --input ./test/resources/ReferencedType.json',
    ({stdout}) => expect(stdout).toMatchSnapshot(),
  )

  cliTest(
    '--declarationStyle',
    'node dist/src/cli.js --declarationStyle type --input ./test/resources/ReferencedType.json',
    ({stdout}) => expect(stdout).toMatchSnapshot(),
  )

  cliTest(
    '--additionalProperties',
    'node dist/src/cli.js --additionalProperties=false --input ./test/resources/ReferencedType.json',
    ({stdout}) => expect(stdout).toMatchSnapshot(),
  )

  cliTest(
    'files in (-i), files out (-o)',
    `node dist/src/cli.js -i "./test/resources/MultiSchema/**/*.{json,yaml,yml}" -o ./test/resources/MultiSchema/out`,
    () => {
      // sort to ensure a stable order across environments
      readdirSync('./test/resources/MultiSchema/out')
        .sort()
        .forEach(f => {
          const path = `./test/resources/MultiSchema/out/${f}`
          expect(path).toMatchSnapshot()
          expect(readFileSync(path, 'utf-8')).toMatchSnapshot()
          unlinkSync(path)
        })
      rimraf.sync('./test/resources/MultiSchema/out')
    },
  )

  cliTest(
    'files in (-i), pipe out',
    `node dist/src/cli.js -i "./test/resources/MultiSchema/**/*.{json,yaml,yml}"`,
    ({stdout}) => expect(stdout).toMatchSnapshot(),
  )

  cliTest(
    'files in (-i), files out (-o) nested dir does not exist',
    `node dist/src/cli.js -i "./test/resources/MultiSchema/**/*.{json,yaml,yml}" -o ./test/resources/MultiSchema/foo/bar/out`,
    () => {
      // sort to ensure a stable order across environments
      readdirSync('./test/resources/MultiSchema/foo/bar/out')
        .sort()
        .forEach(f => {
          const path = `./test/resources/MultiSchema/foo/bar/out/${f}`
          expect(path).toMatchSnapshot()
          expect(readFileSync(path, 'utf-8')).toMatchSnapshot()
          unlinkSync(path)
        })
      rimraf.sync('./test/resources/MultiSchema/foo')
    },
  )

  cliTest(
    'files in (-i), $ref resolves relative to referring file, not process.cwd() (#324)',
    `node dist/src/cli.js -i "./test/resources/MultiSchemaRefs/response/**/*.json" -o ./test/resources/MultiSchemaRefs/response/out`,
    () => {
      const path = './test/resources/MultiSchemaRefs/response/out/Referencing.d.ts'
      expect(readFileSync(path, 'utf-8')).toMatchSnapshot()
      rimraf.sync('./test/resources/MultiSchemaRefs/response/out')
    },
  )

  // https://github.com/bcherny/json-schema-to-typescript/issues/365: an unquoted glob the
  // shell expands (`-i *.json`) arrives as `-i a.json b.json c.json`; the CLI used to take
  // b.json as the input and c.json as the *output*, overwriting a schema. Extra positional
  // arguments next to -i/-o are now a usage error and nothing is written.
  cliFailTest(
    'extra positional arguments (e.g. from an unquoted glob) are an error, not an output path',
    'node dist/src/cli.js -i ./test/resources/MultiSchema/a.json ./test/resources/MultiSchema/b.yaml -o ./test/resources/MultiSchema/extraArgs.d.ts',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toContain('Unexpected extra argument(s): ./test/resources/MultiSchema/b.yaml')
      expect(existsSync('./test/resources/MultiSchema/extraArgs.d.ts')).toBe(false)
    },
  )

  // An unknown flag used to be ignored without a word, so a misspelt one looked like it had worked
  cliFailTest(
    'unknown flags are a one-line usage error naming each as it was typed, without its value',
    'node dist/src/cli.js ./test/resources/ReferencedType.json --unknown-any=false --no-formt --no-format --unknownAny.x=1 -x --token secret',
    ({code, stdout, stderr}) => {
      expect(code).toBe(1)
      expect(stdout).toBe('')
      expect(stderr).toBe(
        'error: Unknown option: --unknown-any, --no-formt, --no-format, --unknownAny.x, -x, --token. Run json2ts --help for the list of options.\n',
      )
    },
  )

  cliFailTest(
    'the format flag, which version 18 removed, gets an error that says so',
    'node dist/src/cli.js ./test/resources/ReferencedType.json --no-format',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toBe(
        'error: Unknown option: --no-format. Version 18 removed it, because the output is always laid out. Run json2ts --help for the list of options.\n',
      )
    },
  )

  // Every option in --help, in each spelling that the CLI takes
  cliTest(
    'no known flag is taken for an unknown one',
    `node ${CLI} -i ReferencedType.json --no-additionalProperties --bannerComment "// hi" --cwd=. --declarationStyle type --declareExternallyReferenced --no-enableConstEnums --inferStringEnumKeysFromValues=false --ignoreMinAndMaxItems --formatTypes.date-time=Date --no-imports --maxItems -1 --readonly --readonlyKeyword --removeOptionalIfDefaultExists --strictIndexSignatures --style.singleQuote --no-style.semi ${quote}--$refOptions.dereference.externalReferenceResolution=root${quote} --undefinedOptionalProperties --unknownAny --unreachableDefinitions`,
    ({stderr}) => expect(stderr).toBe(''),
    undefined,
    STDIN_CWD,
  )

  // A usage error is one `error: ...` line on stderr: the message, no stack trace around it
  cliFailTest(
    'a glob that matches no file is a one-line usage error',
    'node dist/src/cli.js -i "./test/resources/NoSuchDir/*.json"',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith('error: You passed a glob pattern "./test/resources/NoSuchDir/*.json", but')
      expect(stderr.trimEnd().split('\n')).toHaveLength(1)
      expect(stderr).not.toMatch(/^\s+at /m)
    },
  )

  // A flag that should carry a path but has nothing after it (`-o` at the end of the line)
  // used to reach path.resolve() as `true` and die with a TypeError and a stack trace
  cliFailTest(
    '-o with no path after it is a one-line usage error naming the flag',
    'node dist/src/cli.js ./test/resources/ReferencedType.json -o',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith('error: --output (-o) needs a path after it')
      expect(stderr.trimEnd().split('\n')).toHaveLength(1)
    },
  )

  cliFailTest(
    '--output= with an empty path is the same usage error',
    'node dist/src/cli.js ./test/resources/ReferencedType.json --output=',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith('error: --output (-o) needs a path after it')
    },
  )

  cliFailTest(
    '-i with no path after it is a one-line usage error naming the flag',
    'node dist/src/cli.js -i',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith('error: --input (-i) needs a path after it')
      expect(stderr.trimEnd().split('\n')).toHaveLength(1)
    },
  )

  // compile() prints one line per rule an invalid schema breaks; the CLI must not add a
  // stack trace for the ValidationError it then throws (the lines say all there is to say)
  cliFailTest(
    'an invalid schema prints the rule it breaks and no stack trace',
    'node dist/src/cli.js',
    ({code, stdout, stderr}) => {
      expect(code).toBe(1)
      expect(stdout).toBe('')
      expect(stderr).toStartWith('error: ')
      expect(stderr).toContain('minItems must not be negative')
      expect(stderr.match(/^error: /gm)).toHaveLength(1)
      expect(stderr).not.toMatch(/^\s+at /m)
    },
    '{"type": "array", "minItems": -1}',
  )

  for (const width of [20, 120]) {
    cliTest(
      `sample data in place of a schema gets a warning, in lines of ${width} characters too`,
      `node ${CLI} --style.printWidth ${width}`,
      ({stdout, stderr}) => {
        expect(stdout).toContain(width === 20 ? 'NoName =\n  unknown;' : 'NoName = unknown;')
        expect(stderr).toContain("has none of JSON Schema's keywords")
      },
      '{"foo": 1}',
      STDIN_CWD,
    )
  }

  cliTest(
    'sample data in place of a schema gets a warning with --exportSchema too',
    `node ${CLI} --exportSchema`,
    ({stdout, stderr}) => {
      expect(stdout).toContain('NoNameSchema')
      expect(stderr).toContain("has none of JSON Schema's keywords")
    },
    '{"foo": 1}',
    STDIN_CWD,
  )

  cliFailTest(
    'invalid JSON on stdin names standard input, not a file called "null"',
    'node dist/src/cli.js',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toContain('Error parsing JSON from standard input')
      expect(stderr).not.toContain('"null"')
    },
    '{"type": nope',
  )

  cliTest(
    'YAML on stdin',
    `node ${CLI}`,
    ({stdout}) => expect(stdout).toContain('a?: string;'),
    '# A schema\ntitle: A\nproperties:\n  a: {type: string}',
    STDIN_CWD,
  )
  cliTest(
    'YAML on stdin that is indented and quoted',
    `node ${CLI}`,
    ({stdout}) => expect(stdout).toContain('a?: string;'),
    '  "title" : A\n  properties: {a: {type: string}}',
    STDIN_CWD,
  )
  cliTest(
    'YAML on stdin that is only a reference',
    `node ${CLI}`,
    ({stdout}) => expect(stdout).toContain('export type'),
    "$ref: '#/$defs/a'\n$defs: {a: {type: string}}",
    STDIN_CWD,
  )
  cliFailTest(
    'a message on stdin is no YAML',
    'node dist/src/cli.js',
    ({stderr}) => expect(stderr).toContain('Error parsing JSON from standard input'),
    'Error: not found',
  )

  // A $ref to a file that does not exist: the resolver's message names the file, which is
  // all the user needs; the error's stack and fields (code, source, toJSON…) are noise
  cliFailTest(
    'a $ref to a missing file is one error line naming the file',
    'node dist/src/cli.js',
    ({code, stdout, stderr}) => {
      expect(code).toBe(1)
      expect(stdout).toBe('')
      expect(stderr).toStartWith('error: ')
      expect(stderr).toContain('NoSuchRefTarget.json')
      expect(stderr).not.toMatch(/^\s+at /m)
      expect(stderr).not.toContain('ERESOLVER')
    },
    '{"properties": {"x": {"$ref": "./test/resources/NoSuchRefTarget.json"}}}',
  )

  // ...but a pointer into the schema itself is not suffixed with its directory
  cliFailTest(
    'a $ref to a missing pointer in the schema itself says where the $ref is',
    'node dist/src/cli.js',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toBe(
        [
          'error: $ref "#/definitions/nope" leads nowhere: there is no "definitions" in the schema.',
          '',
          '  <stdin>:1:31',
          '  1 | {"properties": {"x": {"$ref": "#/definitions/nope"}}}',
          '    |                               ^^^^^^^^^^^^^^^^^^^^',
          '',
        ].join('\n'),
      )
    },
    '{"properties": {"x": {"$ref": "#/definitions/nope"}}}',
  )

  // ...and when the resolver's message does not name the file (a pointer into another
  // file that does not exist there), the line says which file it is in
  cliFailTest(
    'a $ref to a missing pointer in another file names that file',
    'node dist/src/cli.js',
    ({code, stderr}) => {
      expect(code).toBe(1)
      const file = './test/resources/ReferencedType.json'
      expect(stderr).toStartWith(
        `error: $ref "${file}#/definitions/nope" leads nowhere: there is no "definitions" in "${file}".\n`,
      )
      expect(stderr.match(/^error: /gm)).toHaveLength(1)
    },
    '{"properties": {"x": {"$ref": "./test/resources/ReferencedType.json#/definitions/nope"}}}',
  )

  // ...as it is when it is one schema of several, which is then not known otherwise
  cliFailTest(
    'a $ref to a missing pointer in one schema of a directory names the schema',
    'node dist/src/cli.js -i ./test/resources/BrokenRefs',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith('error: $ref "#/definitions/nope" leads nowhere')
      expect(stderr.replace(/\\/g, '/')).toContain('\n  test/resources/BrokenRefs/Broken.json:1:50\n')
    },
  )

  // A list for the schemas of a directory to refer to is not one of them, and no reason to give up on them
  cliTest(
    'a list among the schemas of a directory is skipped, and said to be',
    'node dist/src/cli.js -i ./test/resources/MixedDirectory',
    ({stdout, stderr}) => {
      expect(stdout).toContain('color?: "red" | "blue";')
      expect(stderr.replace(/\\/g, '/')).toBe(
        'warning: skipped "test/resources/MixedDirectory/colors.json", which is a list and not a JSON Schema\n',
      )
    },
  )

  test('a directory can be its own output, more than once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
    try {
      mkdirSync(join(dir, 'schemas/v2'), {recursive: true})
      const write = (type: string) => writeFileSync(join(dir, 'schemas/v2/a.json'), JSON.stringify({title: 'A', type}))
      const compile = () => run(`node "${CLI}" -i schemas -o schemas`, undefined, dir)
      write('string')
      expect(await compile()).toEqual({error: null, stdout: '', stderr: ''})
      write('number')
      expect(await compile()).toEqual({error: null, stdout: '', stderr: ''})
      expect(readFileSync(join(dir, 'schemas/v2/a.d.ts'), 'utf-8')).toContain('export type A = number')

      // One that no schema leads to is skipped too, but not in silence. And a schema is a schema, whatever its name
      writeFileSync(join(dir, 'schemas/old.d.ts'), 'export type Old = string')
      writeFileSync(join(dir, 'schemas/odd.d.ts'), '{"title": "Odd", "type": "string"}')
      const {error, stderr} = await compile()
      expect(error).toBeNull()
      expect(stderr.replace(/\\/g, '/')).toBe(
        'warning: skipped "schemas/old.d.ts", which is a TypeScript file and not a JSON Schema\n',
      )
      expect(readdirSync(join(dir, 'schemas')).sort()).toEqual(['odd.d.d.ts', 'odd.d.ts', 'old.d.ts', 'v2'])

      // Nor does it replace one that somebody wrote, also not through a link
      writeFileSync(join(dir, 'schemas/v2/a.d.ts'), 'export type Mine = string')
      symlinkSync(join(dir, 'schemas/v2'), join(dir, 'link'), 'junction')
      const linked = await run(`node "${CLI}" -i schemas/v2 -o link`, undefined, dir)
      expect(linked.error?.code).toBe(1)
      expect(linked.stderr).toContain('a.d.ts" would be replaced')
      expect(readFileSync(join(dir, 'schemas/v2/a.d.ts'), 'utf-8')).toBe('export type Mine = string')

      const swapped = await run(`node "${CLI}" -i "schemas/v2/*.ts" -o types`, undefined, dir)
      expect(swapped.error?.code).toBe(1)
      expect(swapped.stderr).toContain('The input has no schemas')

      writeFileSync(join(dir, 'schemas/v2/a.d.ts'), '{"type": "string",}')
      expect((await run(`node "${CLI}" -i schemas/v2 -o types`, undefined, dir)).stderr).toContain('Error parsing JSON')
    } finally {
      rmSync(dir, {recursive: true})
    }
  })

  cliFailTest(
    'an unreadable input file is one error line with the path it could not open',
    'node dist/src/cli.js -i ./test/resources/NoSuchFile.json',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith('error: ')
      expect(stderr).toContain('ENOENT')
      expect(stderr).toContain('NoSuchFile.json')
      expect(stderr.trimEnd().split('\n')).toHaveLength(1)
    },
  )

  // What test/fuzz/cli.js found, each in a folder of its own. Files are given by their text
  const S = '{"title": "Foo", "type": "string"}'
  const TYPES = 'export type Foo = string;'
  const ENUM = '{"title": "Level", "enum": [1, 2], "tsEnumNames": ["Low", "High"]}'
  const isWindows = process.platform === 'win32'
  const CLIQUE = ['1', '2', '3', '4', '5', '6', '7', '8']
  type Found = {
    name: string
    files: Record<string, string>
    /** From where to where */
    links?: Record<string, string>
    args: string
    input?: string
    /** What stderr holds. (With forward slashes) */
    error?: string
    warning?: string
    /** What stdout or, by path, files hold */
    stdout?: string
    outputs?: Record<string, string>
  }
  const found: Found[] = [
    {name: 'an output that is the input', files: {'a.json': S}, args: 'a.json a.json', error: '"a.json" is a schema'},
    {
      name: 'an output that is another schema, as of an unquoted glob',
      files: {'a.json': S, 'b.json': S},
      args: 'a.json b.json',
      error: '"b.json" is a schema',
    },
    {
      name: 'an output that is a schema with a mistake in it',
      files: {'a.json': S, 'b.json': '{"type": }'},
      args: 'a.json b.json',
      error: '"b.json" is a schema',
    },
    {
      name: 'an output that is a schema that allows everything',
      files: {'a.json': S, 'b.json': 'true'},
      args: 'a.json b.json',
      error: '"b.json" is a schema',
    },
    {
      name: 'an output that is JSON with comments',
      files: {'a.json': S, 'b.jsonc': '{} // b'},
      args: 'a.json b.jsonc',
      error: '"b.jsonc" is a schema',
    },
    {
      name: 'an output that is a JSON file with a text',
      files: {'a.json': S, 'b.json': '"text"'},
      args: 'a.json b.json',
      error: '"b.json" is a schema',
    },
    {
      name: 'an output that is a JSON file with the banner in it',
      files: {
        'a.json': S,
        'b.json': '{"bannerComment": " * This file was automatically generated by json-schema-to-typescript."}',
      },
      args: 'a.json b.json',
      error: '"b.json" is a schema',
    },
    {
      name: 'an output that is a directory',
      files: {'a.json': S, 'out/b.txt': ''},
      args: 'a.json out',
      error: 'Unable to write "out", which is a directory',
    },
    {
      name: 'an output below a file, and nothing is written for the others',
      files: {'in/a.json': S, 'in/b/c.json': S, 'out/b': ''},
      args: 'in out',
      error: 'Unable to write "out/b/c.d.ts": "out/b" is a file',
    },
    {
      name: 'an output that is a directory for another one',
      files: {'in/a.json': S, 'in/a.d.ts/b.json': S},
      args: 'in out',
      error: '"out/a.d.ts" would be both',
    },
    {name: 'a path that is empty', files: {}, args: '""', input: S, error: 'A path is empty'},
    {
      name: 'a flag that took the path as its value',
      files: {'a.json': S},
      args: '--style.semi a.json',
      input: S,
      error: 'Expected options.style.semi to be a boolean, but was given "a.json"',
    },
    {
      name: '--style on its own',
      files: {'a.json': S},
      args: '--style a.json',
      input: S,
      error: 'Expected options.style',
    },
    {
      name: 'a schema that is nested too deeply',
      files: {'a.json': '{"items":'.repeat(20_000) + '{}' + '}'.repeat(20_000)},
      args: 'a.json',
      error: 'nested too deeply: Maximum call stack size exceeded (in a.json)',
    },
    {
      name: '--imports: a $ref that leads nowhere is said to be in its file',
      files: {'in/a.json': '{"$ref": "#/nope"}'},
      args: 'in out --imports',
      error: 'in/a.json)',
    },
    {
      name: 'a directory without schemas',
      files: {'other/a.json': S},
      links: {'in/up': 'in'},
      args: 'in out',
      error: 'There are no schemas in "in"',
    },
    {name: 'a file with a byte order mark', files: {'a.json': `\uFEFF${S}`}, args: 'a.json', stdout: TYPES},
    {
      name: 'a directory whose name looks like a glob',
      files: {'(in) [x]/a.json': S},
      args: '"(in) [x]" out',
      outputs: {'out/a.d.ts': TYPES},
    },
    {
      name: 'an output directory below one that is called .d.ts',
      files: {'in/a.json': S},
      args: 'in x.d.ts/out',
      outputs: {'x.d.ts/out/a.d.ts': TYPES},
    },
    {
      name: 'a glob below a directory that starts with !',
      files: {'in/!x/a.json': S},
      args: '"in/!x/*.json" out',
      outputs: {'out/a.d.ts': TYPES},
    },
    {
      name: 'a linked directory that leads the types out of the output directory',
      files: {'in/a.json': S, 'other/b.json': S},
      links: {'in/linked': 'other'},
      args: 'in in',
      error: '"in/linked/b.d.ts" is outside "in"',
    },
    {
      name: 'a linked directory without schemas, next to which nothing is written',
      files: {
        'in/a.json': S,
        'other/x.d.ts': `/*\n * This file was automatically generated by json-schema-to-typescript.\n */`,
      },
      links: {'in/linked': 'other'},
      args: 'in in',
      outputs: {'in/a.d.ts': TYPES},
    },
    {
      name: 'enums in .d.ts files, with one warning for all',
      files: {'in/a.json': ENUM, 'in/b.json': ENUM},
      args: 'in out',
      warning: '"out/a.d.ts" has an enum, Level.',
      outputs: {'out/a.d.ts': 'enum Level', 'out/b.d.ts': 'enum Level'},
    },
    {
      name: 'an enum in a .ts file',
      files: {'a.json': ENUM},
      args: 'a.json a.ts',
      outputs: {'a.ts': 'enum Level'},
    },
    {
      name: 'a schema that a link leads to as well has the types of its own path',
      files: {'in/deep/sub/b.json': '{"$ref": "../x.json"}', 'in/deep/x.json': S, 'in/x.json': '{"type": "number"}'},
      links: {'in/a': 'in/deep/sub', 'in/z': 'in/deep/sub'},
      args: 'in in',
      outputs: {'in/deep/sub/b.d.ts': TYPES},
    },
    {
      name: 'directories that all link to each other',
      files: Object.fromEntries(CLIQUE.map(_ => [`in/${_}/a.json`, S])),
      links: Object.fromEntries(CLIQUE.flatMap(a => CLIQUE.filter(b => b !== a).map(b => [`in/${a}/${b}`, `in/${b}`]))),
      args: 'in out',
      warning: 'more: links in a linked directory',
      outputs: {'out/1/a.d.ts': TYPES, 'out/1/2/a.d.ts': TYPES, 'out/8/a.d.ts': TYPES},
    },
    {
      name: 'two links in a linked directory to one more, which is read once',
      files: {'in/a.json': S, 'other/b.json': S, 'common/c.json': S},
      links: {'in/linked': 'other', 'other/x': 'common', 'other/y': 'common'},
      args: 'in out',
      warning: 'skipped "in/linked/y": links',
      outputs: {'out/linked/b.d.ts': TYPES, 'out/linked/x/c.d.ts': TYPES},
    },
    {
      name: 'a linked directory, and links in it: one to a directory, and one that leads back up',
      files: {'in/a.json': S, 'other/b.json': S},
      links: {link: 'in', 'in/linked': 'other', 'in/loop': 'in'},
      args: 'link out',
      outputs: {'out/a.d.ts': TYPES, 'out/linked/b.d.ts': TYPES},
    },
    ...(isWindows
      ? []
      : [
          {
            name: 'a $ref that ends like the path of its file is said to be in its file',
            files: {'a.json': '{"$ref": "data.json"}', 'data.json': S},
            args: ". out '--$refOptions.resolve.external=false'",
            error: '  a.json:1:10',
          },
          {
            name: 'an escaped glob below a directory with braces',
            files: {'{a,b}/a.json': S},
            args: "'\\{a,b\\}/*' out",
            outputs: {'out/a.d.ts': TYPES},
          },
        ]),
  ]
  for (const {name, files, links = {}, args, input, error, warning, stdout, outputs = {}} of found) {
    test(`${error === undefined ? 'works' : 'is one error line, and changes nothing'}: ${name}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
      try {
        for (const path in files) {
          mkdirSync(dirname(join(dir, path)), {recursive: true})
          writeFileSync(join(dir, path), files[path])
        }
        for (const path in links) {
          mkdirSync(dirname(join(dir, path)), {recursive: true})
          symlinkSync(join(dir, links[path]), join(dir, path), 'junction')
        }
        const before = readdirSync(dir)
        const result = await run(`node "${CLI}" ${args}`, input ?? '', dir)
        const stderr = result.stderr.replace(/\\+/g, '/')
        if (error === undefined) {
          expect(result.error).toBeNull()
          if (warning === undefined) {
            expect(stderr).toBe('')
          } else {
            expect(stderr).toStartWith('warning: ')
            expect(stderr).toContain(warning)
            expect(stderr.trimEnd().split('\n')).toHaveLength(1)
          }
          expect(result.stdout).toContain(stdout ?? '')
          for (const path in outputs) {
            expect(readFileSync(join(dir, path), 'utf-8')).toContain(outputs[path])
          }
        } else {
          expect(result.error?.code).toBe(1)
          expect(stderr).toContain(error)
          expect(stderr.match(/^error: /gm)).toHaveLength(1)
          expect(readdirSync(dir)).toEqual(before)
          for (const path in files) {
            expect(readFileSync(join(dir, path), 'utf-8')).toBe(files[path])
          }
        }
      } finally {
        rmSync(dir, {recursive: true})
      }
    })
  }

  if (!isWindows && process.getuid?.() !== 0) {
    test('writes nothing if one of the outputs is read-only', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
      try {
        mkdirSync(join(dir, 'in'))
        mkdirSync(join(dir, 'out'))
        writeFileSync(join(dir, 'in/a.json'), S)
        writeFileSync(join(dir, 'in/b.json'), S)
        writeFileSync(join(dir, 'out/b.d.ts'), '', {mode: 0o444})
        const {error, stderr} = await run(`node "${CLI}" in out`, '', dir)
        expect(error?.code).toBe(1)
        expect(stderr).toContain('out/b.d.ts')
        expect(readdirSync(join(dir, 'out'))).toEqual(['b.d.ts'])
      } finally {
        rmSync(dir, {recursive: true})
      }
    })
  }

  // They aren't files, and following them can lead nowhere
  if (process.platform === 'linux') {
    test('writes nothing if one of the outputs is a link that leads nowhere', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
      try {
        for (const path of ['in', 'out']) {
          mkdirSync(join(dir, path))
        }
        writeFileSync(join(dir, 'in/a.json'), S)
        writeFileSync(join(dir, 'in/b.json'), S)
        symlinkSync('nowhere/b.d.ts', join(dir, 'out/b.d.ts'))
        const {error, stderr} = await run(`node "${CLI}" in out`, '', dir)
        expect(error?.code).toBe(1)
        expect(stderr).toContain('error: Unable to write "out/b.d.ts", which is a link')
        expect(readdirSync(join(dir, 'out'))).toEqual(['b.d.ts'])
      } finally {
        rmSync(dir, {recursive: true})
      }
    })

    test('an output can be a link that leads into a directory that is not there yet', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'json2ts-'))
      try {
        for (const path of ['in/sub', 'data/real', 'data/types']) {
          mkdirSync(join(dir, path), {recursive: true})
        }
        for (const path of ['in/a.json', 'in/b.json', 'in/sub/c.json']) {
          writeFileSync(join(dir, path), S)
        }
        symlinkSync('data/real', join(dir, 'out'))
        symlinkSync('sub/a.d.ts', join(dir, 'out/a.d.ts'))
        symlinkSync('../types/b.d.ts', join(dir, 'out/b.d.ts')) // (from where `out` leads)
        const {error, stderr} = await run(`node "${CLI}" in out`, '', dir)
        expect(stderr).toBe('')
        expect(error).toBeNull()
        for (const path of ['real/sub/a.d.ts', 'real/sub/c.d.ts', 'types/b.d.ts']) {
          expect(readFileSync(join(dir, 'data', path), 'utf-8')).toContain(TYPES)
        }
      } finally {
        rmSync(dir, {recursive: true})
      }
    })

    test('/dev/stdin and /dev/stdout can be files without a path', () => {
      const [input, output] = ['in', 'out'].map(name => {
        const path = join(tmpdir(), `json2ts-${process.pid}-${name}`)
        writeFileSync(path, name === 'in' ? S : '')
        const fd = openSync(path, 'r+')
        unlinkSync(path)
        return fd
      })
      try {
        const {status, stderr} = spawnSync('node', [CLI, '/dev/stdin', '/dev/stdout'], {
          stdio: [input, output, 'pipe'],
          encoding: 'utf-8',
        })
        expect(stderr).toBe('')
        expect(status).toBe(0)
      } finally {
        closeSync(input)
        closeSync(output)
      }
    })
  }
  if (!isWindows) {
    cliTest(
      '/dev/stdin and /dev/stdout are paths too',
      `cat test/resources/Enum.json | node ${CLI} /dev/stdin /dev/stdout | cat`,
      ({stdout, stderr}) => {
        expect(stderr).toBe('')
        expect(stdout).toContain('export interface')
      },
    )
  }

  // Input that does not parse is the user's mistake: one line with the parser's own reason
  // (and, where JSON.parse gives one, the position), no stack trace
  cliFailTest(
    "malformed JSON on stdin is one error line with the parser's reason",
    'node dist/src/cli.js',
    ({code, stdout, stderr}) => {
      expect(code).toBe(1)
      expect(stdout).toBe('')
      expect(stderr).toStartWith('error: Error parsing JSON from standard input: ')
      expect(stderr).toContain('is not valid JSON')
      expect(stderr).toContain('\n  <stdin>:1:10\n')
      expect(stderr).not.toMatch(/^\s+at /m)
    },
    '{"type": nope',
  )

  cliFailTest(
    'malformed JSON on stdin says where when the parser knows',
    'node dist/src/cli.js',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith('error: Error parsing JSON from standard input: ')
      expect(stderr).toContain('line 1 column 19')
      expect(stderr).toContain('\n  <stdin>:1:19\n')
    },
    '{"type": "string",}',
  )

  cliFailTest(
    "a malformed JSON file is one error line naming the file and the parser's reason",
    'node dist/src/cli.js -i ./test/resources/Malformed.json',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith('error: Error parsing JSON in file "./test/resources/Malformed.json": ')
      expect(stderr).toContain('is not valid JSON')
      expect(stderr).toContain('Malformed.json:1:')
      expect(stderr).not.toMatch(/^\s+at /m)
    },
  )

  test('errors are complete, also in a pipe that is read slowly', () => {
    const properties = Object.fromEntries(Array.from({length: 2000}, (_, i) => [`property${i}`, {type: 'wrong'}]))
    const {stdout} = spawnSync('sh', ['-c', 'node "$0" 2>&1 | (sleep 0.5; cat)', CLI], {
      encoding: 'utf-8',
      input: JSON.stringify({properties}, null, 1),
    })
    expect(stdout.length).toBeGreaterThan(100_000)
    expect(stdout).toContain('property1999')
  })

  test('--check fails if types are out of date, and writes nothing', () => {
    const directory = mkdtempSync(join(tmpdir(), 'json2ts-check-'))
    const json2ts = (...args: string[]) => {
      const {status, stdout, stderr} = spawnSync('node', [CLI, ...args], {cwd: directory, encoding: 'utf-8'})
      return {status, stdout: withoutSuccess(stdout), stderr}
    }
    const isFine = {status: 0, stdout: '', stderr: ''}
    try {
      mkdirSync(join(directory, 'schemas'))
      // (half of an emoji, which a file can't have)
      writeFileSync(join(directory, 'schemas/a.json'), '{"const": 1, "description": "\\ud83d"}')
      writeFileSync(join(directory, 'schemas/b.json'), '{"const": 2}')
      expect(json2ts('schemas', 'types', '--check').stderr).toContain(`types/b.d.ts (missing)`)
      expect(readdirSync(directory)).toEqual(['schemas'])

      expect(json2ts('schemas', 'types')).toEqual(isFine)
      expect(json2ts('schemas', 'types', '--check')).toEqual(isFine)

      // Git may have changed the line endings
      const types = readFileSync(join(directory, 'types/a.d.ts'), 'utf-8')
      writeFileSync(join(directory, 'types/a.d.ts'), types.replace(/\n/g, '\r\n'))
      expect(json2ts('schemas', 'types', '--check')).toEqual(isFine)

      writeFileSync(join(directory, 'schemas/b.json'), '{"const": 3}')
      expect(json2ts('schemas', 'types', '--check')).toEqual({
        status: 1,
        stdout: '',
        stderr: `error: These types are out of date:\n\n  types/b.d.ts\n\nTo update them, run the same without --check.\n`,
      })
      expect(readFileSync(join(directory, 'types/b.d.ts'), 'utf-8')).toContain('2')

      expect(json2ts('schemas', 'types.d.ts')).toEqual(isFine)
      expect(json2ts('schemas', 'types.d.ts', '--check')).toEqual(isFine)
      const amongSchemas = ['schemas', 'schemas/types.ts', '--bannerComment=// mine']
      expect(json2ts(...amongSchemas)).toEqual(isFine)
      expect(json2ts(...amongSchemas, '--check')).toEqual(isFine)
      expect(json2ts(...amongSchemas)).toEqual(isFine)
      writeFileSync(join(directory, 'schemas/types.ts'), '// mine')
      expect(json2ts(...amongSchemas, '--check').stderr).toContain('types.ts" would be replaced')
      expect(json2ts('schemas/a.json', '--check').stderr).toContain('--check needs an output path')
      expect(json2ts('schemas', 'types', '--check', '--watch').stderr).toContain(
        "--check can't be combined with --watch",
      )
    } finally {
      rimraf.sync(directory)
    }
  })

  test('--check fails if types are left from a schema that is gone', () => {
    const directory = mkdtempSync(join(tmpdir(), 'json2ts-left-'))
    const json2ts = (...args: string[]) => spawnSync('node', [CLI, ...args], {cwd: directory, encoding: 'utf-8'}).stderr
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(directory, path)), {recursive: true})
      writeFileSync(join(directory, path), text)
    }
    const leftOver = (...files: string[]) =>
      `error: No schema makes these files any more:\n\n${files.map(_ => `  ${_}\n`).join('')}\nDelete them. If another command makes them, have it write to a directory outside this one.\n`
    try {
      for (const path of ['a.json', 'b.json', 'v1/c.json']) {
        write(`schemas/${path}`, '{"type": "string"}')
      }
      expect(json2ts('schemas', 'types')).toBe('')
      const types = readFileSync(join(directory, 'types/a.d.ts'), 'utf-8')
      // What somebody else made, or keeps in there
      write('types/mine.d.ts', 'export type Mine = 1')
      write('types/quote.d.ts', `export const text: ${JSON.stringify(types)}`)
      write('types/api.ts', types)
      write('types/node_modules/x/index.d.ts', types)
      expect(json2ts('schemas', 'types', '--check')).toBe('')

      rmSync(join(directory, 'schemas/v1'), {recursive: true})
      rmSync(join(directory, 'schemas/b.json'))
      expect(json2ts('schemas', 'types', '--check')).toBe(leftOver('types/b.d.ts', 'types/v1/c.d.ts'))
      expect(json2ts('schemas/**/*.json', './types/', '--check')).toBe(leftOver('types/b.d.ts', 'types/v1/c.d.ts'))
      // This glob makes no folders
      expect(json2ts('schemas/*.json', './types/', '--check')).toBe(leftOver('types/b.d.ts'))
      // This one leaves out a schema that is there
      write('schemas/b.json', '{"type": "string"}')
      expect(json2ts('schemas/a*.json', 'types', '--check')).toBe('')
      rmSync(join(directory, 'schemas/b.json'))
      // Copies of types, in what a build made
      write('types/dist/b.d.ts', types)
      write('types/lib/b.d.ts', types)
      write('types/.cache/b.d.ts', types)
      expect(json2ts('schemas', 'types', '--check')).toBe(leftOver('types/b.d.ts', 'types/v1/c.d.ts'))
      expect(existsSync(join(directory, 'types/b.d.ts'))).toBe(true)
      // (only the types of one schema are asked for)
      expect(json2ts('schemas/a.json', 'types/a.d.ts', '--check')).toBe('')

      write('schemas/a.json', '{"type": "number"}')
      expect(json2ts('schemas', 'types', '--check')).toMatch(/^error: These types[^]*a\.d\.ts\n[^]*\n\nNo schema makes/)

      // Types next to their schemas, and what `tsc` made of them
      write('src/x.json', '{"type": "string"}')
      write('src/y.json', '{"type": "string"}')
      expect(json2ts('src/*.json', 'src', '--exportSchema')).toBe('')
      write('src/y.js', '')
      write('src/api/z.ts', readFileSync(join(directory, 'src/x.ts'), 'utf-8'))
      expect(json2ts('src/*.json', 'src', '--exportSchema', '--check')).toBe('')
      rmSync(join(directory, 'src/y.json'))
      expect(json2ts('src/*.json', 'src', '--exportSchema', '--check')).toBe(leftOver('src/y.ts'))

      // This glob can't have made these
      write('src/api.d.ts', types)
      write('src/w.schema.d.ts', types)
      expect(json2ts('src/*.schema.json', 'src')).toContain('there are no files that match')
      write('src/v.schema.json', '{"type": "string"}')
      expect(json2ts('src/*.schema.json', 'src')).toBe('')
      expect(json2ts('src/*.schema.json', 'src', '--check')).toBe(leftOver('src/w.schema.d.ts'))
      write('src/w.schema.css', '')
      expect(json2ts('src/*.schema.json', 'src', '--check')).toBe(leftOver('src/w.schema.d.ts'))

      // A link that leads to itself is where the schema was
      if (process.platform !== 'win32') {
        write('links/a.json', '{"type": "string"}')
        write('links/b.json', '{"type": "string"}')
        expect(json2ts('links/*.json', 'linked')).toBe('')
        rmSync(join(directory, 'links/b.json'))
        symlinkSync('b.json', join(directory, 'links/b.json'))
        expect(json2ts('links/*.json', 'linked', '--check')).toBe(leftOver('linked/b.d.ts'))
      }

      // A folder has the name of the schema that is gone
      write('split/user.json', '{"type": "string"}')
      expect(json2ts('split', 'users')).toBe('')
      rmSync(join(directory, 'split/user.json'))
      write('split/user/address.json', '{"type": "string"}')
      // And the options have changed, so its types have another extension
      expect(json2ts('split', 'users', '--exportSchema')).toBe('')
      expect(json2ts('split', 'users', '--exportSchema', '--check')).toBe(leftOver('users/user.d.ts'))

      // A schema that has moved, and types with code
      expect(json2ts('schemas', 'code', '--validators', '--bannerComment=')).toBe('')
      expect(json2ts('schemas', 'code', '--exportSchema')).toBe('')
      write('schemas/v2/a.json', '{"type": "number"}')
      rmSync(join(directory, 'schemas/a.json'))
      expect(json2ts('schemas', 'code', '--exportSchema')).toBe('')
      expect(json2ts('schemas', 'code', '--exportSchema', '--check')).toBe(leftOver('code/a.ts'))
    } finally {
      rimraf.sync(directory)
    }
  })

  // js-yaml's message carries the reason, the line and column, and a caret under the line
  cliFailTest(
    'a malformed YAML file is one error naming the file, the reason and the position',
    'node dist/src/cli.js -i ./test/resources/Malformed.yaml',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith(
        'error: Error parsing YAML in file "./test/resources/Malformed.yaml": deficient indentation (3:1)',
      )
      expect(stderr).toContain('\n 2 | type: [string\n')
      expect(stderr.match(/^error: /gm)).toHaveLength(1)
      expect(stderr).not.toMatch(/^\s+at /m)
    },
  )

  // A bad option value: the validator's message says what was expected, without a stack trace
  cliFailTest(
    '--declarationStyle with an unknown value is one error line',
    'node dist/src/cli.js --declarationStyle=foo',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toBe('error: Expected options.declarationStyle to be "interface" or "type", but was given foo.\n')
    },
    '{"type": "string"}',
  )

  cliFailTest(
    '--maxItems below -1 is one error line',
    'node dist/src/cli.js --maxItems=-5',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toBe('error: Expected options.maxItems to be a number >= -1, but was given -5.\n')
    },
    '{"type": "string"}',
  )

  // minimist turns a numeric-looking argument into a number unless told it is a string; a path
  // called 123 used to reach path.resolve() as the number 123 and die with a stack trace
  cliTest(
    'a numeric-looking output path is a path',
    `node ${CLI} ReferencedType.json -o 123`,
    () => {
      expect(readFileSync('./test/resources/123', 'utf-8')).toContain('export interface ExampleSchema')
      unlinkSync('./test/resources/123')
    },
    undefined,
    STDIN_CWD,
  )

  cliFailTest(
    'a numeric-looking input path is a path (here, one that does not exist)',
    'node dist/src/cli.js -i 123',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toContain('ENOENT')
      expect(stderr).toContain("123'")
      expect(stderr).not.toContain('Received type number')
    },
  )

  cliFailTest('a numeric-looking positional path is a path too', 'node dist/src/cli.js 123', ({code, stderr}) => {
    expect(code).toBe(1)
    expect(stderr).toContain('ENOENT')
    expect(stderr).not.toContain('Received type number')
  })

  // The same path flag twice parses as an array; it used to reach the glob matcher or
  // path.resolve() as one and die with a stack trace
  cliFailTest(
    '-i given twice is a one-line usage error naming both paths',
    'node dist/src/cli.js -i ./test/resources/ReferencedType.json -i ./test/resources/Enum.json',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith(
        'error: --input (-i) was given more than once (./test/resources/ReferencedType.json, ./test/resources/Enum.json)',
      )
      expect(stderr.trimEnd().split('\n')).toHaveLength(1)
    },
  )

  cliFailTest(
    '-o given twice is a one-line usage error and writes nothing',
    'node dist/src/cli.js ./test/resources/ReferencedType.json -o ./test/resources/dup.1.d.ts -o ./test/resources/dup.2.d.ts',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toStartWith('error: --output (-o) was given more than once (')
      expect(stderr.trimEnd().split('\n')).toHaveLength(1)
      expect(existsSync('./test/resources/dup.1.d.ts')).toBe(false)
      expect(existsSync('./test/resources/dup.2.d.ts')).toBe(false)
    },
  )

  // https://github.com/bcherny/json-schema-to-typescript/issues/360: every output used to go directly in --output
  for (const [name, glob] of [
    ['folders', 'folders/**/*.json'],
    ['folders-in-braces', 'folders/{a,nested/a}.json'],
    ['folders-escaped', 'fold\\ers/**/*.json'],
    ['folders-dotdot-late', 'extensions/*/../../folders/**/*.json'],
    ['folders-dotdot', 'extensions/../folders/**/*.json'],
  ]) {
    cliTest(
      `a glob (${name}) keeps the folders below its first wildcard`,
      `node dist/src/cli.js -i "./test/resources/SameName/${glob}" -o ./test/resources/SameName/out/${name}`,
      () => {
        const out = `./test/resources/SameName/out/${name}`
        expect(readFileSync(`${out}/a.d.ts`, 'utf-8')).toContain('type Outer = string')
        expect(readFileSync(`${out}/nested/a.d.ts`, 'utf-8')).toContain('type Inner = number')
      },
    )
  }

  cliFailTest(
    'files of a directory that differ only in extension are the same usage error',
    'node dist/src/cli.js -i ./test/resources/SameName/extensions -o ./test/resources/SameName/out/extensions',
    ({code, stderr}) => {
      expect(code).toBe(1)
      expect(stderr).toContain('would both be written to "test/resources/SameName/out/extensions/a.d.ts". Rename one')
      expect(existsSync('./test/resources/SameName/out/extensions')).toBe(false)
    },
  )

  cliTest(
    'copies of one schema that share an output path are not an error',
    'node dist/src/cli.js -i "./test/resources/SameName/copies/*" -o ./test/resources/SameName/out/copies',
    () => expect(readFileSync('./test/resources/SameName/out/copies/a.d.ts', 'utf-8')).toContain('b?: string'),
  )

  // A link to a file needs a privilege on Windows
  if (process.platform !== 'win32') {
    cliTest(
      'one schema matched twice, through a link next to it, is compiled once with --imports',
      'node dist/src/cli.js -i "./test/resources/SameName/linked/file/*" -o ./test/resources/SameName/out/linked-file --imports',
      () => {
        const out = './test/resources/SameName/out/linked-file/a.d.ts'
        expect(readFileSync(out, 'utf-8')).toContain('type Inner = number')
      },
    )
  }

  cliTest(
    'a glob follows linked folders, and keeps them',
    'node dist/src/cli.js -i "./test/resources/SameName/linked/**/*.json" -o ./test/resources/SameName/out/linked',
    () => {
      for (const folder of ['v2', 'latest']) {
        expect(readFileSync(`./test/resources/SameName/out/linked/${folder}/a.d.ts`, 'utf-8')).toContain(
          'type Inner = number',
        )
      }
    },
  )

  cliTest(
    'files of one name in different folders of a directory are each written to their own folder',
    'node dist/src/cli.js -i ./test/resources/SameName/folders -o ./test/resources/SameName/out/directory',
    () => {
      expect(readFileSync('./test/resources/SameName/out/directory/a.d.ts', 'utf-8')).toContain('type Outer = string')
      expect(readFileSync('./test/resources/SameName/out/directory/nested/a.d.ts', 'utf-8')).toContain(
        'type Inner = number',
      )
    },
  )

  cliTest(
    'files of one name can still be written to standard output together',
    'node dist/src/cli.js -i "./test/resources/SameName/folders/**/*.json"',
    ({stdout}) => {
      expect(stdout).toContain('type Outer = string')
      expect(stdout).toContain('type Inner = number')
    },
  )

  cliTest(
    'files in (-i), files out (-o) matching nested dir',
    `node dist/src/cli.js -i "./test/resources/../../test/resources/MultiSchema2/" -o ./test/resources/MultiSchema2/out`,
    () => {
      getPaths('./test/resources/MultiSchema2/out').forEach(file => {
        expect(file).toMatchSnapshot()
        expect(readFileSync(file, 'utf-8')).toMatchSnapshot()
        unlinkSync(file)
      })
      rimraf.sync('./test/resources/MultiSchema2/out')
    },
  )

  cliTest(
    'directory in, --imports: shared types are imported from the module that declares them',
    'node dist/src/cli.js -i ./test/resources/Imports/memo -o ./test/resources/Imports/out --imports --no-bannerComment',
    () => {
      getPaths('./test/resources/Imports/out').forEach(file => {
        expect(file).toMatchSnapshot()
        expect(readFileSync(file, 'utf-8')).toMatchSnapshot()
        unlinkSync(file)
      })
      rimraf.sync('./test/resources/Imports/out')
    },
  )

  cliErrorTest(
    '--imports with a single file in is an error',
    'node dist/src/cli.js -i ./test/resources/Imports/memo/a.json -o ./test/resources/Imports/out/a.d.ts --imports',
    'a single input file has no other file to import from',
  )

  cliErrorTest(
    'a $ref to a file that is not a schema names the $ref and the file instead of crashing',
    'node dist/src/cli.js -i ./test/resources/NotASchema/refersToEmptyFile.json',
    'which is not a JSON Schema: the file is empty',
  )

  cliErrorTest(
    '--imports without an output directory is an error',
    'node dist/src/cli.js -i ./test/resources/Imports/memo --imports',
    '--imports needs an output directory',
  )

  cliErrorTest(
    '--validators with a .d.ts output is an error',
    'node dist/src/cli.js ./test/resources/ReferencedType.json ./test/resources/Validators.d.ts --validators',
    `"./test/resources/Validators.d.ts" can't hold the code that validators adds, as a .d.ts file has no values. Use "./test/resources/Validators.ts" instead.`,
  )

  test('--validateFormats is up to the schema, unless it is given', async () => {
    const generate = async (schema: string, flags = '') =>
      (await run(`node ${CLI} --validators ${flags}`, schema)).stdout
    const [older, newer] = ['draft-07', 'draft/2020-12'].map(
      _ => `{"$schema": "https://json-schema.org/${_}/schema", "type": "string", "format": "date"}`,
    )
    expect(await generate(older)).toContain('isDate(')
    expect(await generate(newer)).not.toContain('isDate(')
    expect(await generate(newer, '--validateFormats')).toContain('isDate(')
    expect(await generate(older, '--no-validateFormats')).not.toContain('isDate(')
  })

  test('--validators writes .ts files to a directory, and replaces none that somebody wrote', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'validators-'))
    try {
      mkdirSync(join(directory, 'schemas'))
      writeFileSync(join(directory, 'schemas/person.json'), '{"title": "Person", "type": "object"}')
      const output = join(directory, 'out/person.ts')
      const generate = (flags = '') => run(`node ${CLI} -i schemas -o out --validators ${flags}`, '', directory)
      expect((await generate()).stderr).toBe('')
      expect(readFileSync(output, 'utf-8')).toContain('export const Person: Validator<Person> =')
      expect(readdirSync(join(directory, 'out'))).toEqual(['person.ts'])
      // (its own, also with a banner that doesn't say so)
      expect((await generate('--bannerComment "// Ours"')).stderr).toBe('')
      expect((await generate()).stderr).toBe('')
      // (nor has one with only an enum a validator to know it by)
      writeFileSync(
        join(directory, 'schemas/person.json'),
        '{"title": "Color", "enum": ["r", "g"], "tsEnumNames": ["Red", "Green"]}',
      )
      expect((await generate('--bannerComment ""')).stderr).toBe('')
      expect((await generate('--bannerComment "// Ours"')).stderr).toBe('')
      writeFileSync(join(directory, 'schemas/env.d.ts'), 'declare const a: 1')
      expect((await generate()).stderr).toMatch(/skipped "schemas[\\/]+env.d.ts"/)
      writeFileSync(join(directory, 'schemas/env.d.ts'), '{"title": "Env"}')
      writeFileSync(join(directory, 'schemas/a.d.json'), '{}')
      expect((await generate()).stderr).toBe('')
      expect(readdirSync(join(directory, 'out')).sort()).toEqual(['a.ts', 'env.ts', 'person.ts'])
      rmSync(join(directory, 'schemas/env.d.ts'))
      rmSync(join(directory, 'schemas/a.d.json'))
      writeFileSync(output, '// No validator for dates yet\n')
      expect((await generate()).stderr).toContain('would be replaced')
      writeFileSync(output, 'export class Person {}')
      expect((await generate()).stderr).toContain('would be replaced')
      expect(readFileSync(output, 'utf-8')).toBe('export class Person {}')
    } finally {
      rmSync(directory, {recursive: true})
    }
  })

  test('--validators works for a directory with one output and with --imports, also with --check', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'validators-'))
    try {
      mkdirSync(join(directory, 'schemas'))
      const write = (name: string, title: string, properties: object) =>
        writeFileSync(join(directory, `schemas/${name}.json`), JSON.stringify({title, type: 'object', properties}))
      write('person', 'Person', {home: {$ref: 'address.json'}})
      write('address', 'Address', {city: {type: 'string', minLength: 1}, owner: {$ref: 'person.json'}})
      const read = (name: string) => readFileSync(join(directory, name), 'utf-8')
      for (const flags of ['-o all.ts', '-o out --imports']) {
        const generate = (more = '') => run(`node ${CLI} -i schemas ${flags} --validators ${more}`, '', directory)
        expect((await generate('--check')).stderr).toContain('out of date')
        expect((await generate()).stderr).toBe('')
        expect((await generate('--check')).stderr).toBe('')
        expect((await generate()).stderr).toBe('')
      }
      expect(read('all.ts')).toContain('export const Person: Validator<Person> =')
      expect(read('out/person.ts')).toContain('import {Address} from "./address.ts"')
      expect(read('out/address.ts')).toContain('import {Person} from "./person.ts"')
      const program =
        "import {Person} from './out/person.ts'; console.log(Person.is({home: {city: ''}}), Person.is({}))"
      writeFileSync(join(directory, 'main.mts'), program)
      expect((await run('node --no-warnings main.mts', '', directory)).stdout).toBe('false true\n')

      write('person', 'Person', {name: {type: 'string'}})
      expect((await run(`node ${CLI} -i schemas -o out --imports --validators`, '', directory)).stderr).toBe('')
      expect(read('out/person.ts')).not.toContain('import ')
    } finally {
      rmSync(directory, {recursive: true})
    }
  })

  test('with --validators, files import .ts files only if TypeScript takes that', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'validators-'))
    const write = (name: string, text: string) => {
      mkdirSync(dirname(join(directory, name)), {recursive: true})
      writeFileSync(join(directory, name), text)
    }
    try {
      write('schemas/person.json', '{"type": "object", "properties": {"home": {"$ref": "address.json"}}}')
      write('schemas/address.json', '{"type": "object", "properties": {"city": {"type": "string"}}}')
      write('node_modules/@tsconfig/a/tsconfig.json', '{"compilerOptions": {"rewriteRelativeImportExtensions": true}}')
      write('base.json', '{"extends": "@tsconfig/a/tsconfig.json"}')
      const CASES: [string, string, string][] = [
        ['tsconfig.json', '{}', 'js'],
        ['tsconfig.json', '{"compilerOptions": {"allowImportingTsExtensions": true}}', 'ts'],
        [
          'tsconfig.json',
          '{\n// see "docs"\n"extends": ["./base", "./none.json"], /* , */ "include": ["src/**/*",],}',
          'ts',
        ],
        [
          'tsconfig.json',
          '{"extends": "./base.json", "compilerOptions": {"rewriteRelativeImportExtensions": false}}',
          'js',
        ],
        ['tsconfig.json', '{"extends": "./tsconfig.json"}', 'js'],
        ['src/tsconfig.build.json', '{}', 'js'],
      ]
      for (const [name, text, extension] of CASES) {
        write(name, text)
        await run(`node ${CLI} -i schemas -o src/out --imports --validators`, '', directory)
        expect([text, readFileSync(join(directory, 'src/out/person.ts'), 'utf-8')]).toEqual([
          text,
          expect.stringContaining(`from "./address.${extension}"`),
        ])
      }
    } finally {
      rmSync(directory, {recursive: true})
    }
  })

  cliErrorTest(
    '--imports with --cwd is an error',
    'node dist/src/cli.js -i "./test/resources/Imports/memo/*.json" -o ./test/resources/Imports/out --imports --cwd test/resources/Imports/memo',
    '--cwd cannot be combined with --imports',
  )
})

function getPaths(path: string, paths: string[] = []) {
  if (existsSync(path) && lstatSync(path).isDirectory()) {
    readdirSync(resolve(path)).forEach(item => getPaths(posix.join(posix.normalize(path), item), paths))
  } else {
    paths.push(path)
  }

  // sort paths to ensure a stable order across environments
  return paths.sort((a, b) => a.localeCompare(b))
}
