# Upgrading to version 18

From version 9 or later, in one step. (From an older one too, but what was `any` is then `unknown`. To keep `any`, set the option `unknownAny: false`.) Your generated types will change, because each version follows the JSON Schema specification more closely.

1. Update to Node.js 22.19 and TypeScript 4.4, or later.
2. Install version 18:

   ```sh
   npm install json-schema-to-typescript@18
   ```

3. Delete the generated files, and generate them again. If that fails, see [Errors when you generate types](#errors-when-you-generate-types).
4. Compile your code. If that fails, see [Errors in your code](#errors-in-your-code).
5. Check where you use `Address` if you also had `Address1`, or a type named after a URL that ends in `address.json`. It can now be the other type, and your code may still compile.

If you publish the generated types, removed and renamed ones break your users' code too, so release a new major version.

If you can't update Node.js yet, stay on version 16: `npm install json-schema-to-typescript@16`.

## Errors when you generate types

| What you see | What to do |
|-|-|
| `Unknown option: --no-format` | Remove it. The output is always laid out. |
| `Unknown option`, for another flag | It never had an effect. Look for the right name in the [list of options](options.md). |
| `"strng" is not a type`, or another mistake in a schema | Fix the schema at the line shown. Older versions let these mistakes through. |
| `localhost:8080 is in a private network` | If you trust your schemas, [allow it](options.md#refs-to-localhost) with `$refOptions: {resolve: {http: {safeUrlResolver: false}}}`. |
| `There is no option $refOptions.…` | Remove it. See [the options that are left](options.md#refs-to-other-files). |
| `Cannot find module 'prettier'` or `'lodash'`, from your own code | Install it. It used to come with this package. |

## Errors in your code

| What you see | Since | Why, and what to do |
|-|-|-|
| `has no exported member 'Address1'` | 17, 18 | A `$ref` with a description no longer copies the type: use `Address`. Different types that want the same name are now called after their place, such as `HomeAddress`. |
| `has no exported member 'Symbol'`, or `Symbol` is now the built-in one | 17 | `Array`, `Map`, `Object`, `Promise`, `RegExp`, `Set` and `Symbol` get a number, so that they don't hide the built-in type: use `Symbol1`, or change the schema's `title`. |
| `has no exported member 'HttpsExampleComOrderJson'` | 18 | A type is no longer named after a whole URL in `$id`, but after its file or the end of the URL: use `Order`. To keep a name, set it as the schema's `title`. |
| `has no exported member 'FamilyName'` | 18 | The title of a plain type, such as `string`, is now a comment. Use `string`, or move the schema to `definitions` to keep the name. |
| `Cannot find module './types/address'` | 18 | With a glob, the output keeps your folders: look in `types/v2/address`. |
| `has no exported member 'User'`, from `compileFromFile('user.schema.json')` | 18 | A dot no longer cuts off the name: use `UserSchema`. To keep `User`, set it as the schema's `title`. |
| `Duplicate identifier 'PersonFriendsItem'`, where you put the output of several `compile()` calls into one file | 18 | The items of an array with `maxItems` can get a type of their own, named after the type around them. Give each schema its own name: its `title` or, without one, the name you pass to `compile()`. For schemas that share definitions, use `json2ts -i schemas/ -o types.d.ts`, which writes each type once. |
| `An interface can only extend an object type` | 17, 18 | The type is now a union. Write `type Mine = Payment & {…}` instead of `interface Mine extends Payment {…}`. |
| `'x' is of type 'unknown'` | 17 | The schema doesn't say what type `x` is. It used to be an object. Add a `type`, or check the value in your code. |
| `'x' is of type 'unknown'`, for a key that isn't in the schema | 18 | `patternProperties` now only give a type to the keys that match. |
| `Type 'unknown' is not assignable`, for an item of a tuple | 17 | A list of `items` allows more items after it. If yours doesn't, such as the options of an ESLint rule, add `"additionalItems": false`. |
| `Type 'unknown' is not assignable`, for what is in a plain `{"type": "object"}`, with the option `additionalProperties: false` | 18 | The schema doesn't say what is in the object. Its type used to be `{}`, which hid that, and is now `{[k: string]: unknown}`. Say more in the schema, or check the value in your code. |
| `Property 'x' is missing` | 17, 18 | The schema requires `x`, in `required` without a place in `properties`, or in `dependentRequired` or `if`. Add it to your value. |
| `missing the following properties from type 'Record<Shell, …>'` | 18 | `Shell` lists some values and also allows any other string, and is no longer just `string`. Write `Record<string, …>`, which is what it was. |
| `Type 'null' is not assignable` | 16 | The schema says `nullable: true`. Handle `null`. |
| `does not exist on type 'never'` | 18 | Your code tests for a type that the schema doesn't allow, such as a number where it says `boolean`. Remove the test, or fix the schema. |
| `not assignable to type '{ [k: string]: never; }'`, or `to 'string' index type 'never'` | 17 | The schema allows no keys: it has `"additionalProperties": false`, or an empty `properties` with the option `additionalProperties: false`. It used to be `{}`, which takes almost any value. If it should allow keys, add `"additionalProperties": true` to it. |
| `Type 'string \| undefined' is not assignable`, after `if ('path' in source)` | 18 | Each type of a union now lists what only the others have, as `path?: never`. That can make the file longer. Write `if (source.path !== undefined)`. |
| Many errors about `unknown`, and a type now has `[k: string]: unknown` although you set the option `additionalProperties: false` | 17 | The schema says `"unevaluatedProperties": true`, which allows any other key and used to be ignored. If it shouldn't, remove that from the schema. |
| No error, but a script that edits the generated types changes nothing | 17 | The comment "This interface was referenced by … via the `definition` …" is gone. Look for the type's name instead, or choose the name with [`customName`](options.md). |
| `'format' does not exist in type 'Partial<Options>'` | 18 | Remove `format`. The output is always laid out. |
| `may only specify known properties`, in a type that is now a union | 18 | The `then` or `else` that applies has `"additionalProperties": false` and doesn't list that key. Remove it from your value, or fix the schema. |
| `not assignable to type 'never'` | 17, 18 | The schema doesn't allow the property, or not together with the others. Remove it from your value, or fix the schema. |

## From json-schema-to-typescript-lite

That package leaves out Prettier and Lodash. Version 18 doesn't need them either, so you can go back to this one:

1. Install this package, and import `compile` from `json-schema-to-typescript`.
2. To leave out the comment at the top of the output, as before, set the option `bannerComment: ''`.
3. Follow the steps at the top. It is based on version 15.

## If a type is wrong

If a value is valid for your schema and the new type rejects it, please [report it](https://github.com/bcherny/json-schema-to-typescript/issues) with the schema.

For every change, see the [changelog](../CHANGELOG.md).
