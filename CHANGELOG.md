# Changelog

*Note: This is a partial changelog, covering significant & breaking changes. For a full list of changes, please consult the [commit log](https://github.com/bcherny/json-schema-to-typescript/commits).

## Unreleased

**References now follow the JSON Schema specification** ([#913](https://github.com/bcherny/json-schema-to-typescript/pull/913)). A `$ref` could already lead to a file or a path (`#/$defs/item`). Now it can also lead to:

- a schema's [`$id`](https://json-schema.org/draft/2020-12/json-schema-core#id-keyword)
- a schema's [`$anchor`](https://json-schema.org/draft/2020-12/json-schema-core#anchor), in the same file or in another

```json
{
  "properties": {"home": {"$ref": "#address"}},
  "$defs": {"address": {"$anchor": "address", "type": "string"}}
}
```

Two changes can break code that uses the generated types:

- [`$dynamicRef`](https://json-schema.org/draft/2020-12/json-schema-core#dynamic-ref) and [`$recursiveRef`](https://json-schema.org/draft/2019-09/json-schema-core#recursive-ref) used to become `unknown`. Now they become the type they lead to. If that can be more than one type, they are still `unknown`.
- A `$ref` to a draft 6 or 7 `"$id": "#name"` now names types the way a path does. If it is the root schema's own `$ref`, or has other keywords beside it, the output may gain a copy of the type (`Foo1`).

## 17.0.0

This is a major release: it requires Node.js 22.19 or later, and the types emitted for schemas that already compiled change by default. Some exported names change too. A `$ref` that carries a `description` no longer declares a numbered copy of its target (#803), so `Foo1`/`Foo2` duplicates disappear and any that remain are renumbered. None of the output changes below has an option that restores the 16.0.0 output; pin `^16` until you have re-checked imports of generated names. The rest is additive: six new options, `--imports`/`compileFiles()`, wider input types, a CLI that honours your Prettier configuration, fixes for crashes and the CLI, and a faster compiler.

Breaking — requirements, and schemas or options that are now rejected:

- 32bdb81 Node.js 22.19 or later is required (`engines.node: >=22.19.0`); stay on 16.x for Node 16, 18 and 20. This follows `@apidevtools/json-schema-ref-parser`, upgraded from 11.9 to 16.0. HTTP(S) `$ref`s to loopback, private-network and internal hosts (`localhost`, `127.*`, `10.*`, `192.168.*`, `*.internal`, `*.local`…) or internal ports (8080, 8443, 5432…) are now refused by default; set `$refOptions: {resolve: {http: {safeUrlResolver: false}}}` to allow them. A `$ref` with sibling keywords merges a keyword that is an object on both sides (eg. both `properties` maps apply) instead of replacing it, so a few types gain members (#842, #890)
- 7a11978, 56c9c44 A `$ref` in place of a schema that leads to something that is not one (an empty file, `null`, a string, a number, or a list such as an `enum` or `required`) is an error naming the `$ref`, the file and what was found, instead of a crash or that value printed as a type (`y?: ["metres", "feet"]`). A `$ref` onto a list where a list belongs (`enum: {$ref: …}`, or an entry of `definitions` that keeps one for others to use) still works. An input that is no object or boolean itself is an error too; the CLI skips a list it finds in a directory or glob, with a warning (#877, #883, #886, #910)
- 4dc4ecd A `null`, `false` or other non-list written in place of an `allOf`, `anyOf`, `oneOf` or `prefixItems` list is an error instead of being ignored (#888)
- dd33ded A name repeated in `tsEnumNames` is a validation error (#875)
- 51768df `maxItems` has to be a number: `compile()` rejects a string, `true` or `null` instead of comparing it as if it were one. An invalid option or unparsable schema file throws the exported `UserError` rather than a `TypeError` or `RangeError` (#880, #885)
- 2b03f25 YAML schema files: a merge key (`<<: *alias`) whose alias is a list of non-mappings is an error, as it was in 15.x, and a file may use at most about 5 000 merges (js-yaml 5.2.3 → 5.4.1) (#866)

Breaking — changes to emitted types or exported names for existing schemas:

- 3133f80 Bugfix: A `$ref` with sibling keywords that extend the referenced schema (`properties`, `patternProperties`, `required`, `items`, `prefixItems`, `anyOf`, `allOf`, `oneOf`) is emitted as the referenced type intersected with the siblings (`export type Person = BaseType & {age?: number}`), as draft 2019-09+ defines, instead of as a copy with the siblings merged over it. Siblings that only restate or narrow the referenced type (`type`, `enum`, `const`, `additionalProperties`, `minItems`, `maxItems`, `format`) and `tsType` behave as before (#840, fixes #613)
- a6ffb64 Bugfix: A `$ref` with sibling annotations (`description`, `title`, `default`, `examples`, `deprecated`, `readOnly`, vendor keywords…) resolves to the referenced type instead of declaring a numbered copy of it (`Foo1`, `Foo2`…) or inlining it; the property carries its own `description`/`deprecated` as JSDoc, and a sibling `title` no longer names a type. Siblings that affect the type are covered by #840 above. Schemas that reference one definition from many documented properties emit far fewer declarations (the FHIR fixture: 5153 → 679), so exported names change: the numbered copies vanish and the numbering of any that remain shifts — code that imports `FooN` names has to be re-checked. Also: `default` next to `allOf` no longer adds `& string`/`& number` to the intersection, and a one-member `anyOf`/`allOf` around a schema that accepts any value keeps the member's name (#803, supersedes #683 by @LudaThomas; fixes #193, #334, #363, #472)
- 20bf334 Bugfix: `anyOf`/`oneOf`/`allOf` members that carry only a `required` list (the json-schema.org "factoring" pattern, used by the OpenAPI 3.1 meta-schema) pick the listed keys from the enclosing schema's `properties` and mark them required, instead of emitting `{[k: string]: unknown}`; a `required` list next to an `allOf`/`anyOf`/`oneOf` whose members declare the key adds `& {key: T}` (#784 with #788, fixes #567, #513, #381, #395)
- cb5e5d2 Bugfix: A key listed in `required` but absent from `properties` is emitted as a required member (typed by the `patternProperties` it matches or a schema-valued `additionalProperties`, else `unknown`) instead of being dropped: `{properties: {a: {type: 'string'}}, required: ['a', 'b']}` yields `{a: string; b: unknown; [k: string]: unknown}` (#810)
- 3ccce84 Bugfix: A member of a nested `anyOf`/`oneOf`/`allOf` that requires keys it doesn't declare borrows their types from an enclosing `anyOf`/`oneOf` member whose array `type` was narrowed to the parent's, as it already did when that member was written with the single type; previously those keys came out as `unknown` (#844, follow-up to #784 and #810)
- 8e65b2a, 754ffdc Bugfix: `unevaluatedProperties` (draft 2019-09+) is honoured like `additionalProperties` on plain objects (`false` closes the object, a schema types the index signature) and, for `false`, on ordinary `allOf`/`anyOf`/`oneOf` compositions; an explicit `additionalProperties` still wins. Objects with a schema-valued `unevaluatedProperties` next to `allOf`/`anyOf`/`oneOf`, or whose keys can also come from `if`/`then`/`else`, `dependentSchemas`, `$dynamicRef` or a `$ref` with sibling keywords, keep their open index signature, as in 16.0.0 (#782, re-host of #738 by @Neal006, and #798; fixes #442)
- 4f16172 Bugfix: An object with `additionalProperties: false` and no properties emits `{[k: string]: never}` (only the empty object) instead of `{}` (any non-nullish value); with the global `additionalProperties: false` option this applies to every bare `{type: 'object'}` (#781, re-host of #700 by @Souptik96, fixes #486, #557)
- 9a04298, f34f87d Bugfix: A schema with no keyword that shapes a type — only annotations (`description`, `title`, `$comment`, `readOnly`, `examples`), bounds on values (`pattern`, `format`, `minimum`, `maxLength`…), `nullable`, or custom keys — emits `unknown`, like the empty schema, instead of an object type `{[k: string]: unknown}` that rejected strings, numbers, booleans and arrays; eg. FHIR's `text.div`, Azure's `properties`, the empty root schema and `$id`-only schemas (`export type Foo = unknown`). A root or titled `anyOf`/`oneOf`/`allOf` that collapses to `unknown` keeps its name and comment instead of compiling to an empty file (#791 = #707 and #806; fixes #432, #654, #176)
- de05d84 Bugfix: A root schema that only hosts `definitions`/`$defs` (no `type`, `properties` or other type-shaping keyword), or a root `$ref` to a definition with no type-shaping keyword, emits `export type Foo = unknown` instead of `export interface Foo {[k: string]: unknown}`; the definitions under it are declared as before (#839, follow-up to #806)
- 0d0399d, 2e2079c Bugfix: A `type` next to `anyOf`/`oneOf` constrains the members: untyped members (`{format: 'hostname'}`, `{pattern: …}`) inherit it, so `{type: 'string', anyOf: [{format: 'hostname'}, {format: 'ipv6'}]}` is `string` rather than `{[k: string]: unknown} & string`; a member whose own `type` the parent rules out is dropped (`{type: 'object', oneOf: [{type: 'string'}, {type: 'object', …}]}` no longer admits strings), a wider member `type` is narrowed, and a `type` array next to `anyOf`/`oneOf` yields one union over its types (`{type: ['object', 'null'], oneOf: [{$ref: A}, {$ref: B}]}` gives `A | B`). `allOf` and schemas without a parent `type` are untouched (#774 from draft #710, fixes #528; #826)
- 31cc494 Bugfix: A tuple (`items: [A, B]`) without `additionalItems` allows further items, as drafts 4 through 2019-09 specify: it emits `[] | [A] | [A, B, ...unknown[]]`, the same as `additionalItems: true`, instead of the closed `[] | [A] | [A, B]`; write `additionalItems: false` to keep a tuple closed. With `maxItems`, the items `additionalItems` allows are spelled out up to the cap, and `additionalItems: false` is no longer padded out to `maxItems` with `unknown` members (#825)
- 9c95930 Feat: Draft 2020-12 tuples: `prefixItems` is read as the tuple form of `items`, and `items` next to it as `additionalItems`, so `{prefixItems: [A, B], items: false}` emits `[A, B]` instead of ignoring `prefixItems`. Schemas without `prefixItems` are unchanged (#816, credit @TheoAnastasiadis #574 and @isti115; closes #543)
- 8b90ed0 Bugfix: A schema that combines object keywords with `allOf`/`anyOf`/`oneOf` (or is otherwise more than one kind of type) and is referenced from more than one place no longer repeats its own members in the emitted intersection once per reference; a schema listed in its own `allOf` (`allOf: [{$ref: '#'}]`) no longer emits the circular `type A = A & {…}`. In recursive schemas of this kind, colliding generated names (`Foo`/`Foo1`) may be numbered in a different order (#829)
- bf0d521 Bugfix: Named `definitions`/`$defs` of a document reached through a whole-document `$ref` (`other-file.json`, a URL) are emitted as named types, as when that file is compiled on its own, instead of being inlined at each use. Single-file schemas and in-document refs are untouched; a name the compiled document defines itself is never given to another file's definition (#808 = #724, fixes #143)
- e38ee55 Bugfix: An explicit `type` takes precedence over the type implied by `default`: `{type: 'integer', default: '30'}` emits `number`, previously `number & string` (#772, from draft #715, fixes #434)
- ccfe00d Bugfix: In a closed object whose `minProperties` is at least the number of declared properties, every property is emitted required (#771, re-host of #737 by @Neal006, fixes #565)
- d2988f2 Bugfix: A property that pairs `$ref` with `tsType` no longer produces a self-referential `export type X = X` plus a renamed `X1` for the real definition; the definition keeps its name (#767, from draft #712, fixes #466)
- 93a1ac9 Bugfix: An array whose `items` is a `maxItems`-bounded array emits `([] | [string] | [string, string])[]` instead of `[] | [string] | [string, string][]` (which rejected valid data); the same union inside an `allOf` is parenthesized too (#769)
- a3593ea Bugfix: A root schema with no `title`/`$id` read from stdin, from a file whose name is all digits (`2024.json`), or through `compile(schema, '')` is emitted as `export interface NoName {…}` instead of a banner comment and nothing else. Named inputs are untouched (#800 = #719, fixes #391)
- e57fa95 Bugfix: OpenAPI `nullable: true` next to a `$ref` inside a file that is itself reached through a `$ref` compiles to `X | null` at the property, like it does in the root file; the referenced definition is no longer declared as `X = T | null` plus a numbered copy `X1 = T` for its non-nullable uses (#776 with #777; follow-up to #755)
- 2c1b9f1 Bugfix: The `description` of an anonymous `oneOf`/`anyOf`/`allOf` member is kept as a JSDoc comment above that member instead of being dropped. Comments only; the types are unchanged, except that two compound members differing only in a description are no longer deduplicated (#773, from draft #716, fixes #419)
- bdd1394 Bugfix: `properties`/`patternProperties` next to a non-object `type` on a root schema or a `$ref`'d definition are ignored, as they already were inline, instead of producing an impossible intersection (`{…} & string`) (#851)
- 84ae4d7 Bugfix: `extends` with a base that an interface cannot extend (empty, primitive, union, enum, closed-empty or untitled inline schema, or a base that is itself such a declaration) is printed as an intersection type instead of invalid TypeScript; bases that were legal to extend but are not plain interfaces (`allOf`, array, object `const`, object-typed `tsType`) switch to the intersection form too (#854)
- 1afd7fa Bugfix: `{}` as a `const`, as an `enum` member or nested in a `const` value is emitted as the closed empty object type `{[k: string]: never}` instead of the TypeScript type `{}`, which accepts any non-nullish value (#856)
- 0912dea Bugfix: A `tsType` or `formatTypes` type that is not a single type reference is parenthesized where it becomes an array element or an `anyOf`/`oneOf`/`allOf` member — `items: {tsType: '() => void'}` yields `(() => void)[]` (was `() => void[]`, a function returning an array), `keyof X` yields `(keyof X)[]`, `'A | B'` yields `(A | B)[]`, and `anyOf: [{tsType: '(x: number) => string'}, {type: 'null'}]` yields `((x: number) => string) | null`. Schemas without `tsType`/`formatTypes` are untouched (#852)
- 883b759 Bugfix: A carriage return (`\r` or `\r\n`) in a `description` is treated as a line break when its JSDoc comment is written, so the comment keeps its ` * ` prefix on every line and its indentation when formatted. Comments only; the types are unchanged (#853)
- e48166e Bugfix: The `description` of a `const` or inline `enum` member of a `oneOf`/`anyOf` is kept as a JSDoc comment above that union member instead of being dropped, as #773 already did for object members. Comments only; the types are unchanged (#869, supersedes #481; fixes #475)
- 5619ebc Bugfix: An `additionalProperties` schema on a schema without `properties` is kept next to `anyOf`/`oneOf`/`allOf`: it gives the schema its own object type, intersected with the members, wherever `properties` already did — and likewise next to a sibling `enum`/`const`, an untyped `items`, or a type inferred from `default`; previously it was dropped from the emitted type there (#858, follow-up to #851)
- 1e65392 Bugfix: A schema made only of `not`, `if`/`then`/`else` or `dependencies`, which this tool does not implement, emits `unknown`, like the empty schema, instead of `{[k: string]: unknown}`, and is left out of `allOf` intersections (#843, follow-up to #806)
- f1e45f6 Bugfix: A property named like a JSON Schema keyword (`properties`, `required`, `enum`, `definitions`, `not`…) no longer stops the schema under it from being named after the definition it references, or from having its draft-04 `id` honoured. Such schemas are emitted as named types, like everywhere else, which can renumber a family of colliding names. A bounded array with a name of its own, used as the `items` of another bounded array, keeps its tuple union whichever is written first (#850)
- d7ab9cb Bugfix: A titleless `enum` with `tsEnumNames` among an array's items is named after the array (`RolesItems` for the property `roles`) instead of `KeyNameFromDefinitionItems`, a placeholder that leaked out of the parser. It gets a number if a type of your own has that name (#884, #910)
- 956d822 Bugfix: A `title` equal to a built-in type name (`Array`, `Map`, `Object`, `Promise`, `RegExp`, `Set`, `Symbol`) gets a counter suffix (`Symbol1`) instead of shadowing the global (#874, fixes #386)
- dd33ded Bugfix: Enums from `tsEnumNames` or `inferStringEnumKeysFromValues` always compile: numeric member names get a leading underscore, and an `enum` holding `null`, a boolean, an object or an array stays a union of literals (#875)
- cc52bbf Bugfix: With `unreachableDefinitions`, a closed object that has only definitions emits `{[k: string]: never}`, as it does without the option, instead of `{}` (#881, follow-up to #781)
- d7ab9cb Bugfix: A schema that is just `true` or `false` emits `export type Foo = unknown` or `never`, named after the file, instead of an empty file. `compile()` accepts a boolean (#887)
- 9aacc4e A `oneOf`/`anyOf`/`enum` member that is itself an anonymous union is printed as part of the enclosing union: `"a" | "b" | null` instead of `("a" | "b") | null`. The types are equivalent (#847)
- 3eb39bb `unreachableDefinitions` no longer adds a "This interface was referenced by…" comment to every declaration taken from `definitions`/`$defs`; the schema's own description is kept (#848, #428)
- 5caacfc `format: false` output is laid out readably: indented, with semicolons, and with parentheses only where needed. For very large schemas `--no-format` is now the recommended setting: two to three times faster, in about half the memory (#846)

New:

- 7ba5d09 Feat: `--imports` (CLI, with a directory or glob in and a directory out) and `compileFiles()` (API) compile a set of schema files together, so that a type owned by another file of the set is emitted as `import type {X} from "./other.js"` instead of being declared again in every file that references it. Experimental and off by default (#812, closes #258)
- 8f778ac Feat: `formatTypes` option maps a string schema's `format` to a TypeScript type, eg. `{'date-time': 'Date'}` (CLI: `--formatTypes.date-time=Date`). Off by default (#792, closes #183)
- d86f285 Feat: `declarationStyle: 'type'` (CLI: `--declarationStyle type`) emits object types as `export type A = {…}` instead of `export interface A {…}`; `extends` becomes an intersection. The default `'interface'` leaves output unchanged apart from one whitespace fix (a JSDoc block that followed a closing brace on the same line now starts on its own line) (#793, closes #307, #653)
- 416330a Feat: `readonlyKeyword` option maps the `readOnly: true` annotation to TypeScript's `readonly` (property modifier; `readonly T[]` for annotated arrays and tuples), and a `readonly` option emits every property, index signature, array and tuple as readonly. Both off by default (#796, from #647 by @albertnahas; closes #131, #627)
- d732666 Feat: `undefinedOptionalProperties` option (CLI: `--undefinedOptionalProperties`) appends `| undefined` to every optional property (`age?: number | undefined`), for consumers that compile with `exactOptionalPropertyTypes`. Off by default (#813, from #564 by @rpnzl; closes #604)
- be6199b Feat: `removeOptionalIfDefaultExists` option (CLI: `--removeOptionalIfDefaultExists`) emits a property that has a `default` as required. Off by default (#780, re-host of #673 by @sortA0329, fixes #558)
- e0ef3a9 Feat (CLI): The closest Prettier configuration (`.prettierrc`, `prettier.config.js`…) is loaded for generated output, so CLI output in a project with one is formatted its way; explicit `--style.*` flags still take precedence. A configuration that cannot be loaded (invalid syntax, missing plugin) fails the run (#832, re-host of #729 by @hafzism, closes #217)
- c1650ec Feat (types): `compile()` accepts a schema typed as `JSONSchema6` or `JSONSchema7` from `@types/json-schema` as well as `JSONSchema4`; no runtime change (#801 = #720, fixes #359)

Fixes for crashes, options and the CLI (no change to default output for schemas that compiled):

- 8d04fc6 Bugfix: A cyclic schema that parses as an intersection (json.schemastore.org/web-types) no longer crashes with "Cannot read properties of undefined (reading 'push')" (#770, re-host of #735 by @Neal006, fixes #649)
- 3eac47b Bugfix: A `$ref` to a boolean schema (`"Never": false`) or to another non-object value no longer crashes with "WeakMap keys must be objects" (#809 = #726 + #728, fixes #725)
- d5766a4 Bugfix: A `$ref` to another file whose root is a chain of internal `$ref`s, or a pointer into a file whose root is itself a `$ref`, compiles instead of crashing with "Failed to resolve $ref" (#870, follow-up to #741)
- d0c149a Bugfix: A `$ref` cycle with no concrete base case (`bar: {$ref: '#/definitions/bar'}`, directly or through a chain) is rejected with an error naming the `$ref` and the definition, instead of "Refs should have been resolved by the resolver!" (#804 = #722, fixes #76, #745)
- 3b7a296 Bugfix: A `$ref` cycle that json-schema-ref-parser cannot detect (a `$ref` with sibling keywords leading back to its own container) fails within seconds with a `ReferenceError` naming the runaway path, instead of spinning for minutes and dying with "Maximum call stack size exceeded". Dereferencing is bounded at 500 levels (the `dereference.maxDepth` default of newer json-schema-ref-parser releases); raise `$refOptions.dereference.maxDepth` for schemas that genuinely nest deeper (#827)
- 1313d75 Bugfix: `unreachableDefinitions` declares definitions whatever the root schema's type is; a non-object root (`type: number`, an array, `anyOf`, a bare `$ref`) used to drop them all (#778, from draft #714, fixes #439)
- cb58dd6 Bugfix: `declareExternallyReferenced: false` also suppresses externally-referenced named type aliases (reached through a root union, intersection, tuple, array or leaf), not only interfaces (#768, re-host of #734 by @Neal006, fixes #525)
- 0e85c7a Bugfix: A property named like an annotation keyword (eg. `deprecated`) inside `if`/`then`/`else` no longer fails validation with "deprecated must be a boolean" (#764, re-host of #739 by @joyheroes, fixes #626)
- 73396d4 Bugfix: `compileFromFile(path)` called without options resolves relative `$ref`s against the schema file's directory, like `compileFromFile(path, {})` and the CLI already did, instead of `process.cwd()` (#799 = #718, fixes #392)
- 4dc4ecd Bugfix: A `$ref` standing in for a whole `allOf`, `anyOf`, `oneOf` or `prefixItems` list compiles instead of crashing with "arr.forEach is not a function" (#888, #910)
- f1e45f6 Bugfix: A property, definition or other key named `hasOwnProperty` no longer crashes the compiler (#850)
- 0272727 Bugfix: `compileFiles()` imports an output written as `.d.mts` or `.d.cts` as `.mjs` or `.cjs`, and appends `.js` to an output path that has no TypeScript extension (#879)
- e382f51, 51768df Bugfix (CLI): A mistake in the arguments, options or schema prints as one `error:` line saying what to fix, instead of a stack trace. JSON and YAML syntax errors say where they are, and a `$ref` that leads nowhere which of several schemas it is in (#876, #882, #885, #910)
- e382f51 Bugfix (CLI): `--inferStringEnumKeysFromValues=false` turns the option off instead of on (#876)
- 51768df Bugfix (CLI): `--maxItems -1` is read as -1 instead of 1, and no longer swallows the next argument (#880)
- 44740f2 Bugfix (CLI): `--style.singleQuote false`, `--style.singleQuote=false` and `--no-style.singleQuote` all work instead of throwing "Invalid singleQuote value" (#766, re-host of #709 by @jackwalkerlabs, fixes #199)
- d08b326 Bugfix (CLI): A positional argument that competes with `-i`/`-o`, or a third positional, is a usage error instead of being taken as an input or output path — an unquoted `json2ts -i *.json` no longer compiles the second match over the third (#802 = #721, fixes #365, #505)
- af4a236 Bugfix: An (invalid) array-valued `dependencies` no longer crashes; internally, one keyword table replaces six hand-kept keyword lists (#775)

Performance (generated output unchanged by these):

- bd613a6, 1971a5a, e64f1e1, 483f0a0, 635d418, 24027f9, 3366c45, cb79bfe, 8ccaa9d, 3d17d5b Perf: the generator collects declarations in one walk and formats large output a batch of declarations at a time; named union members are rendered once; definitions, subschema keywords and `VERBOSE` are looked up once instead of per node; documents whose `$ref`s all point into themselves are dereferenced in-process; naming is faster when many schemas share a title; the normalizer walks the schema once per group of rules. On the repository's benchmark (`bench/`), measured on one machine against master before #807: the Azure deployment template compiles in 6.2 s instead of 8.5 s (−27 %) with peak memory 1.0 GB instead of 1.4 GB, FHIR in 1.5 s instead of 1.9 s; #803 above removes a further ~17 % on FHIR by not rendering the duplicates (#807, #811, #814, #815, #818, #820, #822, #787, #786, #785)
- c3321a5 Perf: `compile()` copies its input schema with a plain-data clone instead of lodash `cloneDeep`, which was quadratic in the number of schema nodes under bun: there, the AWS SAM schema (10 628 definitions) compiles in 1.7 s instead of 30.6 s and FHIR in 0.4 s instead of 0.8 s; under node (the CLI) the copy is slightly faster and nothing else moves. A caller's `Date`, `RegExp` or class instance inside the schema is still copied, a function still shared (#871)

Other:

- d45f052, 7c0bb05 Releases are published to npm from CI, with provenance, when a version bump lands on master; the merged commit is tagged `v<version>` and gets a GitHub release with this section as its notes (#794, #836)
- adc86c5, 26e1bd9, c984c3f Docs: README documents which JSON Schema drafts and post-draft-4 keywords are supported (#828, #120) and how to pass `$refOptions` to the CLI as dotted flags (#819, settles #632 by @ndopj; refs #631); `json2ts --help` says that with no output path results go to standard output (#863)
- 188cf89, 0d082c3, b59016f, 544e8d1 The repository's own tooling (install, scripts, tests, CI) moved from npm to bun; see CONTRIBUTING.md. The published package is still built for Node.js (#762, #763). `bun run test` (and so CI) runs eslint first, over every file under `src/` (#865, #868); bug reports and feature requests open from issue forms (#862)
- Internal, no output change: root definitions are named once in the normalizer (#837); `applySchemaTyping` folded into `typesOfSchema` (#821, drops `dist/src/applySchemaTyping.*`); the unused `REFERENCE` AST kind and `maybeStripDefault` removed (#824, #797); one-use helpers inlined (#823, #795, #864); the root schema and owned `anyOf`/`oneOf` lists are told apart without reading `[Parent]` (#849), and the linker phase and `[Parent]` are gone (#850)
- 96dddc3 The package is built and type-checked with TypeScript 7 (#867)
- 3a9affc CI compiles and type-checks a corpus of real-world schemas, and compares the generated types with the official JSON-Schema-Test-Suite (#861)
- 088a993, e0de5eb, bddc041, 8f7f668 Tests: a slice of the seed fuzzer runs in CI (#830), covers the crash classes fixed since 16.0.0 and fails on a case that becomes very slow (#872); the output for empty `anyOf`/`oneOf`/`allOf` is pinned (#817, test from #634 by @k-yle); regression tests for a root `$ref` whose target contains a nested `$ref` (#805, from #723), empty `enum` arrays (#765) and `strictIndexSignatures` with a single `patternProperty` (#779)

## 16.0.0

This release collects the fixes and small features merged since 15.0.4. Several of them correct types that were previously emitted wrong, so existing schemas may generate different output; hence the major version.

New:

- e3c7776 Feat: Support OpenAPI 3.0 `nullable: true`, including next to a `$ref`; such schemas now emit `T | null` (#755, fixes #410)
- ab31f41 Feat: Support draft-3 / Swagger 2 property-level `required: true`; such properties are now emitted as required (#756, fixes #440, #6)
- 111c187 Feat: Resolve draft-07 named-anchor `$ref`s (`"#name"` matching a sibling `$id: "#name"`) instead of crashing (#744, fixes #220)

May change emitted types for existing schemas:

- efceb64 Bugfix: Multiple `patternProperties` (or `patternProperties` with `additionalProperties: false`) are folded into one index signature typed as the union of their value types, instead of being dropped (#754, fixes #160, #315)
- b84b3da Bugfix: `allOf` members made up only of unsupported keywords (eg. `if`/`then`, `not`) no longer add a stray `{[k: string]: unknown}` to the intersection (#743, fixes #369)
- d8618e5 Bugfix: `properties`/`patternProperties` on a nested schema were dropped when combined with `oneOf`/`anyOf`/`allOf`; they are now intersected with the compound type (#708, fixes #630)
- 4eee0f1 Bugfix: `$ref`s to definitions with dotted names (eg. `#/definitions/v1.ManagedFieldsEntry`) were truncated at the first dot (`V1`); the full name is now used (`V1ManagedFieldsEntry`) (#705, fixes #645)
- 7a3dd8e Bugfix: Nested arrays with `minItems`/`maxItems` are capped by the cumulative product of their bounds against `maxItems`, falling back to an unbounded array instead of hanging or emitting enormous tuple unions (#703, fixes #690)
- 34a692c Bugfix: `type: null` (the JSON null value) is treated as `type: "null"` instead of as an untyped object (#702, fixes #667)
- 0f9d309 Bugfix: `unreachableDefinitions` now declares definitions even when `declareExternallyReferenced` is off (#706, fixes #652)
- 1900e1f Bugfix: With `inferStringEnumKeysFromValues`, a `const` is emitted as a literal type again rather than a single-member enum (#701, fixes #666)
- 606e359 Bugfix: A schema with an array `type` and `properties` (eg. `type: ['object', 'null']`) at the root or as an untitled definition compiled to `A & (A | null)`, making the non-object members unreachable; it now emits `A | null` (#753, supersedes #672)
- c73ea75 Bugfix: An empty schema inside `allOf` (eg. `allOf: [{$ref: '#/definitions/User'}, {}]`) collapsed the whole intersection to `unknown`; the empty member is now dropped and `User` is kept (#752, fixes #654)
- 9c50776 Bugfix: The `description` of an inline `items` schema is no longer dropped; it is added to the JSDoc of the array's declaration as an `Items: ...` paragraph (#751, fixes #660)

Fixes for crashes and output that did not compile:

- b25c768 Bugfix: A root-level `$ref` to a definition that is itself only a `$ref` no longer crashes with "Refs should have been resolved by the resolver!" (#741, fixes #740)
- b25c768 Bugfix: A root-level `$ref` to a definition that refers back to itself (directly or through `items`/`properties`) compiles instead of crashing with the same error (#741, fixes #132, #730). The referenced definition is still emitted as its own interface alongside the root type
- 107dd42 Bugfix: Index signatures from `patternProperties`/`additionalProperties` are widened to cover sibling named properties, so the interface typechecks (TS2411). Index signatures that already typechecked are emitted type-equivalent to before (#704, fixes #671)
- a2234d3 Bugfix: `inferStringEnumKeysFromValues` no longer produces invalid enum members for non-string, empty or digit-leading values (#694, fixes #657)
- 377c6a1 Bugfix: A named enum (`tsEnumNames`) in a position with no name no longer emits a nameless `enum` declaration; it degrades to a union of literals (#693, fixes #691)
- c44faed Bugfix: Generated type names can no longer start with a digit or collapse to an empty name (#698, fixes #640)
- 8d8a141 Bugfix: Recursive schemas that reach the generator without a name (a self-referencing `$ref` with a sibling keyword such as `description`, a recursive `oneOf` under `components/schemas`, an untitled recursive schema in another file) are given a generated type name instead of overflowing the stack. Schemas that compiled before are unchanged, except that an anonymous recursive union with a `{}`/`true` member now keeps its alias (same type, one extra `export type`) (#760, fixes #482, #614)

Other:

- bf06bbb Bugfix (CLI): Piping a schema on stdin no longer prints a `DEP0187` deprecation warning on Node 24 (#750)
- 3abde40 Perf: `compile()` no longer scans every definition once per parsed node; schemas with thousands of definitions compile much faster (schemastore's CloudFormation schema: ~54 s -> ~3 s). Generated output is unchanged (#759)
- b88891c Perf: Formatting large, mostly quote-free outputs is several times faster (prettier is told the output is a `.d.ts`, so it skips its JSX-detection scan); a caller's own `style.filepath` still wins. Generated output is unchanged (#758)
- 16c2e77 Bugfix (CLI): relative `$ref`s are resolved against each schema file's own directory rather than `process.cwd()`, so a schema passed by path from another directory finds its siblings; an explicit `--cwd` still wins (#742, fixes #324, #680)
- 9219636 Updated runtime dependencies: js-yaml 4 -> 5 (YAML files parse as before, #689), prettier ^3.9 (short unions that fit on one line are no longer wrapped; users on the existing `^3.2.5` range may already see this), @apidevtools/json-schema-ref-parser ^11.9 (#686)
- a5834aa Removed the `is-glob` dependency (#643)

## 15.0.4

- 18831cb Bugfix: Quote enum keys that contain special characters (#648)

## 15.0.1 - 15.0.3

- Dependency housekeeping, no change to generated output: removed mkdirp and an unused dependency, moved cli-color to devDependencies, switched CLI globbing to tinyglobby (#617, #618, #625, #639)

## 15.0.0

- 62cc052 Fixed bug where intersection schemas didn't generate complete types. Improved output readability for intersection types (#603)

## 14.1.0

- 3e2e1e9 Added `inferStringEnumKeysFromValues` option (#578)

## 14.0.5

- b7fee29 Added .yaml support for CLI (#598)

## 14.0.2

- 9ec0c70 Added .yaml support (#577)

## 14.0.1

- 2f29f19 Added `customName` option

## 14.0.0

- 967eb13 Require Node v16+

## 13.1.0

- f797848 Feat: Add support for `deprecated` keyword

## 13.0.1

- b13a6f2 Bugfix: Boolean CLI flags were not respected (#524)

## 13.0.0

- 05b0103 Bugfix: Parse boolean schemas as schemas, rather than as literals (#515)
- 8f973d1 Bugfix: Fix edge case where emitted names were corrupted when using `strictIndexSignature` (#423)

## 12.0.0

- b73e1c7 Bugfix: Parse enums as literals, rather than as schemas (#508)

## 11.0.0

This is a major release with lots of bugfixes, some of which may change emitted types.

- 2ca6e50 Bugfix: Fix crash that may happen when emitting types for cyclical schemas (#323, #376)
- 8fa728e Bugfix: Fix tests on Windows, make snapshot ordering consistent
- b78a616 Bugfix: Make `compile()` non-mutating (#370, #443)
- a89ffe1 Bugfix: Add maximum size heuristic for tuple types (#438)
- 6fbcbc8 Bugfix: Improve performance & stability issue caused by JSON serialization (#422)
- 7aa353d Feat: Add support for `$id` (#436)
- 59747b1 Feat: Add support for specifying a default for `additionalProperties` (#335)
- 966cca5 Cleanup: Drop support for Node 10


## 10.1.0

- ec78099 Feat: Add support for JSON Schema `const` and `$defs` keywords (#263)

## 10.0.0

Lots of bugfixes, some of which may be breaking changes.

- 4aabd23 Bugfix: Correctly generate intersection types when a schema combines multiple JSON Schema directives (eg. `properties` and `allOf`) (#157, #243, #256, #314)
- 3a45990 Bugfix: Referenced schemas are now correctly normalized, improving emitted type declarations for some kinds of referenced schemas with properies using `minItems` or `maxItems`
- 800c076 1ec105d Bugfix: Fix bugs where complex unions were partially emitted in some cases (#277, #320, #326, #327)
- 828cc05 Bugfix: Fixed an issue where enum names were sometimes incorrectly generated (#339)
- e038017 Bugfix: Fixed an issue where union member names and comments were incorrect or omitted in some cases (#329)
- 2b406f9 Bugfix: Fixed an issue where base types were not deduped before emission when using `extends` (#322)
- 47036f5 ba4aa65 Perf: Significant performance improvements

## 9.1.0

- d88a514 Bugfix: Improve deduping logic for `anyOf` (#273)
- 8f3f101 Bugfix: Multiple fixes for CLI
- d0ad44b Perf: Improve normalizer performance (#286)

## 9.0.0

This release brings improved typesafety, thorough testing of all supported NodeJS version and operating systems on CI, and bugfixes.

- 105d239 Feat: Emit `unknown` instead of `any` by default
- 8f0b1bc Feat: Add `unknownAny` CLI option (#281)
- 375dfd2 Bugfix: Fix generated type names to increment counters, instead of appending when we're unable to infer a type's name
- 7f52f98 Drop support for NodeJS <10

## 8.2.0

- a0257d8 Feat: Add support for directories and globs as inputs (#238)

## 8.1.0

- 1d24618 Feat: Add `ignoreMinAndMaxItems` CLI option, defaulting to false (#274)

## 8.0.0

- e144890 Bugfix: Improve generated output when mixing nulls and unions (#261)

## 7.1.0

- ddbd627 Feat: Add `strictIndexSignatures` CLI option, defaulting to false (#252)

## 7.0.0

- b9c4bcb Feat: Add support for `additionalItems` for tuple types
- c5f4f03 Feat: Add support for `minItems` and `maxItems`

## 6.1.0

- 57f759f Feat: Add `@tslint` directive to disable linting for generated files by default (#192)

## 6.0.0

- b7737b7 Bugfix: Improve generated type & interface names to take input casing into account (#159)

## 5.7.0

- f1f4030 Feat: Add `tsType` schema extension to allow custom TypeScript types (#168)
- 8599262 Feat: Add support for passing custom options when resolving `$ref`s (#180)
- 25ef03b Feat: Improve error output for certain kinds of errors (#188)

## 5.6.0

- 923dbfc Feat: Add declarations for tuple types (#184)

## 5.4.0

- fc8540f Feat: Add partial support for `patternProperties`
- 9167902 Feat: Add declarations for enums referenced by arrays (#146)

## 5.3.0

- 83e4a29 Feat: Add support for passing options in CLI

## 5.2.0

- 9187237 Feat: Add support for generating typings from `definitions` that are not directly referenced by a schema (#133)
- 7d864b9 Feat: Add support for generating typings from `patternProperties` (#124)

## 5.0.0

- f59a837 Feat: Use [Prettier](prettier.io) for code formatting (#118)
- 43484fc Debug: Use [Ava Snapshot testing](https://github.com/avajs/ava#snapshot-testing) for testing output (#45)
