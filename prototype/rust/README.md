# Prototype: the compiler in Rust

An experiment to decide whether to rewrite json-schema-to-typescript in Rust. **Not for merging.**

**Decision (2026-12-29): stay with TypeScript.** The rewrite works and is 4 to 6 times faster on large inputs, but few
people would notice, and everyone would pay for it in packaging and in a harder API.

## Is it the same compiler?

Compared byte for byte with `master` at e32f65d, on all 1,080 schemas of [SchemaStore](https://github.com/SchemaStore/schemastore) (8fcc218):

| Schemas | Count | Identical |
| --- | ---: | ---: |
| In one file, without `if` or `not` | 716 | 716 |
| In one file, with `if` or `not` (left out of the prototype) | 234 | 130 |
| With a `$ref` to another file or a URL (left out) | 130 | 5 (20 fail in both) |

The 851 identical ones were compiled again with each of `--unreachableDefinitions`, `--no-additionalProperties`,
`--inferStringEnumKeysFromValues`, `--strictIndexSignatures` and `--no-unknownAny`: 4,253 of 4,255 are identical, and
the 2 others use `if` or `not`. FHIR, Heroku, Kubernetes and GitHub's OpenAPI document are identical too.

## Speed

Linux x64, 4 cores, Node 22.24. Medians, whole process, in ms.

| | TypeScript | Rust |
| --- | ---: | ---: |
| One small file | 66 | 2 |
| … through `npm run` | 154 | 88 |
| … through a JavaScript `bin` that starts the binary | | 28 |
| 100 files (3.4 MB) | 1,020 | 204 (53 on 4 threads) |
| Kubernetes, all definitions (1.1 MB) | 287 | 46 |
| FHIR (2.7 MB) | 718 | 131 |
| GitHub's OpenAPI document (8 MB, minified) | 1,813 | 441 |
| … peak memory | 286 MB | 102 MB |

`--watch`, from saving a file to new types: 26 ms (small file), 90 ms (Heroku), 1,450 ms (GitHub's OpenAPI document).
There is no `--watch` in the prototype.

`compile()` from JavaScript, warm, with the same output each time:

| | TypeScript | Native addon | WebAssembly |
| --- | ---: | ---: | ---: |
| Small schema | 0.57 | 0.03 | 0.09 |
| Heroku | 35 | 10 | 15 |
| FHIR | 431 | 134 | 164 |
| FHIR with `customName` (12,193 calls) | 434 | 167 | |

## Size

| | Compressed | Unpacked |
| --- | ---: | ---: |
| npm package today, for all platforms | 0.26 MB | 3.5 MB with dependencies |
| Rust binary or addon, for each platform | 1.0 MB | 2.5 MB |
| Today's library, bundled for browsers | 0.10 MB | |
| WebAssembly | 0.48 MB | 1.3 MB |
| `bun build --compile`, for each platform | 53 MB | 112 MB |

## Cheaper ways to start faster

| One small file | ms |
| --- | ---: |
| Today | 65 |
| One bundled file | 67 |
| Loading js-yaml, tinyglobby, `--watch` and `crypto` only when needed | 57 |
| Node startup snapshot (needs a flag to `node` and a file per Node version) | 45 |
| `bun build --compile` | 27 |
| Node itself, with an empty file | 22 |

On large schemas no function takes more than about 10% of the time, so there is no single part worth moving to Rust.

## Why not

- **Packaging.** One npm package becomes one per platform plus the main one. npm's trusted publishing is set up
  [per package, and only once it exists](https://docs.npmjs.com/cli/v12/commands/npm-trust/), so each is one more thing
  to secure. The 2 ms start also needs an install script that replaces the `bin` file, which esbuild doesn't do on
  Windows or with Yarn. Without it, a file takes 28 ms.
- **Browsers.** The playground would load five times as much code.
- **The API.** `$refOptions` resolvers are asynchronous JavaScript. `customName` gets the whole schema, which may contain
  itself, while the addon here only passes on its strings, numbers and booleans.
- **Contributors.** Most people who use this library know TypeScript.
- **What is left.** About 7,500 of 17,300 lines aren't ported: other files and downloads, YAML, `if`, `not`, the command
  line, `--watch`, one-file output, `--imports`, and errors with their place in the file.

## What would change that

- Projects that wait seconds on our own code after the TypeScript is sped up
- An API without functions, so that nothing has to cross between the languages
- `src/` changing rarely. Today every fix would have to be made twice until the switch

## Try it

```sh
bun run build:server
cd prototype/rust
cargo build --release
target/release/jstt schema.json
(cd node && cargo build --release && cp target/release/libjstt_node.so jstt.node)
(cd wasm && rustup target add wasm32-unknown-unknown && cargo build --release --target wasm32-unknown-unknown)
```

`compare/` has the scripts behind the numbers. Their paths are those of the machine they ran on.
