# Architecture

`compile()` in [src/index.ts](src/index.ts) passes a schema through these phases, in order:

| Phase | What it does |
|-|-|
| 1. [Prenormalizer](src/prenormalizer.ts) | Makes the rewrites that need the original `$ref`s, before the next phase replaces them. For example, `properties` next to a `$ref` becomes an `allOf` of the two. |
| 2. [Dereferencer](src/resolver.ts) | Replaces each `$ref` with the schema it points to, in the same file, another file or a URL. |
| 3. [Validator](src/validator.ts) | Rejects schemas that contradict themselves, such as `minItems` above `maxItems`. |
| 4. [Normalizer](src/normalizer.ts) | Rewrites the different ways to say the same thing into one, so that the parser has fewer cases. |
| 5. [Parser](src/parser.ts) | Turns the schema into a [syntax tree](src/types/AST.ts) of the types to generate. |
| 6. [Optimizer](src/optimizer.ts) | Simplifies the tree. For example, it removes duplicates from unions. |
| 7. [Generator](src/generator.ts) | Prints the tree as TypeScript. |
| 8. [Formatter](src/formatter.ts) | Formats the TypeScript with [Prettier](https://prettier.io). |

To see what each phase does to a schema, build with `bun run build:server`, then run:

```sh
VERBOSE=true node dist/src/cli.js schema.json
```

## Good to know

- **Keywords:** [src/keywords.ts](src/keywords.ts) lists the JSON Schema keywords that the phases need to tell apart, and what each one holds. Start there to add a keyword.
- **Shared schemas:** after dereferencing, one object can sit in several places in the schema. The dereferencer marks these as `Shared`. Copy a shared object before you change it for one place only.
- **Two dereferencers:** a schema whose `$ref`s all stay in the same file is dereferenced by our own, faster code. Everything else goes through [$RefParser](https://github.com/APIDevTools/json-schema-ref-parser). Both must give the same result, which [test/resolver.test.ts](test/resolver.test.ts) checks.

## Compiling several files together

`compileFiles()` (`--imports` in the CLI) runs phases 1–6 on each file. The dereferencer also records which file and position each schema came from (its `Source`).

[src/modules.ts](src/modules.ts) then runs the generator twice: first to learn the names that each file declares, then to print each file, with an `import type` for every type that another file declares.
