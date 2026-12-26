# Changelog

What changed in each version of [json-schema-to-typescript](README.md), newest first. Before you upgrade to a new major version, such as 16 to 17, read its section: your generated types may change.

This lists the changes that matter to users. For everything, see the [commit log](https://github.com/bcherny/json-schema-to-typescript/commits).

## 18.0.0 (not released yet)

Being prepared on [this pull request](https://github.com/bcherny/json-schema-to-typescript/pull/929).

Version 18 names types so that editing a schema doesn't rename unrelated ones, reports mistakes that used to be ignored, and is a much smaller install. Your output will change.

To upgrade:

1. If you use the `$refOptions`, `format` or `style` option, or Lodash or Prettier in your own project, read "The package" below.
2. Run your build, and fix the schemas, flags and options that it now reports. See "New errors" and "The command line".
3. Delete the old output, generate it again and read the diff.
4. Fix imports of types that were renamed. See "Type names".

### Breaking: the command line

- **A glob keeps your folders.** Each output goes to the same folder as its schema, below the part of the glob before its first wildcard. Before, all of them went straight into the output folder. Delete the old output, run the command again, and update imports of the files that moved ([#360](https://github.com/bcherny/json-schema-to-typescript/issues/360), [#922](https://github.com/bcherny/json-schema-to-typescript/issues/922)):

  ```sh
  json2ts -i 'schemas/**/*.json' -o out
  # schemas/v2/address.json
  #   before: out/address.d.ts
  #   after:  out/v2/address.d.ts
  ```

- **An unknown flag is an error.** Before, a misspelled flag such as `--unknown-any` was ignored. The error names the flag: remove it, or find the right spelling with `json2ts --help` ([#906](https://github.com/bcherny/json-schema-to-typescript/issues/906) by @chessing234, [#922](https://github.com/bcherny/json-schema-to-typescript/issues/922)).

### Breaking: new errors

- **An invalid `type` or `properties` is an error.** A typo such as `"type": "strng"` silently gave a type that accepts any object. The error names the value, its key and the file. Fix the value: `type` takes `array`, `boolean`, `integer`, `null`, `number`, `object`, `string` or a list of these, and `properties` takes an object ([#471](https://github.com/bcherny/json-schema-to-typescript/issues/471), [#893](https://github.com/bcherny/json-schema-to-typescript/issues/893) by @rishilifts, [#904](https://github.com/bcherny/json-schema-to-typescript/issues/904) by @chessing234, [#928](https://github.com/bcherny/json-schema-to-typescript/issues/928)).
- **A malformed `description`, `enum` or `tsEnumNames` is always an error,** not only where it used to crash. Definitions that nothing uses are only checked with `unreachableDefinitions`, `--imports` or `compileFiles()` ([#928](https://github.com/bcherny/json-schema-to-typescript/issues/928)).
- **A `$ref` in place of a whole `properties`, `patternProperties` or `required` is an error if it can't be followed,** as `$ref`s elsewhere are. With `$refOptions.resolve.external` off, `"properties": {"$ref": "address.json#/properties"}` gave a property called `$ref`. Turn the option on, or copy what the `$ref` leads to into the schema ([#952](https://github.com/bcherny/json-schema-to-typescript/issues/952)).
- **A malformed `tsEnumNames` or `deprecated` throws `UserError`** instead of `ValidationError`. The package exports both, and the `message` of both now says what is wrong ([#928](https://github.com/bcherny/json-schema-to-typescript/issues/928)).

### Breaking: the package

- **Lodash is no longer installed with it,** which saves 2.2 MB. If your own code imports `lodash` but `package.json` doesn't list it, run `npm install lodash` ([#932](https://github.com/bcherny/json-schema-to-typescript/issues/932)).
- **The `cwd` option must be a string.** `null` and a repeated `--cwd` used to be turned into a path that doesn't exist. Pass one path, or leave it out ([#932](https://github.com/bcherny/json-schema-to-typescript/issues/932)).
- **json-schema-ref-parser is no longer installed with it.** We now read files and follow `$ref`s ourselves, which fixes the bugs below. If you use `$refOptions` ([#947](https://github.com/bcherny/json-schema-to-typescript/issues/947)):
  - `resolve`, `parse`, `dereference.circular`, `dereference.externalReferenceResolution` and `dereference.maxDepth` work as before. See [the options](https://github.com/bcherny/json-schema-to-typescript/blob/master/README.md#refs-to-other-files).
  - The others are gone, and are an error: `continueOnError`, and `cloneReferences`, `excludedPathMatcher`, `mergeKeys`, `onCircular` and `preservedProperties` in `dereference`. Remove them.
  - So are `encoding` and `allowEmpty` of the built-in parsers in `parse`. Files are read as UTF-8, and an empty one is `undefined`.
  - Your own `read` and `parse` functions return a value or a promise. They no longer get a callback. A file has a `url`, `extension` and `data`, and no longer `hash`, `reference` or `baseUrl`. The `url` of a local file is always its path, also for a `$ref` that starts with `file://`.
  - A `$ref` that can't be followed throws `UserError`, with another message, and not one of the parser's own errors.

- **Prettier is no longer installed with it.** We lay out the output ourselves, and it looks the same. That saves about 10 MB. Large schemas compile up to twice as fast with less memory, and `compile()` now gives its full layout in browsers and on edge runtimes too ([#189](https://github.com/bcherny/json-schema-to-typescript/issues/189), [#684](https://github.com/bcherny/json-schema-to-typescript/issues/684), [#954](https://github.com/bcherny/json-schema-to-typescript/pull/954)):
  - If you run Prettier yourself and `package.json` doesn't list it, run `npm install --save-dev prettier`.
  - The `format` option is gone. Remove `format: false` and `--no-format`: the output is always laid out, about as fast as it was without formatting.
  - `style` takes the [Prettier options](https://prettier.io/docs/options) that affect types: `bracketSpacing`, `endOfLine`, `objectWrap`, `printWidth`, `quoteProps`, `semi`, `singleQuote`, `tabWidth`, `trailingComma` and `useTabs`. Others, such as `plugins`, have no effect.
  - The command line follows your Prettier config if Prettier is installed next to the output or where you run the command. If not, install it there, or use flags such as `--style.singleQuote`.
  - Your own code in `tsType`, `formatTypes` and `bannerComment` is printed as you wrote it, and mistakes in it are no longer an error here. TypeScript reports them instead. To format it, run Prettier on the output:

    ```sh
    json2ts -i foo.json -o foo.d.ts && prettier --write foo.d.ts
    ```

### Breaking: type names

Names used to depend on the order in which types are found, so a new property could swap `Address` and `Address1`. A type is now named after its place in the schema, and an edit elsewhere rarely renames it. See [Type names](https://github.com/bcherny/json-schema-to-typescript/blob/master/README.md#type-names) for the rules ([#935](https://github.com/bcherny/json-schema-to-typescript/issues/935)).

- **Different types with the same title are named after their places,** not numbered. Definitions keep their names. Fix the imports that TypeScript complains about. If you had both `Address` and `Address1`, also check the imports of `Address`: it can now be the other type. To choose names yourself, give the schemas different titles or set [`customName`](https://github.com/bcherny/json-schema-to-typescript/blob/master/README.md#options):

  ```ts
  // {"home": {"title": "Address", …}, "server": {"title": "Address", …}}
  {home?: Address; server?: Address1}           // before
  {home?: HomeAddress; server?: ServerAddress}  // after
  ```

- **Identical schemas with the same title share one type.** Before, a different description was enough to get a copy such as `Point1`. The descriptions are now on the properties. Import `Point` instead. [Renovate's schema](https://docs.renovatebot.com/renovate-schema.json) gave 110 copies of one type, and now gives none ([#510](https://github.com/bcherny/json-schema-to-typescript/issues/510)).
- **The title of a plain type is a comment.** This covers `string`, `number`, `string | null`, `string[]` and the like. If you import such a type, move its schema to `definitions`, where it keeps its name ([#373](https://github.com/bcherny/json-schema-to-typescript/issues/373)):

  ```ts
  // {"surname": {"type": "string", "title": "Family name"}}
  surname?: FamilyName               // before, with `export type FamilyName = string`
  /** Family name */ surname?: string // after
  ```

- **Titles in any script are names.** `{"title": "住所"}` gives `住所`, not `NoName`. Accented Latin letters still become plain ones: `Café` gives `Cafe` ([#279](https://github.com/bcherny/json-schema-to-typescript/issues/279), [#891](https://github.com/bcherny/json-schema-to-typescript/issues/891) by @Premdakshin-NAVA).
- **`compileFromFile()` uses the whole file name,** except its extension, as the command line does. `user.v1.json` gives `UserV1`, not `User` ([#898](https://github.com/bcherny/json-schema-to-typescript/issues/898) by @chessing234).
- **A definition with `allOf`, `anyOf` or `oneOf` next to other keywords names the whole type.** Before, the name could go to one part of it. If it also has `tsEnumNames`, the enum gets a name such as `SizeEnum`, and `Size` is the whole type. Use `SizeEnum.Small` where you used `Size.Small` ([#894](https://github.com/bcherny/json-schema-to-typescript/issues/894) by @ramikg):

  ```ts
  // "Dog": {"allOf": [{"$ref": "#/definitions/Animal"}], "properties": {"barks": …}}
  // compiled with unreachableDefinitions, and used by nothing
  interface Dog {barks?: boolean}       // before
  type Dog = Animal & {barks?: boolean} // after
  ```

### Breaking: types that change

- **`patternProperties` only apply to the keys that match.** Before, a pattern's type was for every key, and with `additionalProperties: true` it was left out. Your project needs TypeScript 4.4 or later to read these types ([#518](https://github.com/bcherny/json-schema-to-typescript/issues/518)):

  ```ts
  // {"properties": {"name": {"type": "string"}}, "patternProperties": {"^x-": {"type": "number"}}}
  {name?: string; [k: string]: number | string | undefined}          // before
  {name?: string; [k: `x-${string}`]: number; [k: string]: unknown}  // after
  ```

  - A pattern that lists its keys, such as `^(get|put)$`, gives properties: `get?: Operation; put?: Operation`.
  - Other keys are `unknown` if the schema doesn't say what they are. For an error on them, add `"additionalProperties": false`.
  - A pattern that TypeScript can't express, such as `^[a-z]+$`, still applies to more keys than it should, and a comment still names it.

- **`{"additionalProperties": true}` with nothing else is `unknown`,** not an object: [the specification](https://json-schema.org/draft-07/json-schema-validation#rfc.section.6.5.6) lets it be anything. For an object, add `"type": "object"`.
- **`$ref`s follow the `$id` around them,** as [the specification](https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.1) says. In a definition with an `$id` (or draft 4's `id`), `"$ref": "#"` is that definition and not the whole document. And a `$ref` to the `$id` of the file it is in leads to that file, not to one next to it with that name. If a type refers to itself where it didn't before, remove the `$id`, or use a `title` if you only want a name ([#947](https://github.com/bcherny/json-schema-to-typescript/issues/947)).
- **`ignoreMinAndMaxItems` no longer rejects short tuples.** JSON Schema allows `[]` and `["a"]` for this [tuple](https://json-schema.org/draft-07/json-schema-validation#rfc.section.6.4.1), but with this option the type didn't. If your code now fails to compile, check the item before you use it (`if (x[1] !== undefined)`), or add `minItems: 2` to the schema to get the old type back ([#926](https://github.com/bcherny/json-schema-to-typescript/issues/926)):

  ```ts
  // {"items": [{"type": "string"}, {"type": "number"}]}
  type Before = [string, number, ...unknown[]]
  type After = [] | [string] | [string, number, ...unknown[]]
  ```

- **`declareExternallyReferenced: false` leaves out only types from other files.** It left out almost every type, even ones from the same file, so the output referred to names that nothing declared. If you set this option ([#311](https://github.com/bcherny/json-schema-to-typescript/issues/311), [#930](https://github.com/bcherny/json-schema-to-typescript/issues/930)):
  - Types from the same file are now declared. If you declared or imported them yourself, for example in `bannerComment`, remove those lines.
  - Enums from other files are no longer declared. Import them, as you do with the other types from those files. If nothing in the other file uses the type, compile that file with `unreachableDefinitions: true`, or its output won't have the type.
  - A type from another file is declared if compiling that file never gives a type of that name. That is so for schemas in OpenAPI's `components.schemas`, and for one that is called `HomeAddress` there because the file has two with the title `Address`.

- **Very long tuples have optional items.** Listing every length of a tuple could take megabytes, as for 30 tuples of 30 numbers. A tuple that would repeat more than about 100,000 characters is now one type, `[A?, B?, ...unknown[]]` ([#929](https://github.com/bcherny/json-schema-to-typescript/issues/929)).

- **`const` values keep their exact type.** A `const` allows one value, but keys in it such as `$ref` or `extends` were read as part of the schema ([#873](https://github.com/bcherny/json-schema-to-typescript/issues/873) by @lprnmns, [#934](https://github.com/bcherny/json-schema-to-typescript/issues/934)):

  ```ts
  // {"const": {"$ref": "#/$defs/Name"}}
  Name                    // before: the type that it seems to refer to
  {$ref: "#/$defs/Name"}  // after
  ```

- **Schemas under other keys, as in OpenAPI's `components.schemas`, get no made-up properties.** One with a property called `properties` could also get a `required` and an `additionalProperties` that it doesn't have ([#934](https://github.com/bcherny/json-schema-to-typescript/issues/934)).
- **`unknownAny: false` no longer rejects valid data.** For a property without a type, next to `additionalProperties` with one, the index signature now allows any value too. TypeScript checks every property against it ([#933](https://github.com/bcherny/json-schema-to-typescript/issues/933)):

  ```ts
  // {"properties": {"a": {}}, "additionalProperties": {"type": "boolean"}}
  {a?: any; [k: string]: boolean} // before: {a: 1} is an error
  {a?: any; [k: string]: any}     // after
  ```

- **`extends` with a single schema** (`"extends": {…}`) **treats it like any other schema.** Its arrays with `minItems` and `maxItems` become tuples. And if it has no properties and says `"additionalProperties": false`, only `{}` fits the type that extends it, as the schema says. That was ignored before ([#934](https://github.com/bcherny/json-schema-to-typescript/issues/934), [#937](https://github.com/bcherny/json-schema-to-typescript/issues/937), [#940](https://github.com/bcherny/json-schema-to-typescript/issues/940)).
- **A type without a name keeps what it [`extends`](https://datatracker.ietf.org/doc/html/draft-zyp-json-schema-03#section-5.26).** Before, it lost the other schema's properties ([#935](https://github.com/bcherny/json-schema-to-typescript/issues/935)):

  ```ts
  // {"pet": {"extends": {"$ref": "#/definitions/Animal"}, "properties": {"barks": …}}}
  pet?: {barks?: boolean}          // before
  pet?: Animal & {barks?: boolean} // after
  ```

- **[`$dynamicRef`](https://json-schema.org/draft/2020-12/json-schema-core#dynamic-ref) and [`$recursiveRef`](https://json-schema.org/draft/2019-09/json-schema-core#recursive-ref) have a type** where there is only one that they can lead to. They were `unknown` ([#947](https://github.com/bcherny/json-schema-to-typescript/issues/947)).
- **`@minItems` and `@maxItems` comments are left out where the type already shows them,** as in `[string, string]`. Only comments change ([#536](https://github.com/bcherny/json-schema-to-typescript/issues/536), [#936](https://github.com/bcherny/json-schema-to-typescript/issues/936)).

- **`propertyNames` with an `enum` or a `const` lists the keys.** They used to be ignored ([#337](https://github.com/bcherny/json-schema-to-typescript/issues/337), thanks to @chessing234 for [#905](https://github.com/bcherny/json-schema-to-typescript/pull/905)).

  ```jsonc
  {"type": "object", "propertyNames": {"enum": ["monday", "tuesday"]}, "additionalProperties": {"type": "number"}}
  ```

  ```diff
  - {[k: string]: number}
  + {monday?: number; tuesday?: number}
  ```

- **`unevaluatedItems` closes a tuple, or types the rest of it,** as `additionalItems` does. `{"prefixItems": [{"type": "string"}], "minItems": 1, "unevaluatedItems": false}` is `[string]`, and was `[string, ...unknown[]]` ([#957](https://github.com/bcherny/json-schema-to-typescript/issues/957)).

- **`if`, `then` and `else` are part of the type.** They [apply a schema on a condition](https://json-schema.org/understanding-json-schema/reference/conditionals#ifthenelse), and used to be ignored ([#426](https://github.com/bcherny/json-schema-to-typescript/issues/426)). A condition on a property's value becomes a union, so check that property before you use the others:

  ```ts
  // {
  //   "properties": {"kind": {"enum": ["circle", "dot"]}},
  //   "required": ["kind"],
  //   "if": {"properties": {"kind": {"const": "circle"}}},
  //   "then": {"properties": {"radius": {"type": "number"}}, "required": ["radius"]}
  // }
  {kind: "circle" | "dot"}                                                      // before
  ({kind: "circle"; radius: number} | {kind: "dot"}) & {kind: "circle" | "dot"} // after
  ```

  - This needs the property's values in the schema, as an `enum`, a `const` or a `boolean`.
  - For any other condition, the type is `then | else`. If only one of them is there, its new properties become optional ones of the whole type, also when the condition doesn't hold. If that rejects your data, list the values with an `enum`.
  - An `interface` can't extend a union. Use `type Mine = Shape & {…}` instead.

- **`dependentRequired`, and `dependencies` that are lists, are part of the type.** They used to be ignored ([#169](https://github.com/bcherny/json-schema-to-typescript/issues/169)). The type is a union, so an `interface` can no longer extend it. Use `type Mine = Payment & {…}` instead:

  ```ts
  // {"title": "Payment", "properties": {"card": …, "address": …}, "dependentRequired": {"card": ["address"]}}
  interface Payment {card?: number; address?: string}                                    // before
  type Payment = ({card?: never} | {address: string}) & {card?: number; address?: string} // after
  ```

### Not breaking

- **A `$ref` can lead to a name.** Schemas with these failed with "Failed to resolve $ref" ([#947](https://github.com/bcherny/json-schema-to-typescript/issues/947)):

  ```js
  {"$ref": "#address"}                          // an "$anchor": "address", also in another file
  {"$ref": "https://example.com/address.json"}  // an "$id" in the same file, as bundlers write it
  ```

- **`unevaluatedProperties` next to a `$ref` and an `allOf` no longer rejects every property.** The type was `User & Dated & {[k: string]: never}`, which only `{}` fits, and is now `User & Dated`. The official [Arazzo](https://spec.openapis.org/arazzo/latest.html) schema has this ([#956](https://github.com/bcherny/json-schema-to-typescript/issues/956)).

- **A relative `$ref` can lead to a URL next to the schema's `$id`,** as [the specification](https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.1) says. The official [2019-09 and 2020-12 metaschemas](https://json-schema.org/draft/2020-12/schema) need this. We still look for a file first, and download only if there is none. A `$ref` to a URL that a local schema has as its `$id` now leads to that schema. To switch downloads off, use `$refOptions: {resolve: {http: false}}` ([#955](https://github.com/bcherny/json-schema-to-typescript/issues/955)).

- **`deprecated` can be a text,** such as `"Use port instead"`, which is printed after `@deprecated`. Schemas with one were rejected, including some that nx and wrangler publish ([#928](https://github.com/bcherny/json-schema-to-typescript/issues/928)).

## Unreleased

- **A schema can have both `definitions` and `$defs`.** JSON Schema 2019-09 renamed `definitions` to [`$defs`](https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.4). A schema that had both failed with an error, unless they were identical. Now both are used, and a name they define differently becomes two types ([#925](https://github.com/bcherny/json-schema-to-typescript/issues/925)).
- **A schema can have both `id` and `$id`.** JSON Schema draft 6 [replaced `id` with `$id`](https://json-schema.org/draft-06/json-schema-release-notes). A schema where the two differed failed with an error. Now the type is named after `$id` ([#944](https://github.com/bcherny/json-schema-to-typescript/issues/944)).

## 17.0.2

Better comments in the generated code. The types stay the same.

- **Deprecated type aliases keep their `@deprecated` tag.** Before, `{"type": "string", "deprecated": true}` in `definitions` lost it, and got an empty comment if it had no description. The tag now comes after the description, so editors show the description again instead of taking it for the reason ([#897](https://github.com/bcherny/json-schema-to-typescript/issues/897) by @chessing234, [#914](https://github.com/bcherny/json-schema-to-typescript/issues/914)).
- **Comments no longer mention `undefined`.** Types from `patternProperties` could say that they were "referenced by `undefined`", if the type they are in has no name ([#161](https://github.com/bcherny/json-schema-to-typescript/issues/161), [#841](https://github.com/bcherny/json-schema-to-typescript/issues/841) by @terminalchai, [#936](https://github.com/bcherny/json-schema-to-typescript/issues/936)).

## 17.0.1

Bug fixes. The types generated for schemas that already compiled stay the same.

- **Two schemas can't overwrite each other's output.** A glob writes every file straight into the output folder, so `schemas/a.json` and `schemas/v2/a.json` both went to `out/a.d.ts`, and one was lost without a word. The command line now stops with an error that names both files. If you see it, a type was already missing from your output. Rename one of them, or pass the folder instead, which keeps its subfolders. The folder must hold only schemas ([#917](https://github.com/bcherny/json-schema-to-typescript/issues/917)):

  ```sh
  json2ts -i 'schemas/**/*.json' -o out   # before: a glob
  json2ts -i schemas -o out               # after: the folder
  ```

- **Large schemas compile faster.** The largest one we test takes about 19% less time ([#916](https://github.com/bcherny/json-schema-to-typescript/issues/916)).
- **`false` works in `--$refOptions` flags.** `'--$refOptions.resolve.external=false'` had no effect ([#923](https://github.com/bcherny/json-schema-to-typescript/issues/923)).
- **`--imports` works with folders that start with a dot.** A type in `.internal/b.ts` was imported from `".internal/b.js"`, which TypeScript can't find, instead of `"./.internal/b.js"` ([#923](https://github.com/bcherny/json-schema-to-typescript/issues/923)).
- **Types load without errors in more projects.** Importing the package with `module: node16` and without `skipLibCheck` failed with TypeScript error TS1541, inside the package's own types ([#551](https://github.com/bcherny/json-schema-to-typescript/issues/551), [#918](https://github.com/bcherny/json-schema-to-typescript/issues/918)).
- **`format: false` no longer loads Prettier.** `compile()` now runs where Prettier can't load, such as Cloudflare Workers ([#679](https://github.com/bcherny/json-schema-to-typescript/issues/679), [#697](https://github.com/bcherny/json-schema-to-typescript/issues/697) by @Zelys-DFKH, [#918](https://github.com/bcherny/json-schema-to-typescript/issues/918)).
- **Debug output is labeled.** With `VERBOSE=1`, lines start with the step they come from, as in `debug parser`, instead of `undefined undefined`. They are colored only in a terminal ([#444](https://github.com/bcherny/json-schema-to-typescript/issues/444), [#736](https://github.com/bcherny/json-schema-to-typescript/issues/736) by @Neal006, [#918](https://github.com/bcherny/json-schema-to-typescript/issues/918)).
- **Malformed schemas get a clear error.** A `description` that isn't a string, or an `enum` or `tsEnumNames` that isn't an array, crashed with an error like `comment.split is not a function`. The error now says what is wrong: `description must be a string, but it is the number 12 (at key "age")` ([#902](https://github.com/bcherny/json-schema-to-typescript/issues/902) and [#903](https://github.com/bcherny/json-schema-to-typescript/issues/903) by @chessing234, [#920](https://github.com/bcherny/json-schema-to-typescript/issues/920)).
- **`*/` in a schema no longer breaks the output.** A `patternProperties` pattern such as `^a*/b*/c$` ended the comment it was quoted in, so compiling failed or gave invalid TypeScript ([#924](https://github.com/bcherny/json-schema-to-typescript/issues/924)).

## 17.0.0

Version 17 generates more accurate types, so your output will change. It also needs Node.js 22.19 or later.

To upgrade:

1. Update Node.js. If you can't yet, stay on 16: `npm install json-schema-to-typescript@16`.
2. Regenerate your types and read the diff. "Types that change" below explains the common differences.
3. Fix imports of generated types that were renamed. Most are numbered copies such as `Address1`, which are now gone.

No option brings back the old types.

### Breaking: requirements and new errors

- **Node.js 22.19 or later is required.** Version 16 is the last to run on Node.js 16, 18 and 20. The new minimum comes from upgrading [$RefParser](https://github.com/APIDevTools/json-schema-ref-parser), which resolves `$ref`s, from 11.9 to 16.0 ([#842](https://github.com/bcherny/json-schema-to-typescript/issues/842), [#890](https://github.com/bcherny/json-schema-to-typescript/issues/890)).
- **`$ref`s to your own network are refused.** This covers HTTP URLs on localhost, private networks (`127.*`, `10.*`, `192.168.*`), internal hosts (`*.internal`, `*.local`) and internal ports (8080, 8443, 5432 and others). If you trust your schemas, allow them with `$refOptions: {resolve: {http: {safeUrlResolver: false}}}` ([#842](https://github.com/bcherny/json-schema-to-typescript/issues/842), [#890](https://github.com/bcherny/json-schema-to-typescript/issues/890)).
- **A `$ref` must lead to a schema.** If it leads to an empty file, `null`, a string, a number or a list, you get an error that names the `$ref`, the file and what was found. Before, this crashed or printed the value as a type. A `$ref` to a list still works where a list belongs, as in `enum: {$ref: …}` ([#877](https://github.com/bcherny/json-schema-to-typescript/issues/877), [#883](https://github.com/bcherny/json-schema-to-typescript/issues/883), [#886](https://github.com/bcherny/json-schema-to-typescript/issues/886), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- **The input must be a schema:** an object or a boolean. In a directory or glob, the CLI skips files that hold a list, with a warning ([#877](https://github.com/bcherny/json-schema-to-typescript/issues/877), [#883](https://github.com/bcherny/json-schema-to-typescript/issues/883), [#886](https://github.com/bcherny/json-schema-to-typescript/issues/886), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- **`allOf`, `anyOf`, `oneOf` and `prefixItems` must be lists.** `null`, `false` and other values used to be ignored ([#888](https://github.com/bcherny/json-schema-to-typescript/issues/888)).
- **Names in `tsEnumNames` must be different from each other** ([#875](https://github.com/bcherny/json-schema-to-typescript/issues/875)).
- **The `maxItems` option must be a number.** Strings, `true` and `null` used to be accepted ([#880](https://github.com/bcherny/json-schema-to-typescript/issues/880)).
- **Invalid options, and schema files with invalid JSON or YAML, throw `UserError`,** which the package exports, instead of `TypeError` or `RangeError` ([#880](https://github.com/bcherny/json-schema-to-typescript/issues/880), [#885](https://github.com/bcherny/json-schema-to-typescript/issues/885)).
- **YAML files** can use at most about 5,000 merges (`<<: *alias`), and merging a list of anything but mappings is an error, as in version 15 ([#866](https://github.com/bcherny/json-schema-to-typescript/issues/866)).

### Breaking: types that change

#### `$ref` with other keywords next to it

**A description next to a `$ref` no longer creates a copy of the type.** This is the change you are most likely to notice. Replace imports of the numbered copies with the original type.

```json
{
  "home": {"$ref": "#/definitions/address", "description": "Home"},
  "work": {"$ref": "#/definitions/address", "description": "Work"}
}
```

```ts
// before: two identical types, Address and Address1
home?: Address;
work?: Address1;

// after: one type, and the descriptions move to the properties
/**
 * Home
 */
home?: Address;
/**
 * Work
 */
work?: Address;
```

The same goes for `title`, `default`, `examples`, `deprecated`, `readOnly` and custom keywords. A `title` next to a `$ref` no longer names a type. Numbered names that remain may get a different number. For one large schema (FHIR), the output went from 5,153 declarations to 679. Also, a `default` next to `allOf` no longer adds `& string` or `& number`, and an `anyOf` or `allOf` with one member that accepts anything keeps that member's name ([#803](https://github.com/bcherny/json-schema-to-typescript/issues/803), replaces [#683](https://github.com/bcherny/json-schema-to-typescript/issues/683) by @LudaThomas; fixes [#193](https://github.com/bcherny/json-schema-to-typescript/issues/193), [#334](https://github.com/bcherny/json-schema-to-typescript/issues/334), [#363](https://github.com/bcherny/json-schema-to-typescript/issues/363), [#472](https://github.com/bcherny/json-schema-to-typescript/issues/472)).

**Keywords that extend a `$ref` are now added to it.** They used to replace parts of it. This is what the spec says since draft 2019-09.

```json
{"$ref": "#/definitions/person", "properties": {"age": {"type": "number"}}}
```

```ts
// before: a copy of Person that lost its other properties
{age?: number}

// after
Person & {age?: number; [k: string]: unknown}
```

This applies to `properties`, `patternProperties`, `required`, `items`, `prefixItems`, `anyOf`, `allOf` and `oneOf`. Keywords that adjust the type (`type`, `enum`, `const`, `additionalProperties`, `minItems`, `maxItems`, `format`, `tsType`) are still merged into a copy ([#840](https://github.com/bcherny/json-schema-to-typescript/issues/840), fixes [#613](https://github.com/bcherny/json-schema-to-typescript/issues/613)). When both sides have the same keyword and it holds an object, the two are now combined, so a few types gain members ([#842](https://github.com/bcherny/json-schema-to-typescript/issues/842), [#890](https://github.com/bcherny/json-schema-to-typescript/issues/890)).

Also:

- A type under `definitions` or `$defs` in another file keeps its name when you `$ref` that whole file. It used to be written out at each use ([#808](https://github.com/bcherny/json-schema-to-typescript/issues/808), [#724](https://github.com/bcherny/json-schema-to-typescript/issues/724), fixes [#143](https://github.com/bcherny/json-schema-to-typescript/issues/143)).
- A `$ref` next to `tsType` no longer produces `export type X = X` and a renamed `X1` ([#767](https://github.com/bcherny/json-schema-to-typescript/issues/767), from [#712](https://github.com/bcherny/json-schema-to-typescript/issues/712), fixes [#466](https://github.com/bcherny/json-schema-to-typescript/issues/466)).
- In a file reached through a `$ref`, `nullable: true` next to a `$ref` makes that property `X | null`, as in the main file. It no longer changes `X` itself and adds a copy, `X1` ([#776](https://github.com/bcherny/json-schema-to-typescript/issues/776), [#777](https://github.com/bcherny/json-schema-to-typescript/issues/777), follow-up to [#755](https://github.com/bcherny/json-schema-to-typescript/issues/755)).

#### `unknown` instead of an object

**A schema that doesn't say what type it is becomes `unknown`.** It used to become an object type, which wrongly rejected strings, numbers and arrays. Check the type of the value before you use it.

```json
{"description": "Any HTML"}
```

```ts
// before
{[k: string]: unknown}

// after
unknown
```

This applies to schemas with only:

- descriptions and other notes (`title`, `$comment`, `readOnly`, `examples`), limits (`pattern`, `format`, `minimum`, `maxLength`), `nullable`, `$id` or custom keywords. An empty root schema counts too. A root or titled `anyOf`, `oneOf` or `allOf` that comes out as `unknown` keeps its name and comment, where the file used to be empty ([#791](https://github.com/bcherny/json-schema-to-typescript/issues/791), [#707](https://github.com/bcherny/json-schema-to-typescript/issues/707), [#806](https://github.com/bcherny/json-schema-to-typescript/issues/806); fixes [#432](https://github.com/bcherny/json-schema-to-typescript/issues/432), [#654](https://github.com/bcherny/json-schema-to-typescript/issues/654), [#176](https://github.com/bcherny/json-schema-to-typescript/issues/176))
- `not`, `if`/`then`/`else` or `dependencies`, which this tool doesn't support. They no longer add anything to an `allOf` either ([#843](https://github.com/bcherny/json-schema-to-typescript/issues/843))
- `definitions` or `$defs`, at the root of a file: `export type Foo = unknown` replaces `export interface Foo {[k: string]: unknown}`. A root `$ref` to a schema without a type does the same ([#839](https://github.com/bcherny/json-schema-to-typescript/issues/839))

#### Required properties

**A list of alternatives such as "email or phone is required" now works.**

```json
{
  "type": "object",
  "properties": {"email": {"type": "string"}, "phone": {"type": "string"}},
  "additionalProperties": false,
  "anyOf": [{"required": ["email"]}, {"required": ["phone"]}]
}
```

```ts
// before
{[k: string]: unknown} & {email?: string; phone?: string}

// after
({email: string} | {phone: string}) & {email?: string; phone?: string}
```

It works in `anyOf`, `oneOf` and `allOf`. A `required` next to one of them also counts when a member declares the property, which adds `& {key: T}` ([#784](https://github.com/bcherny/json-schema-to-typescript/issues/784), [#788](https://github.com/bcherny/json-schema-to-typescript/issues/788); fixes [#567](https://github.com/bcherny/json-schema-to-typescript/issues/567), [#513](https://github.com/bcherny/json-schema-to-typescript/issues/513), [#381](https://github.com/bcherny/json-schema-to-typescript/issues/381), [#395](https://github.com/bcherny/json-schema-to-typescript/issues/395)). In nested lists, the types of the required properties are found further up instead of being `unknown` ([#844](https://github.com/bcherny/json-schema-to-typescript/issues/844), follow-up to [#784](https://github.com/bcherny/json-schema-to-typescript/issues/784) and [#810](https://github.com/bcherny/json-schema-to-typescript/issues/810)).

- **A required property that isn't in `properties` is no longer dropped.** With `required: ["a", "b"]` and only `a` declared, you now also get `b: unknown`, or the type from `patternProperties` or `additionalProperties` if one applies ([#810](https://github.com/bcherny/json-schema-to-typescript/issues/810)).
- **`minProperties` can make properties required.** If an object allows no other properties and needs at least as many as it declares, all of them are required ([#771](https://github.com/bcherny/json-schema-to-typescript/issues/771), continues [#737](https://github.com/bcherny/json-schema-to-typescript/issues/737) by @Neal006, fixes [#565](https://github.com/bcherny/json-schema-to-typescript/issues/565)).

#### Objects

- **`unevaluatedProperties` works like `additionalProperties`.** `false` removes the index signature (`[k: string]: unknown`), including on most `allOf`, `anyOf` and `oneOf`, and a schema sets its type. If both keywords are present, `additionalProperties` wins. The index signature stays when other properties could come from `if`/`then`/`else`, `dependentSchemas`, `$dynamicRef` or a `$ref` with other keywords, or when `unevaluatedProperties` is a schema next to `allOf`, `anyOf` or `oneOf` ([#782](https://github.com/bcherny/json-schema-to-typescript/issues/782), continues [#738](https://github.com/bcherny/json-schema-to-typescript/issues/738) by @Neal006; [#798](https://github.com/bcherny/json-schema-to-typescript/issues/798); fixes [#442](https://github.com/bcherny/json-schema-to-typescript/issues/442)).
- **An object that allows no properties is `{[k: string]: never}`, not `{}`.** In TypeScript, `{}` accepts almost any value. With the `additionalProperties: false` option, this includes every plain `{"type": "object"}` ([#781](https://github.com/bcherny/json-schema-to-typescript/issues/781), continues [#700](https://github.com/bcherny/json-schema-to-typescript/issues/700) by @Souptik96, fixes [#486](https://github.com/bcherny/json-schema-to-typescript/issues/486), [#557](https://github.com/bcherny/json-schema-to-typescript/issues/557)). It also applies to an empty object in a `const` or `enum` ([#856](https://github.com/bcherny/json-schema-to-typescript/issues/856)), and to objects that only hold definitions when you use `unreachableDefinitions` ([#881](https://github.com/bcherny/json-schema-to-typescript/issues/881)).
- **`additionalProperties` with a schema is kept** when the object has no `properties` but does have `anyOf`, `oneOf`, `allOf`, `enum`, `const`, `items` without a type, or a `default` that implies the type. It used to be dropped ([#858](https://github.com/bcherny/json-schema-to-typescript/issues/858), follow-up to [#851](https://github.com/bcherny/json-schema-to-typescript/issues/851)).
- **`properties` on a type that isn't an object are ignored.** `{"type": "string", "properties": …}` is `string`, not the impossible `{…} & string` ([#851](https://github.com/bcherny/json-schema-to-typescript/issues/851)).
- **`extends` a type that an interface can't extend** gives `type B = A & {…}`. This used to generate invalid TypeScript for some types, such as unions and enums. Types that did work but aren't plain interfaces (`allOf`, arrays, an object `const`, an object `tsType`) change to this form too ([#854](https://github.com/bcherny/json-schema-to-typescript/issues/854)).

#### Arrays and tuples

**Tuples allow extra items unless the schema forbids them,** as the spec says. To keep a tuple closed, add `"additionalItems": false`.

```json
{"type": "array", "items": [{"type": "string"}, {"type": "number"}]}
```

```ts
// before
[] | [string] | [string, number]

// after
[] | [string] | [string, number, ...unknown[]]
```

With `maxItems`, the extra items are listed up to that number. A closed tuple is no longer padded with `unknown` up to `maxItems` ([#825](https://github.com/bcherny/json-schema-to-typescript/issues/825)).

- **`prefixItems` works.** This is how draft 2020-12 writes tuples. `{"prefixItems": [A, B], "items": false}` gives `[] | [A] | [A, B]`; it used to be ignored ([#816](https://github.com/bcherny/json-schema-to-typescript/issues/816), thanks to @TheoAnastasiadis in [#574](https://github.com/bcherny/json-schema-to-typescript/issues/574) and @isti115; closes [#543](https://github.com/bcherny/json-schema-to-typescript/issues/543)).
- **Arrays of short arrays have the right type:** `([] | [string])[]` instead of `[] | [string][]`, which rejected valid data. The same fix applies inside `allOf` ([#769](https://github.com/bcherny/json-schema-to-typescript/issues/769)).
- **`tsType` and `formatTypes` get parentheses where they need them.** Items with `"tsType": "() => void"` give `(() => void)[]`, not `() => void[]`. The same goes for `keyof X`, unions, and members of `anyOf`, `oneOf` and `allOf` ([#852](https://github.com/bcherny/json-schema-to-typescript/issues/852)).

#### Unions and intersections

- **A `type` next to `anyOf` or `oneOf` applies to each member** ([#774](https://github.com/bcherny/json-schema-to-typescript/issues/774), from [#710](https://github.com/bcherny/json-schema-to-typescript/issues/710); [#826](https://github.com/bcherny/json-schema-to-typescript/issues/826); fixes [#528](https://github.com/bcherny/json-schema-to-typescript/issues/528)):
  - Members without a type get it. `{"type": "string", "anyOf": [{"format": "hostname"}, {"format": "ipv6"}]}` is `string`, not `{[k: string]: unknown} & string`.
  - Members of another type are dropped, and members with a wider type are narrowed.
  - A list of types gives one union: `["object", "null"]` with `oneOf: [A, B]` gives `A | B`.
- **An object that combines its own properties with `allOf`, `anyOf` or `oneOf`** no longer repeats them once for each place that references it. A schema that lists itself in its `allOf` no longer gives `type A = A & {…}`. In recursive schemas, names like `Foo` and `Foo1` may swap ([#829](https://github.com/bcherny/json-schema-to-typescript/issues/829)).
- **`type` wins over `default`.** `{"type": "integer", "default": "30"}` is `number`, not `number & string` ([#772](https://github.com/bcherny/json-schema-to-typescript/issues/772), from [#715](https://github.com/bcherny/json-schema-to-typescript/issues/715), fixes [#434](https://github.com/bcherny/json-schema-to-typescript/issues/434)).
- **Unions inside unions are flattened:** `"a" | "b" | null` instead of `("a" | "b") | null`. The type is equivalent ([#847](https://github.com/bcherny/json-schema-to-typescript/issues/847)).

#### Names

- **A type whose `title` is a built-in name** (`Array`, `Map`, `Object`, `Promise`, `RegExp`, `Set`, `Symbol`) gets a number, such as `Symbol1`, so that it doesn't hide the built-in ([#874](https://github.com/bcherny/json-schema-to-typescript/issues/874), fixes [#386](https://github.com/bcherny/json-schema-to-typescript/issues/386)).
- **Enums in arrays are named after the property.** `roles` gives `RolesItems`, or a numbered name if that's taken, instead of `KeyNameFromDefinitionItems` ([#884](https://github.com/bcherny/json-schema-to-typescript/issues/884), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- **Enum member names that look like numbers get an underscore,** as in `_1 = 1`. An `enum` that contains `null`, a boolean, an object or an array is always a union. Both used to generate invalid TypeScript with `tsEnumNames` or `inferStringEnumKeysFromValues` ([#875](https://github.com/bcherny/json-schema-to-typescript/issues/875)).
- **A schema under a property named like a keyword** (`properties`, `required`, `enum`, `definitions`, `not`) is named like any other, and its draft 4 `id` counts. This can change the numbers in clashing names. An array with limits and a name of its own also keeps its tuple type inside another such array ([#850](https://github.com/bcherny/json-schema-to-typescript/issues/850)).
- **A schema without a name gives `export interface NoName {…}`** instead of an empty file. This happens with stdin, files named with only digits (`2024.json`) and `compile(schema, '')` ([#800](https://github.com/bcherny/json-schema-to-typescript/issues/800), [#719](https://github.com/bcherny/json-schema-to-typescript/issues/719), fixes [#391](https://github.com/bcherny/json-schema-to-typescript/issues/391)).
- **A schema that is just `true` or `false`** gives `export type Foo = unknown` or `never`, named after the file, instead of an empty file. `compile()` accepts booleans too ([#887](https://github.com/bcherny/json-schema-to-typescript/issues/887)).

#### Comments and formatting

These don't change any types, with one exception: two members of a union that each combine types (such as two `allOf`s) and differ only in their description are now both kept.

- Descriptions of `anyOf`, `oneOf` and `allOf` members are kept as comments ([#773](https://github.com/bcherny/json-schema-to-typescript/issues/773), from [#716](https://github.com/bcherny/json-schema-to-typescript/issues/716), fixes [#419](https://github.com/bcherny/json-schema-to-typescript/issues/419)), including on `const` and `enum` members ([#869](https://github.com/bcherny/json-schema-to-typescript/issues/869), replaces [#481](https://github.com/bcherny/json-schema-to-typescript/issues/481), fixes [#475](https://github.com/bcherny/json-schema-to-typescript/issues/475)).
- Descriptions with Windows line breaks (`\r\n`) give well-formed comments ([#853](https://github.com/bcherny/json-schema-to-typescript/issues/853)).
- `unreachableDefinitions` no longer adds "This interface was referenced by…" to every definition ([#848](https://github.com/bcherny/json-schema-to-typescript/issues/848), [#428](https://github.com/bcherny/json-schema-to-typescript/issues/428)).
- With `format: false`, the output is indented and readable. Use it for very large schemas: it is two to three times faster and takes about half the memory ([#846](https://github.com/bcherny/json-schema-to-typescript/issues/846)).

### New

- **Share types between files.** `--imports` in the CLI and `compileFiles()` in code compile several schemas together. Each output file imports the types it shares instead of declaring them again. This is experimental. See [the README](https://github.com/bcherny/json-schema-to-typescript#compiling-a-directory-of-schemas-that-reference-each-other-experimental) ([#812](https://github.com/bcherny/json-schema-to-typescript/issues/812), closes [#258](https://github.com/bcherny/json-schema-to-typescript/issues/258)).
- **The CLI uses your Prettier config.** It formats the output with the closest `.prettierrc` or `prettier.config.js`. `--style.*` flags still win. A config that can't be loaded is an error ([#832](https://github.com/bcherny/json-schema-to-typescript/issues/832), continues [#729](https://github.com/bcherny/json-schema-to-typescript/issues/729) by @hafzism, closes [#217](https://github.com/bcherny/json-schema-to-typescript/issues/217)).
- **`compile()` accepts schemas typed as `JSONSchema6` or `JSONSchema7`,** as well as `JSONSchema4` ([#801](https://github.com/bcherny/json-schema-to-typescript/issues/801), [#720](https://github.com/bcherny/json-schema-to-typescript/issues/720), fixes [#359](https://github.com/bcherny/json-schema-to-typescript/issues/359)).
- **Six new options.** Without them, output doesn't change:

| Option | What it does |
|-|-|
| `formatTypes` | Sets the TypeScript type for a string `format`: `{'date-time': 'Date'}`, or `--formatTypes.date-time=Date` ([#792](https://github.com/bcherny/json-schema-to-typescript/issues/792), closes [#183](https://github.com/bcherny/json-schema-to-typescript/issues/183)) |
| `declarationStyle: 'type'` | Generates `type A = {…}` instead of `interface A {…}`. As part of this, a comment that followed a `}` on the same line now always starts its own line ([#793](https://github.com/bcherny/json-schema-to-typescript/issues/793), closes [#307](https://github.com/bcherny/json-schema-to-typescript/issues/307), [#653](https://github.com/bcherny/json-schema-to-typescript/issues/653)) |
| `readonly` | Makes every property, index signature, array and tuple `readonly` ([#796](https://github.com/bcherny/json-schema-to-typescript/issues/796), from [#647](https://github.com/bcherny/json-schema-to-typescript/issues/647) by @albertnahas, closes [#131](https://github.com/bcherny/json-schema-to-typescript/issues/131), [#627](https://github.com/bcherny/json-schema-to-typescript/issues/627)) |
| `readonlyKeyword` | Makes only what the schema marks as `readOnly: true` `readonly` ([#796](https://github.com/bcherny/json-schema-to-typescript/issues/796)) |
| `undefinedOptionalProperties` | Adds `\| undefined` to optional properties, for projects that use `exactOptionalPropertyTypes` ([#813](https://github.com/bcherny/json-schema-to-typescript/issues/813), from [#564](https://github.com/bcherny/json-schema-to-typescript/issues/564) by @rpnzl, closes [#604](https://github.com/bcherny/json-schema-to-typescript/issues/604)) |
| `removeOptionalIfDefaultExists` | Makes properties with a `default` required ([#780](https://github.com/bcherny/json-schema-to-typescript/issues/780), continues [#673](https://github.com/bcherny/json-schema-to-typescript/issues/673) by @sortA0329, fixes [#558](https://github.com/bcherny/json-schema-to-typescript/issues/558)) |

### Fixed

Schemas that used to crash:

- Some recursive schemas that combine types, such as json.schemastore.org/web-types: "Cannot read properties of undefined (reading 'push')" ([#770](https://github.com/bcherny/json-schema-to-typescript/issues/770), continues [#735](https://github.com/bcherny/json-schema-to-typescript/issues/735) by @Neal006, fixes [#649](https://github.com/bcherny/json-schema-to-typescript/issues/649)).
- A `$ref` to `true` or `false`: "WeakMap keys must be objects" ([#809](https://github.com/bcherny/json-schema-to-typescript/issues/809), [#726](https://github.com/bcherny/json-schema-to-typescript/issues/726), [#728](https://github.com/bcherny/json-schema-to-typescript/issues/728), fixes [#725](https://github.com/bcherny/json-schema-to-typescript/issues/725)).
- A `$ref` to another file whose root is itself a `$ref`: "Failed to resolve $ref" ([#870](https://github.com/bcherny/json-schema-to-typescript/issues/870), follow-up to [#741](https://github.com/bcherny/json-schema-to-typescript/issues/741)).
- A `$ref` in place of a whole `allOf`, `anyOf`, `oneOf` or `prefixItems` list: "arr.forEach is not a function" ([#888](https://github.com/bcherny/json-schema-to-typescript/issues/888), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- A property or definition named `hasOwnProperty` ([#850](https://github.com/bcherny/json-schema-to-typescript/issues/850)).
- An invalid `dependencies` that is a list ([#775](https://github.com/bcherny/json-schema-to-typescript/issues/775)).

`$ref`s that go in circles:

- A `$ref` that only leads back to itself gives an error that names it, instead of "Refs should have been resolved by the resolver!" ([#804](https://github.com/bcherny/json-schema-to-typescript/issues/804), [#722](https://github.com/bcherny/json-schema-to-typescript/issues/722), fixes [#76](https://github.com/bcherny/json-schema-to-typescript/issues/76), [#745](https://github.com/bcherny/json-schema-to-typescript/issues/745)).
- Some loops made it run for minutes and end with "Maximum call stack size exceeded". They now fail within seconds with a `ReferenceError` that names the path. The limit is 500 levels; for schemas that really are deeper, raise `$refOptions.dereference.maxDepth` ([#827](https://github.com/bcherny/json-schema-to-typescript/issues/827)).

Options and API:

- `unreachableDefinitions` works when the root schema isn't an object ([#778](https://github.com/bcherny/json-schema-to-typescript/issues/778), from [#714](https://github.com/bcherny/json-schema-to-typescript/issues/714), fixes [#439](https://github.com/bcherny/json-schema-to-typescript/issues/439)).
- `declareExternallyReferenced: false` leaves out type aliases too, not only interfaces ([#768](https://github.com/bcherny/json-schema-to-typescript/issues/768), continues [#734](https://github.com/bcherny/json-schema-to-typescript/issues/734) by @Neal006, fixes [#525](https://github.com/bcherny/json-schema-to-typescript/issues/525)).
- `compileFromFile(path)` without options finds relative `$ref`s next to the schema file, not in the working directory ([#799](https://github.com/bcherny/json-schema-to-typescript/issues/799), [#718](https://github.com/bcherny/json-schema-to-typescript/issues/718), fixes [#392](https://github.com/bcherny/json-schema-to-typescript/issues/392)).
- `compileFiles()` imports `.d.mts` and `.d.cts` files as `.mjs` and `.cjs`, and adds `.js` to paths without a TypeScript extension ([#879](https://github.com/bcherny/json-schema-to-typescript/issues/879)).
- A property named `deprecated` inside `if`, `then` or `else` no longer fails with "deprecated must be a boolean" ([#764](https://github.com/bcherny/json-schema-to-typescript/issues/764), continues [#739](https://github.com/bcherny/json-schema-to-typescript/issues/739) by @joyheroes, fixes [#626](https://github.com/bcherny/json-schema-to-typescript/issues/626)).

CLI:

- Mistakes in the arguments, options or schema print one line that says what to fix, not a stack trace. Syntax errors say where they are, and broken `$ref`s say which schema they are in ([#876](https://github.com/bcherny/json-schema-to-typescript/issues/876), [#882](https://github.com/bcherny/json-schema-to-typescript/issues/882), [#885](https://github.com/bcherny/json-schema-to-typescript/issues/885), [#910](https://github.com/bcherny/json-schema-to-typescript/issues/910)).
- `--inferStringEnumKeysFromValues=false` turns the option off instead of on ([#876](https://github.com/bcherny/json-schema-to-typescript/issues/876)).
- `--maxItems -1` means -1. It used to mean 1 and swallow the next argument ([#880](https://github.com/bcherny/json-schema-to-typescript/issues/880)).
- `--style.singleQuote false`, `--style.singleQuote=false` and `--no-style.singleQuote` all work ([#766](https://github.com/bcherny/json-schema-to-typescript/issues/766), continues [#709](https://github.com/bcherny/json-schema-to-typescript/issues/709) by @jackwalkerlabs, fixes [#199](https://github.com/bcherny/json-schema-to-typescript/issues/199)).
- Extra arguments are an error. An unquoted `json2ts -i *.json` could overwrite one of your schemas ([#802](https://github.com/bcherny/json-schema-to-typescript/issues/802), [#721](https://github.com/bcherny/json-schema-to-typescript/issues/721), fixes [#365](https://github.com/bcherny/json-schema-to-typescript/issues/365), [#505](https://github.com/bcherny/json-schema-to-typescript/issues/505)).
- `--help` says that results go to standard output if you don't give an output path ([#863](https://github.com/bcherny/json-schema-to-typescript/issues/863)).

### Faster

- Large schemas compile faster and in less memory. On our [benchmark](https://github.com/bcherny/json-schema-to-typescript/tree/master/bench), Azure's deployment template went from 8.5 s to 6.2 s and from 1.4 GB to 1.0 GB, and FHIR from 1.9 s to 1.5 s ([#807](https://github.com/bcherny/json-schema-to-typescript/issues/807), [#811](https://github.com/bcherny/json-schema-to-typescript/issues/811), [#814](https://github.com/bcherny/json-schema-to-typescript/issues/814), [#815](https://github.com/bcherny/json-schema-to-typescript/issues/815), [#818](https://github.com/bcherny/json-schema-to-typescript/issues/818), [#820](https://github.com/bcherny/json-schema-to-typescript/issues/820), [#822](https://github.com/bcherny/json-schema-to-typescript/issues/822), [#787](https://github.com/bcherny/json-schema-to-typescript/issues/787), [#786](https://github.com/bcherny/json-schema-to-typescript/issues/786), [#785](https://github.com/bcherny/json-schema-to-typescript/issues/785)). Declaring fewer copies ([#803](https://github.com/bcherny/json-schema-to-typescript/issues/803)) saves about another 17% on FHIR.
- With bun, very large schemas are much faster: AWS SAM's went from 30.6 s to 1.7 s, and FHIR from 0.8 s to 0.4 s. `Date`s, `RegExp`s and class instances in your schema are still copied, and functions still shared ([#871](https://github.com/bcherny/json-schema-to-typescript/issues/871)).

### Documentation and development

- The README lists which keywords of each JSON Schema draft are supported ([#828](https://github.com/bcherny/json-schema-to-typescript/issues/828), [#120](https://github.com/bcherny/json-schema-to-typescript/issues/120)) and shows how to pass `$refOptions` in the CLI ([#819](https://github.com/bcherny/json-schema-to-typescript/issues/819), settles [#632](https://github.com/bcherny/json-schema-to-typescript/issues/632) by @ndopj and [#631](https://github.com/bcherny/json-schema-to-typescript/issues/631)).
- Releases are published to npm from CI, with [provenance](https://docs.npmjs.com/generating-provenance-statements), and get a git tag and a GitHub release ([#794](https://github.com/bcherny/json-schema-to-typescript/issues/794), [#836](https://github.com/bcherny/json-schema-to-typescript/issues/836)).
- The repo uses bun instead of npm for development ([#762](https://github.com/bcherny/json-schema-to-typescript/issues/762), [#763](https://github.com/bcherny/json-schema-to-typescript/issues/763)), lints all of `src/` in CI ([#865](https://github.com/bcherny/json-schema-to-typescript/issues/865), [#868](https://github.com/bcherny/json-schema-to-typescript/issues/868)), and is built with TypeScript 7 ([#867](https://github.com/bcherny/json-schema-to-typescript/issues/867)). The published package still runs on Node.js.
- Bug reports and feature requests have forms ([#862](https://github.com/bcherny/json-schema-to-typescript/issues/862)).
- CI compiles real-world schemas and measures conformance with the official JSON Schema test suite ([#861](https://github.com/bcherny/json-schema-to-typescript/issues/861)). It also runs random schemas ([#830](https://github.com/bcherny/json-schema-to-typescript/issues/830)) and fails if one crashes or gets very slow ([#872](https://github.com/bcherny/json-schema-to-typescript/issues/872)).
- New tests cover empty `anyOf`, `oneOf` and `allOf` ([#817](https://github.com/bcherny/json-schema-to-typescript/issues/817), from [#634](https://github.com/bcherny/json-schema-to-typescript/issues/634) by @k-yle), a root `$ref` to a schema that contains a `$ref` ([#805](https://github.com/bcherny/json-schema-to-typescript/issues/805), from [#723](https://github.com/bcherny/json-schema-to-typescript/issues/723)), empty `enum`s ([#765](https://github.com/bcherny/json-schema-to-typescript/issues/765)), and `strictIndexSignatures` with one `patternProperties` entry ([#779](https://github.com/bcherny/json-schema-to-typescript/issues/779)).
- Internal cleanups don't change output ([#775](https://github.com/bcherny/json-schema-to-typescript/issues/775), [#795](https://github.com/bcherny/json-schema-to-typescript/issues/795), [#797](https://github.com/bcherny/json-schema-to-typescript/issues/797), [#821](https://github.com/bcherny/json-schema-to-typescript/issues/821), [#823](https://github.com/bcherny/json-schema-to-typescript/issues/823), [#824](https://github.com/bcherny/json-schema-to-typescript/issues/824), [#837](https://github.com/bcherny/json-schema-to-typescript/issues/837), [#849](https://github.com/bcherny/json-schema-to-typescript/issues/849), [#850](https://github.com/bcherny/json-schema-to-typescript/issues/850), [#864](https://github.com/bcherny/json-schema-to-typescript/issues/864)). The file `dist/src/applySchemaTyping.js` is gone from the package ([#821](https://github.com/bcherny/json-schema-to-typescript/issues/821)).

## 16.0.0

Several fixes in this version correct types that were wrong, so your output may change. Regenerate your types and read the diff.

### New

- OpenAPI 3.0's `nullable: true` gives `T | null`, including next to a `$ref` ([#755](https://github.com/bcherny/json-schema-to-typescript/issues/755), fixes [#410](https://github.com/bcherny/json-schema-to-typescript/issues/410)).
- `required: true` on a single property works, as in draft 3 and Swagger 2 ([#756](https://github.com/bcherny/json-schema-to-typescript/issues/756), fixes [#440](https://github.com/bcherny/json-schema-to-typescript/issues/440), [#6](https://github.com/bcherny/json-schema-to-typescript/issues/6)).
- `"$ref": "#name"` finds the schema with `"$id": "#name"`, as in draft 7. It used to crash ([#744](https://github.com/bcherny/json-schema-to-typescript/issues/744), fixes [#220](https://github.com/bcherny/json-schema-to-typescript/issues/220)).

### Types that may change

- Several `patternProperties`, or `patternProperties` with `additionalProperties: false`, give one index signature with a union of their types. They used to be dropped ([#754](https://github.com/bcherny/json-schema-to-typescript/issues/754), fixes [#160](https://github.com/bcherny/json-schema-to-typescript/issues/160), [#315](https://github.com/bcherny/json-schema-to-typescript/issues/315)).
- `allOf` members with only unsupported keywords, such as `if`/`then` or `not`, no longer add `{[k: string]: unknown}` ([#743](https://github.com/bcherny/json-schema-to-typescript/issues/743), fixes [#369](https://github.com/bcherny/json-schema-to-typescript/issues/369)).
- `properties` and `patternProperties` next to `oneOf`, `anyOf` or `allOf` in a nested schema are kept ([#708](https://github.com/bcherny/json-schema-to-typescript/issues/708), fixes [#630](https://github.com/bcherny/json-schema-to-typescript/issues/630)).
- Names with dots are no longer cut at the first dot: `#/definitions/v1.ManagedFieldsEntry` gives `V1ManagedFieldsEntry`, not `V1` ([#705](https://github.com/bcherny/json-schema-to-typescript/issues/705), fixes [#645](https://github.com/bcherny/json-schema-to-typescript/issues/645)).
- Nested arrays with `minItems` or `maxItems` become plain arrays when their tuples would get too big, instead of hanging or producing huge unions. The `maxItems` option sets the limit ([#703](https://github.com/bcherny/json-schema-to-typescript/issues/703), fixes [#690](https://github.com/bcherny/json-schema-to-typescript/issues/690)).
- `type: null` means the same as `type: "null"` ([#702](https://github.com/bcherny/json-schema-to-typescript/issues/702), fixes [#667](https://github.com/bcherny/json-schema-to-typescript/issues/667)).
- `unreachableDefinitions` works when `declareExternallyReferenced` is off ([#706](https://github.com/bcherny/json-schema-to-typescript/issues/706), fixes [#652](https://github.com/bcherny/json-schema-to-typescript/issues/652)).
- With `inferStringEnumKeysFromValues`, a `const` is a literal type again, not an enum with one member ([#701](https://github.com/bcherny/json-schema-to-typescript/issues/701), fixes [#666](https://github.com/bcherny/json-schema-to-typescript/issues/666)).
- `type: ["object", "null"]` with `properties` gives `A | null` at the root and in untitled definitions. It used to give `A & (A | null)`, which ruled out `null` ([#753](https://github.com/bcherny/json-schema-to-typescript/issues/753), replaces [#672](https://github.com/bcherny/json-schema-to-typescript/issues/672)).
- An empty schema in `allOf` no longer turns the whole type into `unknown` ([#752](https://github.com/bcherny/json-schema-to-typescript/issues/752), fixes [#654](https://github.com/bcherny/json-schema-to-typescript/issues/654)).
- The `description` of an array's `items` is kept, as `Items: …` in the array's comment ([#751](https://github.com/bcherny/json-schema-to-typescript/issues/751), fixes [#660](https://github.com/bcherny/json-schema-to-typescript/issues/660)).

### Fixed: crashes and invalid TypeScript

- A root `$ref` to a definition that is only a `$ref` ([#741](https://github.com/bcherny/json-schema-to-typescript/issues/741), fixes [#740](https://github.com/bcherny/json-schema-to-typescript/issues/740)), or that refers back to itself ([#741](https://github.com/bcherny/json-schema-to-typescript/issues/741), fixes [#132](https://github.com/bcherny/json-schema-to-typescript/issues/132), [#730](https://github.com/bcherny/json-schema-to-typescript/issues/730)), no longer crashes with "Refs should have been resolved by the resolver!". In the second case, the definition is still declared separately from the root type.
- Index signatures from `patternProperties` and `additionalProperties` include the types of the other properties, so TypeScript no longer reports TS2411 ([#704](https://github.com/bcherny/json-schema-to-typescript/issues/704), fixes [#671](https://github.com/bcherny/json-schema-to-typescript/issues/671)).
- `inferStringEnumKeysFromValues` generates valid enums for values that aren't strings, are empty, or start with a digit ([#694](https://github.com/bcherny/json-schema-to-typescript/issues/694), fixes [#657](https://github.com/bcherny/json-schema-to-typescript/issues/657)).
- `tsEnumNames` on a schema that has no name gives a union, not an enum without a name ([#693](https://github.com/bcherny/json-schema-to-typescript/issues/693), fixes [#691](https://github.com/bcherny/json-schema-to-typescript/issues/691)).
- Type names can't be empty or start with a digit ([#698](https://github.com/bcherny/json-schema-to-typescript/issues/698), fixes [#640](https://github.com/bcherny/json-schema-to-typescript/issues/640)).
- Recursive schemas without a name get one, instead of overflowing the stack. Other schemas don't change, except that an unnamed recursive union with a `{}` or `true` member is now declared as its own type ([#760](https://github.com/bcherny/json-schema-to-typescript/issues/760), fixes [#482](https://github.com/bcherny/json-schema-to-typescript/issues/482), [#614](https://github.com/bcherny/json-schema-to-typescript/issues/614)).

### CLI, speed and dependencies

- The CLI finds relative `$ref`s next to each schema file, not in the working directory. `--cwd` still wins ([#742](https://github.com/bcherny/json-schema-to-typescript/issues/742), fixes [#324](https://github.com/bcherny/json-schema-to-typescript/issues/324), [#680](https://github.com/bcherny/json-schema-to-typescript/issues/680)).
- Reading a schema from stdin no longer prints a `DEP0187` warning on Node.js 24 ([#750](https://github.com/bcherny/json-schema-to-typescript/issues/750)).
- Schemas with thousands of definitions compile much faster: CloudFormation's went from about 54 s to 3 s ([#759](https://github.com/bcherny/json-schema-to-typescript/issues/759)).
- Formatting large outputs is several times faster. To opt out, set `style.filepath` ([#758](https://github.com/bcherny/json-schema-to-typescript/issues/758)).
- Updated js-yaml from 4 to 5, with no change to how YAML files are read ([#689](https://github.com/bcherny/json-schema-to-typescript/issues/689)). Updated $RefParser to 11.9 and Prettier to 3.9, which keeps short unions on one line ([#686](https://github.com/bcherny/json-schema-to-typescript/issues/686)). Removed `is-glob` ([#643](https://github.com/bcherny/json-schema-to-typescript/issues/643)).

## 15.0.4

- Bugfix: Quote enum keys that contain special characters ([#648](https://github.com/bcherny/json-schema-to-typescript/issues/648)) ([18831cb](https://github.com/bcherny/json-schema-to-typescript/commit/18831cb))

## 15.0.1 - 15.0.3

- Dependency housekeeping, no change to generated output: removed mkdirp and an unused dependency, moved cli-color to devDependencies, switched CLI globbing to tinyglobby ([#617](https://github.com/bcherny/json-schema-to-typescript/issues/617), [#618](https://github.com/bcherny/json-schema-to-typescript/issues/618), [#625](https://github.com/bcherny/json-schema-to-typescript/issues/625), [#639](https://github.com/bcherny/json-schema-to-typescript/issues/639))

## 15.0.0

- Fixed bug where intersection schemas didn't generate complete types. Improved output readability for intersection types ([#603](https://github.com/bcherny/json-schema-to-typescript/issues/603)) ([62cc052](https://github.com/bcherny/json-schema-to-typescript/commit/62cc052))

## 14.1.0

- Added `inferStringEnumKeysFromValues` option ([#578](https://github.com/bcherny/json-schema-to-typescript/issues/578)) ([3e2e1e9](https://github.com/bcherny/json-schema-to-typescript/commit/3e2e1e9))

## 14.0.5

- Added .yaml support for CLI ([#598](https://github.com/bcherny/json-schema-to-typescript/issues/598)) ([b7fee29](https://github.com/bcherny/json-schema-to-typescript/commit/b7fee29))

## 14.0.2

- Added .yaml support ([#577](https://github.com/bcherny/json-schema-to-typescript/issues/577)) ([9ec0c70](https://github.com/bcherny/json-schema-to-typescript/commit/9ec0c70))

## 14.0.1

- Added `customName` option ([2f29f19](https://github.com/bcherny/json-schema-to-typescript/commit/2f29f19))

## 14.0.0

- Require Node v16+ ([967eb13](https://github.com/bcherny/json-schema-to-typescript/commit/967eb13))

## 13.1.0

- Feat: Add support for `deprecated` keyword ([f797848](https://github.com/bcherny/json-schema-to-typescript/commit/f797848))

## 13.0.1

- Bugfix: Boolean CLI flags were not respected ([#524](https://github.com/bcherny/json-schema-to-typescript/issues/524)) ([b13a6f2](https://github.com/bcherny/json-schema-to-typescript/commit/b13a6f2))

## 13.0.0

- Bugfix: Parse boolean schemas as schemas, rather than as literals ([#515](https://github.com/bcherny/json-schema-to-typescript/issues/515)) ([05b0103](https://github.com/bcherny/json-schema-to-typescript/commit/05b0103))
- Bugfix: Fix edge case where emitted names were corrupted when using `strictIndexSignature` ([#423](https://github.com/bcherny/json-schema-to-typescript/issues/423)) ([8f973d1](https://github.com/bcherny/json-schema-to-typescript/commit/8f973d1))

## 12.0.0

- Bugfix: Parse enums as literals, rather than as schemas ([#508](https://github.com/bcherny/json-schema-to-typescript/issues/508)) ([b73e1c7](https://github.com/bcherny/json-schema-to-typescript/commit/b73e1c7))

## 11.0.0

This is a major release with lots of bugfixes, some of which may change emitted types.

- Bugfix: Fix crash that may happen when emitting types for cyclical schemas ([#323](https://github.com/bcherny/json-schema-to-typescript/issues/323), [#376](https://github.com/bcherny/json-schema-to-typescript/issues/376)) ([2ca6e50](https://github.com/bcherny/json-schema-to-typescript/commit/2ca6e50))
- Bugfix: Fix tests on Windows, make snapshot ordering consistent ([8fa728e](https://github.com/bcherny/json-schema-to-typescript/commit/8fa728e))
- Bugfix: Make `compile()` non-mutating ([#370](https://github.com/bcherny/json-schema-to-typescript/issues/370), [#443](https://github.com/bcherny/json-schema-to-typescript/issues/443)) ([b78a616](https://github.com/bcherny/json-schema-to-typescript/commit/b78a616))
- Bugfix: Add maximum size heuristic for tuple types ([#438](https://github.com/bcherny/json-schema-to-typescript/issues/438)) ([a89ffe1](https://github.com/bcherny/json-schema-to-typescript/commit/a89ffe1))
- Bugfix: Improve performance & stability issue caused by JSON serialization ([#422](https://github.com/bcherny/json-schema-to-typescript/issues/422)) ([6fbcbc8](https://github.com/bcherny/json-schema-to-typescript/commit/6fbcbc8))
- Feat: Add support for `$id` ([#436](https://github.com/bcherny/json-schema-to-typescript/issues/436)) ([7aa353d](https://github.com/bcherny/json-schema-to-typescript/commit/7aa353d))
- Feat: Add support for specifying a default for `additionalProperties` ([#335](https://github.com/bcherny/json-schema-to-typescript/issues/335)) ([59747b1](https://github.com/bcherny/json-schema-to-typescript/commit/59747b1))
- Cleanup: Drop support for Node 10 ([966cca5](https://github.com/bcherny/json-schema-to-typescript/commit/966cca5))

## 10.1.0

- Feat: Add support for JSON Schema `const` and `$defs` keywords ([#263](https://github.com/bcherny/json-schema-to-typescript/issues/263)) ([ec78099](https://github.com/bcherny/json-schema-to-typescript/commit/ec78099))

## 10.0.0

Lots of bugfixes, some of which may be breaking changes.

- Bugfix: Correctly generate intersection types when a schema combines multiple JSON Schema directives (eg. `properties` and `allOf`) ([#157](https://github.com/bcherny/json-schema-to-typescript/issues/157), [#243](https://github.com/bcherny/json-schema-to-typescript/issues/243), [#256](https://github.com/bcherny/json-schema-to-typescript/issues/256), [#314](https://github.com/bcherny/json-schema-to-typescript/issues/314)) ([4aabd23](https://github.com/bcherny/json-schema-to-typescript/commit/4aabd23))
- Bugfix: Referenced schemas are now correctly normalized, improving emitted type declarations for some kinds of referenced schemas with properties using `minItems` or `maxItems` ([3a45990](https://github.com/bcherny/json-schema-to-typescript/commit/3a45990))
- Bugfix: Fix bugs where complex unions were partially emitted in some cases ([#277](https://github.com/bcherny/json-schema-to-typescript/issues/277), [#320](https://github.com/bcherny/json-schema-to-typescript/issues/320), [#326](https://github.com/bcherny/json-schema-to-typescript/issues/326), [#327](https://github.com/bcherny/json-schema-to-typescript/issues/327)) ([800c076](https://github.com/bcherny/json-schema-to-typescript/commit/800c076), [1ec105d](https://github.com/bcherny/json-schema-to-typescript/commit/1ec105d))
- Bugfix: Fixed an issue where enum names were sometimes incorrectly generated ([#339](https://github.com/bcherny/json-schema-to-typescript/issues/339)) ([828cc05](https://github.com/bcherny/json-schema-to-typescript/commit/828cc05))
- Bugfix: Fixed an issue where union member names and comments were incorrect or omitted in some cases ([#329](https://github.com/bcherny/json-schema-to-typescript/issues/329)) ([e038017](https://github.com/bcherny/json-schema-to-typescript/commit/e038017))
- Bugfix: Fixed an issue where base types were not deduped before emission when using `extends` ([#322](https://github.com/bcherny/json-schema-to-typescript/issues/322)) ([2b406f9](https://github.com/bcherny/json-schema-to-typescript/commit/2b406f9))
- Perf: Significant performance improvements ([47036f5](https://github.com/bcherny/json-schema-to-typescript/commit/47036f5), [ba4aa65](https://github.com/bcherny/json-schema-to-typescript/commit/ba4aa65))

## 9.1.0

- Bugfix: Improve deduping logic for `anyOf` ([#273](https://github.com/bcherny/json-schema-to-typescript/issues/273)) ([d88a514](https://github.com/bcherny/json-schema-to-typescript/commit/d88a514))
- Bugfix: Multiple fixes for CLI ([8f3f101](https://github.com/bcherny/json-schema-to-typescript/commit/8f3f101))
- Perf: Improve normalizer performance ([#286](https://github.com/bcherny/json-schema-to-typescript/issues/286)) ([d0ad44b](https://github.com/bcherny/json-schema-to-typescript/commit/d0ad44b))

## 9.0.0

This release brings improved typesafety, thorough testing of all supported Node.js versions and operating systems on CI, and bugfixes.

- Feat: Emit `unknown` instead of `any` by default ([105d239](https://github.com/bcherny/json-schema-to-typescript/commit/105d239))
- Feat: Add `unknownAny` CLI option ([#281](https://github.com/bcherny/json-schema-to-typescript/issues/281)) ([8f0b1bc](https://github.com/bcherny/json-schema-to-typescript/commit/8f0b1bc))
- Bugfix: Fix generated type names to increment counters, instead of appending when we're unable to infer a type's name ([375dfd2](https://github.com/bcherny/json-schema-to-typescript/commit/375dfd2))
- Drop support for Node.js <10 ([7f52f98](https://github.com/bcherny/json-schema-to-typescript/commit/7f52f98))

## 8.2.0

- Feat: Add support for directories and globs as inputs ([#238](https://github.com/bcherny/json-schema-to-typescript/issues/238)) ([a0257d8](https://github.com/bcherny/json-schema-to-typescript/commit/a0257d8))

## 8.1.0

- Feat: Add `ignoreMinAndMaxItems` CLI option, defaulting to false ([#274](https://github.com/bcherny/json-schema-to-typescript/issues/274)) ([1d24618](https://github.com/bcherny/json-schema-to-typescript/commit/1d24618))

## 8.0.0

- Bugfix: Improve generated output when mixing nulls and unions ([#261](https://github.com/bcherny/json-schema-to-typescript/issues/261)) ([e144890](https://github.com/bcherny/json-schema-to-typescript/commit/e144890))

## 7.1.0

- Feat: Add `strictIndexSignatures` CLI option, defaulting to false ([#252](https://github.com/bcherny/json-schema-to-typescript/issues/252)) ([ddbd627](https://github.com/bcherny/json-schema-to-typescript/commit/ddbd627))

## 7.0.0

- Feat: Add support for `additionalItems` for tuple types ([b9c4bcb](https://github.com/bcherny/json-schema-to-typescript/commit/b9c4bcb))
- Feat: Add support for `minItems` and `maxItems` ([c5f4f03](https://github.com/bcherny/json-schema-to-typescript/commit/c5f4f03))

## 6.1.0

- Feat: Add `@tslint` directive to disable linting for generated files by default ([#192](https://github.com/bcherny/json-schema-to-typescript/issues/192)) ([57f759f](https://github.com/bcherny/json-schema-to-typescript/commit/57f759f))

## 6.0.0

- Bugfix: Improve generated type & interface names to take input casing into account ([#159](https://github.com/bcherny/json-schema-to-typescript/issues/159)) ([b7737b7](https://github.com/bcherny/json-schema-to-typescript/commit/b7737b7))

## 5.7.0

- Feat: Add `tsType` schema extension to allow custom TypeScript types ([#168](https://github.com/bcherny/json-schema-to-typescript/issues/168)) ([f1f4030](https://github.com/bcherny/json-schema-to-typescript/commit/f1f4030))
- Feat: Add support for passing custom options when resolving `$ref`s ([#180](https://github.com/bcherny/json-schema-to-typescript/issues/180)) ([8599262](https://github.com/bcherny/json-schema-to-typescript/commit/8599262))
- Feat: Improve error output for certain kinds of errors ([#188](https://github.com/bcherny/json-schema-to-typescript/issues/188)) ([25ef03b](https://github.com/bcherny/json-schema-to-typescript/commit/25ef03b))

## 5.6.0

- Feat: Add declarations for tuple types ([#184](https://github.com/bcherny/json-schema-to-typescript/issues/184)) ([923dbfc](https://github.com/bcherny/json-schema-to-typescript/commit/923dbfc))

## 5.4.0

- Feat: Add partial support for `patternProperties` ([fc8540f](https://github.com/bcherny/json-schema-to-typescript/commit/fc8540f))
- Feat: Add declarations for enums referenced by arrays ([#146](https://github.com/bcherny/json-schema-to-typescript/issues/146)) ([9167902](https://github.com/bcherny/json-schema-to-typescript/commit/9167902))

## 5.3.0

- Feat: Add support for passing options in CLI ([83e4a29](https://github.com/bcherny/json-schema-to-typescript/commit/83e4a29))

## 5.2.0

- Feat: Add support for generating typings from `definitions` that are not directly referenced by a schema ([#133](https://github.com/bcherny/json-schema-to-typescript/issues/133)) ([9187237](https://github.com/bcherny/json-schema-to-typescript/commit/9187237))
- Feat: Add support for generating typings from `patternProperties` ([#124](https://github.com/bcherny/json-schema-to-typescript/issues/124)) ([7d864b9](https://github.com/bcherny/json-schema-to-typescript/commit/7d864b9))

## 5.0.0

- Feat: Use [Prettier](https://prettier.io) for code formatting ([#118](https://github.com/bcherny/json-schema-to-typescript/issues/118)) ([f59a837](https://github.com/bcherny/json-schema-to-typescript/commit/f59a837))
- Tests: Use [Ava Snapshot testing](https://github.com/avajs/ava#snapshot-testing) for testing output ([#45](https://github.com/bcherny/json-schema-to-typescript/issues/45)) ([43484fc](https://github.com/bcherny/json-schema-to-typescript/commit/43484fc))
