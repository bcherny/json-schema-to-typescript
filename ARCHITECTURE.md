# Architecture

`compile()` in [src/index.ts](src/index.ts) passes a schema through these phases, in order:

| Phase | What it does |
|-|-|
| 1. [Dereferencer](src/resolver.ts) | Replaces each `$ref` with the schema it points to, in the same file, another file or a URL. See [below](#how-refs-are-replaced). |
| 2. [Validator](src/validator.ts) | Rejects schemas that contradict themselves, such as `minItems` above `maxItems`. |
| 3. [Normalizer](src/normalizer.ts) | Rewrites the different ways to say the same thing into one, so that the parser has fewer cases. |
| 4. [Parser](src/parser.ts) | Turns the schema into a [syntax tree](src/types/AST.ts) of the types to generate. |
| 5. [Optimizer](src/optimizer.ts) | Simplifies the tree. For example, it removes duplicates from unions. |
| 6. [Generator](src/generator.ts) | Turns the tree into TypeScript, with [src/syntax.ts](src/syntax.ts). First, [src/items.ts](src/items.ts) names array items that would be repeated many times. |
| 7. [Layout](src/layout.ts) | Decides where lines break, as [Prettier](https://prettier.io) would. See [below](#how-the-output-is-laid-out). |

To see what each phase does to a schema, build with `bun run build:server`, then run:

```sh
VERBOSE=true node dist/src/cli.js schema.json
```

## Good to know

- **Keywords:** [src/keywords.ts](src/keywords.ts) lists the JSON Schema keywords that the phases need to tell apart, and what each one holds. Start there to add a keyword.
- **Errors:** a phase stops at the first mistake in a schema. For a file, [src/mistakes.ts](src/mistakes.ts) then looks for all of them in the schema as it was written, and [src/locate.ts](src/locate.ts) finds their lines. It costs nothing when there is no mistake.
- **Shared schemas:** after dereferencing, one object can sit in several places in the schema. The dereferencer marks these as `Shared`. Copy a shared object before you change it for one place only.

## How `$ref`s are replaced

A `$ref` such as `#/definitions/Address` only means something in the file as it was written, so the order matters:

1. **Link:** `linkReferences()` in [src/references.ts](src/references.ts) reads the files (with [src/files.ts](src/files.ts)) and finds the object that each `$ref` leads to.
2. **Rewrite:** the [prenormalizer](src/prenormalizer.ts) makes the rewrites that have to see the `$ref`s. For example, `properties` next to a `$ref` becomes an `allOf` of the two. Links stay right, because they are to objects and not to paths.
3. **Inline:** `inlineReferences()` puts the objects in place. A `$ref` with more beside it becomes one new object, however often it is reached, so recursive schemas have an end.

## How OpenAPI documents are read

[src/openapi.ts](src/openapi.ts) turns an [OpenAPI](https://spec.openapis.org/oas/v3.2.0.html) document into one schema, whose types are `paths`, `operations` and `components`. This happens between linking and rewriting (see above), so the phases after that know next to nothing about OpenAPI. The schemas in it are the objects of the document and not copies, which keeps the links right.

The types have the shape that openapi-typescript 7 gives them, because clients such as openapi-fetch read that. [test/openapi.test.ts](test/openapi.test.ts) checks this with openapi-fetch.

## How validators are made

With the `validators` option, [src/validators.ts](src/validators.ts) prints a function for each schema that checks a value, and [src/validatorFile.ts](src/validatorFile.ts) puts them in the output.

They are made from the schema as it was written, and not from the syntax tree, which has lost what TypeScript can't say, such as `minimum`. So the dereferencer links the documents a second time, and leaves these alone.

If several files are compiled together, they are also linked together, so that a schema is the same object for each of them. With `compileFiles()`, a file runs the functions that other files have, which works for files that import each other in a circle, as nothing runs before a value is checked. A file has a copy of a function if another file can't run it, such as one that counts how deep a recursion goes.

Schemas may come from strangers. `literal()` is the only way for a text from one into the code. [test/validators.test.ts](test/validators.test.ts) tries to get code in at every keyword. A `tsType` is the exception: [src/typeText.ts](src/typeText.ts) reads it and refuses all that isn't one type.

## Compiling several files together

`compileFiles()` (`--imports` in the CLI) runs phases 1–5 on each file. The dereferencer also records which file and position each schema came from (its `Source`).

[src/modules.ts](src/modules.ts) then runs the generator twice: first to learn the names that each file declares, then to print each file, with an `import type` for every type that another file declares.

`compileToOneFile()` (several schemas and one output in the CLI) starts the same way. Then [src/oneFile.ts](src/oneFile.ts) drops what is there twice, and renames different types that have the same name.

`compileAll()` does the same with schemas that are in memory. It treats each as if it was a file in `cwd` with the schema's name. A `$ref` between them can say that name as it is, whatever characters it has, and doesn't go through the user's resolvers and parsers.

## Exporting the schema

With `exportSchema`, [src/exportedSchema.ts](src/exportedSchema.ts) makes the schema that the output exports, between steps 1 and 2 [above](#how-refs-are-replaced): it is then still as it was written, and we know where each `$ref` leads. If they all lead somewhere in the same file, the schema stays as it is. If not, what they lead to is copied into its definitions.

## The config file

Without an input, [src/cli.ts](src/cli.ts) compiles what the config file lists. [src/config.ts](src/config.ts) finds that file and runs it. It hooks into how Node.js loads modules, for the config and what it imports only, so that TypeScript works whatever the project's `package.json` says, and so that `--watch` can load them again.

The Vite plugin, [src/vite.ts](src/vite.ts), runs the command line in another process, and passes on what it prints.

## Watching for changes

With `--watch`, [src/watch.ts](src/watch.ts) runs the whole command again after each change, so that new, moved and deleted schemas need no special cases. What makes it fast is that it keeps the types of each schema, with a hash of every file that was read for it, and only compiles those with a file that changed. It downloads an input that is a URL again and again, and runs the command if there is something new.

## How the output is laid out

Generated files should pass a project's `prettier --check`, but Prettier would be two thirds of our install. So we print its layout ourselves:

- [src/syntax.ts](src/syntax.ts) has a function for each piece of TypeScript, such as `union()` or `tuple()`. It returns the text and the places where a line may break.
- [src/layout.ts](src/layout.ts) breaks the lines that are too long. It is a small version of [Prettier's own algorithm](https://github.com/prettier/prettier/blob/main/commands.md).

[test/layout.test.ts](test/layout.test.ts) runs Prettier in four styles on the output for the cases in `test/e2e` that have no `tsType`, and fails if Prettier changes anything.
