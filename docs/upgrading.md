# Upgrading to version 19

You can go to version 19 in one step, from any version. If you have version 18, most of your types stay the same. If you have an older one, the generated types now follow the JSON Schema specification more closely, so your code may get type errors.

1. Update to Node.js 22.19 or later, and TypeScript 4.4 or later.
2. Install version 19:

   ```sh
   npm install json-schema-to-typescript@19
   ```

3. Delete the generated files, and generate them again. If you get an error, see [Errors when you generate types](#errors-when-you-generate-types).
4. Check your code with `tsc`. If you get errors, see [Errors in your code](#errors-in-your-code).
5. Did you have two types like `Address` and `Address1`, or one with the name of a URL that ends in `address.json`? Then check where your code uses `Address`. It can now be the other type, and TypeScript may not report that.

Also:

- If you come from version 8 or older, types that were `any` are now `unknown`. To keep `any`, set the option `unknownAny: false`.
- If you publish the generated types in a package, release a new major version of it. Your users' code can break too.
- If you can't update Node.js yet, use version 16: `npm install json-schema-to-typescript@16`.
- You can remove the option `format` (`--no-format`). It has no effect anymore.

## If a bot's pull request fails

Dependabot and Renovate only change the version. If your tests check that the generated files are up to date, they fail, because the new version writes those files differently. Generate them again on the bot's branch:

```sh
git fetch
git switch the-branch-of-the-pull-request
npm install
npm run generate # your own command that runs json2ts
git add --all
git commit --message "Generate the types again"
git push
```

Some files can get another path. So before you generate them again, delete the old ones.

## From version 18

Version 19 changes three defaults, and reads one more keyword:

| What changed | To get the old output |
|-|-|
| You also get types for `definitions` and `$defs` that nothing in the schema uses. | `--no-unreachableDefinitions` |
| In the types for an [OpenAPI](openapi.md) file, each object is a `type` and not an `interface`. | `--declarationStyle interface` |
| With the option `additionalProperties: false`, `{"type": "object", "properties": {}}` allows any property. That is what the [specification](https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.2.1) says. The type used to allow none. | Add `"additionalProperties": false` to that schema. |
| [`dependentSchemas`](json-schema.md), and `dependencies` that are schemas, are part of the type. An `interface` can become a union. | None. The old type accepted invalid data. |

## Errors when you generate types

| Error | What to do |
|-|-|
| `Unknown option` | That flag never did anything. Look for the right name in the [list of options](options.md). |
| `"strng" is not a type`, or another mistake in a schema | Fix the schema. Older versions didn't notice such mistakes. |
| `this version needs Node.js 22.19` | Update Node.js, also in your CI. Or use version 16: `npm install json-schema-to-typescript@16`. |
| `localhost:8080 is in a private network` | If you trust your schemas, [allow it](options.md#refs-to-localhost) with `$refOptions: {resolve: {http: {safeUrlResolver: false}}}`. |
| `There is no option $refOptions.…` | Remove it. These are [the options that still exist](options.md#refs-to-other-files). |
| `Cannot find module 'prettier'` or `'lodash'`, from your own code | Install it yourself. It used to come with this package. |

## Errors in your code

"Since" is the version that made the change.

| Error | Since | Why, and what to do |
|-|-|-|
| `has no exported member 'Address1'` | 17, 18 | A `$ref` with a description no longer makes a copy of the type. Use `Address`. If there are different types with that name, their names now say where they are, such as `HomeAddress`. |
| `has no exported member 'Symbol'`, or `Symbol` is now the built-in one | 17 | The names `Array`, `Map`, `Object`, `Promise`, `RegExp`, `Set` and `Symbol` now get a number, so that you can still use TypeScript's own. Use `Symbol1`, or change the schema's `title`. |
| `has no exported member 'HttpsExampleComOrderJson'` | 18 | If a schema's `$id` is a URL, the type now gets the name of its file or the end of the URL. Use `Order`. To keep the old name, make it the schema's `title`. |
| `has no exported member 'FamilyName'` | 18 | If a schema is only a simple type, such as `string`, its title is now a comment. Use `string`. To keep the name, move the schema to `definitions`. |
| `Cannot find module './types/address'` | 18 | If the input is a pattern such as `schemas/**/*.json`, the output now has the same directories as the input. Look in `types/v2/address`. |
| `has no exported member 'User'`, from `compileFromFile('user.schema.json')` | 18 | The name used to end at the first dot of the file's name. Use `UserSchema`. To keep `User`, make it the schema's `title`. |
| `Duplicate identifier 'PersonFriendsItem'`, where you put the output of several `compile()` calls into one file | 18 | The items of a list with `maxItems` can now have their own type. Its name starts with that of the type around them. Give each schema a different name, with its `title` or the name that you pass to `compile()`. If the schemas share definitions, use `json2ts -i schemas/ -o types.d.ts`, which writes each type once. |
| `Duplicate identifier 'Address'`, or `has already exported a member named 'Address'` for an `export * from` | 19 | You now also get types for definitions that nothing in the schema uses, and two files have one with the same name. Pass `--no-unreachableDefinitions`, or write [one output for all schemas](cli.md#many-schemas-one-output). |
| `Cannot find name 'Foo'`, in the generated file | 19 | A definition that nothing in the schema uses has `"tsType": "Foo"`. Import `Foo` in the [`bannerComment`](options.md), or pass `--no-unreachableDefinitions`. |
| `has no exported member 'Version'`, in one output for many schemas | 19 | Two schemas have a different definition called `Version`, and one of them used to be left out as nothing uses it. Import the new name, such as `OrderVersion`, or pass `--no-unreachableDefinitions`. |
| `Duplicate identifier 'Pet'`, where your code adds to an `interface Pet` from an OpenAPI file | 19 | `Pet` is now a `type`, which you can't add to. Write `type MyPet = Pet & {nickname: string}`, or pass `--declarationStyle interface`. |
| `An interface can only extend an object type` | 17, 18, 19 | The type is now a union (`A \| B`). Write `type Mine = Payment & {…}` instead of `interface Mine extends Payment {…}`. |
| `'x' is of type 'unknown'` | 17 | The schema doesn't say what type `x` has. The generated type used to be an object. Add a `type` to the schema, or check the value in your code. |
| `'x' is of type 'unknown'`, for a key that isn't in the schema | 18 | The types in `patternProperties` now only apply to keys that match the pattern. |
| `Type 'unknown' is not assignable`, for an item of a tuple | 17 | More items can follow the ones that a schema lists, of any type. If not in yours, such as the options of an ESLint rule, add `"additionalItems": false`. |
| `Type 'unknown' is not assignable`, for what is in a plain `{"type": "object"}`, with the option `additionalProperties: false` | 18 | The schema doesn't say what is in the object. The type used to be `{}`, and is now `{[k: string]: unknown}`. List the properties in the schema, or check the value in your code. |
| `Property 'x' is missing` | 17, 18, 19 | The schema requires `x`, but older versions missed that. It is in `required` and not in `properties`, or in `dependentRequired`, `dependentSchemas` or `if`. Add it to your value. |
| `missing the following properties from type 'Record<Shell, …>'` | 18 | The schema lists some values for `Shell`, and also allows any other string. The type used to be `string`, and now includes the listed values. Write `Record<string, …>`. |
| `Type 'null' is not assignable` | 16 | The schema says `nullable: true`, so the value can be `null`. Handle that in your code. |
| `does not exist on type 'never'` | 18 | Your code checks for a type that the schema doesn't allow, such as a number where the schema says `boolean`. Remove that check, or fix the schema. |
| `not assignable to type '{ [k: string]: never; }'`, or `to 'string' index type 'never'` | 17 | The schema allows no properties. It has `"additionalProperties": false`, or, in versions 17 and 18, an empty `properties` together with the option `additionalProperties: false`. The type used to be `{}`, which accepts almost anything. If the object can have properties, add `"additionalProperties": true` to the schema. |
| `Type 'unknown' is not assignable to type 'string \| … \| { [k: string]: unknown; }'`, with the option `additionalProperties: false` | 18 | Your schema has a property that can be any JSON value, with `{"type": "object"}` as one of the types. For that, the type used to be `{}`, which together with `null` accepts almost anything. Give your value the generated type instead of `unknown`, for example `JsonValue`. |
| `Index signature for type 'string' is missing in type 'Mine'` | 18 | A plain `{"type": "object"}` used to be `{}` with the option `additionalProperties: false`. It is now `{[k: string]: unknown}`, which doesn't accept an `interface`. Write `type Mine = {…}` instead of `interface Mine {…}`, or pass `{...mine}`. |
| `Type 'string \| undefined' is not assignable`, after `if ('path' in source)` | 18 | In a union, each type now also lists the properties that only the others have, as `path?: never`. Write `if (source.path !== undefined)`. |
| Many errors about `unknown`, and a type now has `[k: string]: unknown` although you set the option `additionalProperties: false` | 17 | The schema says `"unevaluatedProperties": true`, which allows any other property. Older versions ignored that. If you don't want that, remove it from the schema. |
| No error, but a script that edits the generated types changes nothing | 17 | The comment "This interface was referenced by … via the `definition` …" no longer exists. Look for the type's name instead, which you can choose with [`customName`](options.md). |
| `may only specify known properties`, in a type that is now a union | 18 | The schema has an `if`. For your value, its `then` or `else` says `"additionalProperties": false`, and doesn't list that property. Remove the property from your value, or fix the schema. |
| `not assignable to type 'never'` | 17, 18 | The schema doesn't allow that property, or not together with another one that you set. Remove it from your value, or fix the schema. |

## From json-schema-to-typescript-lite

`json-schema-to-typescript-lite` is a copy of version 15 without Prettier and Lodash. Version 19 doesn't need those either, so you can switch back:

1. Install `json-schema-to-typescript`, and import `compile` from `json-schema-to-typescript`.
2. If you don't want the comment at the top of the output, set the option `bannerComment: ''`.
3. Follow the steps at the top of this page.

## If a type is wrong

If a value is valid for your schema, but the new type doesn't accept it, please [report it](https://github.com/bcherny/json-schema-to-typescript/issues) with the schema.

The [changelog](../CHANGELOG.md) lists every change.
