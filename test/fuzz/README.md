# Fuzz tests

Generates random but realistic schemas, compiles each one, and reports crashes, hangs and invalid TypeScript. A seed always gives the same schema, so every failure can be reproduced.

```sh
bun run build:server                                   # it runs the build in dist/
node test/fuzz/fuzz.js --seeds 300 --out findings.json # try seeds 1 to 300
node test/fuzz/fuzz.js --seed 27                       # show seed 27's schema, options and result
node test/fuzz/fuzz.js --start 27 --seeds 1            # shrink seed 27 to a minimal failing schema
```

## In CI

[CI](../../.github/workflows/ci.yml) runs `bun run fuzz:ci` on every pull request: seeds 1 to 500, in about 75 s. It fails on any finding that [known-findings.json](known-findings.json) doesn't list. The log names the seeds, and the `fuzz-report` artifact has the details.

- **To debug a failure,** run the last two commands above with its seed.
- **known-findings.json** lists bugs that master still has. Each entry names the issue or pull request that tracks it, and the exact seeds that hit it. The same error on another seed is a new bug.
- **When you fix a listed bug,** delete its entry. The run prints a note when an entry no longer applies.
- **If you change [schemaGen.js](schemaGen.js),** every seed gives a different schema. Check what master reports, and update known-findings.json.

Hangs, crashes, slow cases and out-of-memory errors only count if they happen again when the seed is rerun alone, so a busy machine doesn't fail the job.

## Findings

| status | meaning |
|---|---|
| `TIMEOUT` | took longer than `--timeout` |
| `OOM` | used more memory than `--memory` |
| `STACK_OVERFLOW` | recursed without end |
| `CRASHED` | the process died without a result |
| `THREW` | threw an error other than `ValidationError`, which is expected for a bad schema |
| `INVALID_TS` | generated code that doesn't parse as TypeScript |
| `SLOW` | finished, but took longer than `--slow` |

Findings with the same error are reported once, with a schema shrunk to the smallest one that still fails.

## Flags

| flag | default | `fuzz:ci` | meaning |
|---|---|---|---|
| `--seeds N` | 300 | 500 | how many schemas to try |
| `--start N` | 1 | 1 | first seed |
| `--timeout MS` | 20000 | 60000 | time limit per schema |
| `--memory MB` | 512 | 512 | memory limit per schema |
| `--slow MS` | off | 10000 | report a schema that takes longer than this |
| `--out FILE` | print it | fuzz-report.json | where to write the report |
| `--seed N` | | not available | run one seed and print everything about it |
| `--no-shrink` | | always on | skip shrinking, which is faster |
| `--jobs N` | not available | cores, up to 4 | how many to run at once |
| `--known FILE` | not available | known-findings.json | list of known findings |

## The command line

[cli.js](cli.js) makes random folders of schemas, with odd file names, links and broken files in them, and runs random `json2ts` commands on them.

```sh
bun run build:server
bun run fuzz:cli                           # the 2,000 commands that CI tries
bun run fuzz:cli --seed 7 --runs 10000     # others
```

If one breaks a rule, it prints the rule, the smallest case that still breaks it, and how to run that again. CI always tries the same commands, and [a daily run](../../.github/workflows/daily.yml) tries new ones.

These are the rules:

- A failure exits with 1, prints an error that names the file, without a stack trace, and writes nothing.
- A success gives every schema its types, the same as the API gives.
- No schema is changed, and nothing is written outside the output path.
- Running a command again does the same. So does writing it in another way: `-o` or `--output=`, relative or absolute paths, options first or last.
- No command takes longer than 20 seconds.

Most commands run inside one process, which is much faster than starting Node.js for each. The last 20 (`--processes`) do start it.

## Values

[values.js](values.js) looks for types that are too strict. It makes random schemas with values for them, and [Ajv](https://ajv.js.org) says which values are valid. TypeScript then has to accept each of those.

```sh
bun run build:server
bun run fuzz:values                              # the 1,000 schemas that CI tries, in about 30 s
bun run fuzz:values --start 5000 --seeds 1000    # others
```

A schema with definitions is compiled three times: with `compile`, with `compileFiles` (`--imports`), and into one file. For the last two, its definitions are in a file of their own.

If a type rejects a valid value, the run fails and prints the smallest schema and value that show it. If we forgot that a list can be empty, it would be something like this:

```
seed 7: the type rejects a valid value, with compile(). The smallest case:
  schema:  {"type":"array","maxItems":1}
  value:   []
  error:   TS2322: Type '[]' is not assignable to type '[unknown]'.
```

There are four kinds of findings:

| kind | meaning |
|---|---|
| `rejected` | the type rejects a valid value |
| `inferred` | it does, but accepts the value if you write `'x' as const` for `'x'`. The type is right, and TypeScript infers `string` where it needs `'x'`, as in `{[k: string]: "x"} & {a?: string \| null}` |
| `invalid output` | the output has a type error |
| `error` | the schema doesn't compile |

Fix the bug if you can. If not, or if it's an `inferred` one, add its seed to [known-values.json](known-values.json) with the reason. When a listed seed is fine again, the run says so.

[A daily run](../../.github/workflows/daily.yml) tries 10,000 new schemas. With `--any-seed`, it ignores what is like an entry in known-values.json, whatever the seed: the same kind, and an error that matches the entry's `message`, if it has one.

It says nothing about types that are too loose: [conformance](../conformance/README.md) counts those. The schemas are made in [valueCases.js](valueCases.js), which leaves out what we reject on purpose. If you change it, every seed gives another schema, so update known-values.json.

## Validators

[validators.js](validators.js) makes random schemas and values, and compares the answers of the [validators](../../docs/validators.md) that we generate with those of Ajv. It also puts each definition in a file of its own, and expects the same answers from one output for all files, and from files that import each other.

```sh
bun run build:server
bun run fuzz:validators                              # the 1,500 schemas that CI tries, in about 30 s
bun run fuzz:validators --start 5000 --seeds 1500    # others
```

It leaves out the few things that Ajv gets wrong, such as `unevaluatedProperties` beside a `oneOf`. The official test suite has those: `bun run conformance:validators`.

## Changing these scripts

- Git ignores `*.js` in this repo, so add new files with `git add -f`. They are plain JavaScript to stay out of the TypeScript build.
- Generated schemas must never read files or use the network. External `$ref`s are turned off for this reason.
