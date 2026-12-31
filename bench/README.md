# Benchmark

Measures how long `compile()` takes on large real-world schemas, and how much memory it needs. Run it before and after a change to see what the change did. To compare with other libraries, see [compare/](compare/README.md).

```sh
bun run build:server                             # the benchmark runs the build in dist/
node bench/bench.mjs                             # everything; takes several minutes
node bench/bench.mjs --only fhir,k8s --runs 3    # some schemas, 3 timed runs each (default 5)
node bench/bench.mjs --json before.json          # also save the raw numbers
node bench/bench.mjs --only azure --profile cpu  # write V8 profiles to bench/profiles/ (cpu or heap; node only)
node bench/bench.mjs --against ../base           # compare with the build in another checkout
bun bench/bench.mjs --src                        # run src/ directly, without building (bun only)
```

Timings vary by 5–10% between runs. Compare on the same quiet machine, one run right after the other.

## Reading the results

Each schema compiles in its own process, once to warm up and then once per timed run.

| column | meaning |
|---|---|
| median ms, min ms | time for one `compile()` |
| peak heap MB | largest JavaScript heap after a run. Don't compare node's figure with bun's |
| max RSS MB | most memory the whole process used |
| output md5 | hash of the generated TypeScript. A change that is only about speed must not alter it |

## In CI

The `speed` job compares each pull request with its base branch, and fails if any schema takes over 25% and 15 ms longer, or 25% and 15 MB more memory. To see the same on your machine:

```sh
git worktree add ../base master    # or the branch that yours goes into
(cd ../base && bun install --frozen-lockfile && bun run build:server)
bun run build:server
node bench/bench.mjs --against ../base
```

Use `--profile cpu` to find what is slow. If the change is worth the time it takes, put `[slower]` and the reason in a commit message, and the job only warns.

## Schemas

| name | what it stresses |
|---|---|
| fhir | size: 680 definitions, 2.7 MB |
| azure | about 60 remote `$ref`s (read from `test/__fixtures__`, not the network) and 8 MB of output |
| payloadCMS | `unreachableDefinitions` and deep unnamed unions |
| heroku | many `$ref`s |
| openapi, awsQuicksight | small schemas, which show the fixed cost of each compile |
| k8s | 626 definitions with `unreachableDefinitions` |
| tsconfig | `allOf` of `$ref`s, and many enums |
| githubWorkflow | `oneOf` and `patternProperties` |
| manyDefinitions | 2,000 definitions that refer to each other in an `allOf` |

[bench.mjs](bench.mjs) makes manyDefinitions. The three before it are in [fixtures/](fixtures/README.md); the others are `realWorld.*` files in [test/e2e](../test/e2e). To add one, put it in either place and add a line to `CASES` in [bench.mjs](bench.mjs).
