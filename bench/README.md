# Benchmark

Measures how long `compile()` takes on large real-world schemas, and how much memory it needs. Run it before and after a change to see what the change did. To compare with other libraries, see [compare/](compare/README.md).

```sh
bun run build:server                             # the benchmark runs the build in dist/
node bench/bench.mjs                             # everything; takes several minutes
node bench/bench.mjs --only fhir,k8s --runs 3    # some schemas, 3 timed runs each (default 5)
node bench/bench.mjs --format false              # without Prettier (default: both with and without)
node bench/bench.mjs --json before.json          # also save the raw numbers
node bench/bench.mjs --only azure --profile cpu  # write V8 profiles to bench/profiles/ (cpu or heap; node only)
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

The last three are in [fixtures/](fixtures/README.md); the others are `realWorld.*` files in [test/e2e](../test/e2e). To add one, put it in either place and add a line to `CASES` in [bench.mjs](bench.mjs).
