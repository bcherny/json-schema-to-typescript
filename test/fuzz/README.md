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

## Changing these scripts

- Git ignores `*.js` in this repo, so add new files with `git add -f`. They are plain JavaScript to stay out of the TypeScript build.
- Generated schemas must never read files or use the network. External `$ref`s are turned off for this reason.
