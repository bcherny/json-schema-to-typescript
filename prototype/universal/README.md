# Prototype: one schema, exact in every language

Can this library's reader of JSON Schema feed other languages, and would the result beat what people use today? This turns a JSON Schema into Go and into Zod 4. It isn't in the npm package, and nothing uses it.

```sh
bun run build:server
node prototype/universal/run.ts go  prototype/universal/example/payment.json Payment
node prototype/universal/run.ts zod prototype/universal/example/payment.json Payment
```

[payment.go](example/payment.go) and [payment.zod.ts](example/payment.zod.ts) are what that prints. On stderr it lists what the output doesn't check, or doesn't show in a type.

## How it works

- **[model.ts](model.ts)** is the model in the middle, made from the schema after `$ref`s are resolved. The library's own AST can't be used: it is TypeScript's view, without integers, limits, patterns and formats.
- **Types may be too wide, never too narrow.** What a type can't say is a check at run time. So a hard schema gives a plainer type, not a wrong one.
- **What gets lost is reported**, with its place in the schema: `unchecked` (invalid data gets through) or `type` (it is checked, but the type doesn't show it).
- **[go.ts](go.ts)** writes structs that keep unknown keys, a struct with one field per member for a union, and a function that checks everything first.
- **[zod.ts](zod.ts)** writes ordinary Zod, with a `.refine` for each rule that Zod has no method for.

## Results

Measured on 2026-12-30 with the 726 self-contained schemas of SchemaStore that have example files: 2,239 valid files and 1,683 invalid ones. Each tool ran with its default options. A schema that a tool fails on, or whose output doesn't compile, counts as accepting and rejecting nothing.

| Output | Tool | Schemas that work | Valid files accepted | Accepted and unchanged | Invalid files rejected |
| --- | --- | --- | --- | --- | --- |
| Zod | **this prototype** | 726 | 99.9% | 99.9% | 98% |
| | zod-from-json-schema 0.5.6 (no code or types, only at run time) | 726 | 99% | 57% | 97% |
| | quicktype 27.0.0 | 708 | 94% | 66% | 59% |
| | json-schema-to-zod 2.8.1 (not maintained since March 2026) | 722 | 90% | 44% | 87% |
| | `z.fromJSONSchema` in Zod 4.6.7 (experimental) | 516 | 56% | 30% | 39% |
| Go | **this prototype** | 726 | 99.9% | 99.9% | 97% |
| | quicktype 27.0.0 | 710 | 95% | 33% | 31% |
| | go-jsonschema 0.24.1 | 547 | 56% | 23% | 28% |
| Python | datamodel-code-generator 0.118.0 (Pydantic) | 718 | 89% | 74% | 77% |
| | quicktype 27.0.0 | 708 | 94% | 65% | 56% |

cargo-typify 0.11.0 (Rust) made output for 416 of the 726 schemas, and stopped with an error on the rest. That output wasn't compiled or run.

"Unchanged" means that reading a file and writing it again gives the same data. Tools that drop unknown keys on purpose score low there.

Read these with care:

- The prototype was fixed while looking at these files. Its first complete run accepted 2,222 (Go) and 2,232 (Zod) of the 2,239 valid files.
- quicktype's Go output makes no promise to check data beyond its types.
- SchemaStore is mostly config files, and a few schemas have many example files.
- json-schema-to-zod got schemas with `$ref`s already inlined, as its README asks.
- On the official test suite for draft 7, both prototypes accept 91% (Zod) and 92% (Go) of the valid values. The rest is because `properties` without a `type` is read as "an object", as in this library.

[measure/](measure) has the scripts, as they were run: they expect the tools in `/tmp/w`.

## What is missing

- `format`, `unevaluatedProperties` and `unevaluatedItems` aren't checked, and Go's `regexp` can't run lookaheads. These are reported.
- Schemas in several files, and OpenAPI documents.
- Tuples, and types for keys that match a pattern.
- Types for Zod schemas that contain themselves (126 of 726). This library's own types would fill that gap.
- Readable errors for unions, short output, and speed, which wasn't measured. The Go code checks the members of nested unions again at each level.
