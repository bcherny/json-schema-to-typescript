# Validators

Types are gone when your program runs, so they can't tell whether a request or a file has the right shape. With `--validators`, the output also has the code that checks it. For this schema:

```json
// person.json
{
  "title": "Person",
  "type": "object",
  "properties": {
    "name": {"type": "string"},
    "age": {"type": "integer"},
    "hairColor": {"enum": ["black", "brown", "blue"]}
  },
  "required": ["name"],
  "additionalProperties": false
}
```

```sh
npx json2ts -i person.json -o person.ts --validators
```

In a [config file](cli.md#config-file) or in code, set `validators: true`.

Each type then comes with a value of the same name. The file needs no package at run time, and is a `.ts` file, because a `.d.ts` file can't have code in it.

```ts
import {readFileSync} from 'node:fs'
import {Person} from './person.js'

const data: unknown = JSON.parse(readFileSync('ada.json', 'utf8'))

const person = Person.parse(data) // a Person, or it throws
if (Person.is(data)) {
  console.log(data.name) // data is a Person here
}
for (const {path, message} of Person.errors(data)) {
  console.log(path, message) // ['age'] 'must be an integer'
}
```

`parse` returns the same object. If the data is wrong, it throws an error that says all that is wrong, with the list in its `issues`:

```json
// ada.json
{"age": 36.5, "hairColor": "red"}
```

```
ValidationError: Not a valid Person:
- name is required
- age must be an integer
- hairColor must be one of "black", "brown", "blue"
```

Libraries that take any [Standard Schema](https://standardschema.dev), such as tRPC and TanStack Form, take a validator as it is.

This is experimental: its output may still change in a minor version.

## Where the type and the check can differ

A validator checks what the schema says. The type can say something else:

- **No `"type": "object"`.** `{"properties": …}` alone also allows a string or `null`, by [the specification](https://json-schema.org/understanding-json-schema/reference/object). The type says it's an object, so add the `type`.
- **`tsType` and `formatTypes`.** Data isn't converted. If they make a date a `Date`, it is still a string.
- **`additionalProperties: false`, the option.** It only changes the types. Write `"additionalProperties": false` in the schema.

## Formats

These values of `format` are checked: `date`, `date-time`, `time`, `email`, `uri` and `uuid`. Dates and times are as in [RFC 3339](https://www.rfc-editor.org/rfc/rfc3339#section-5.6), so a time needs a time zone: `2026-12-30T12:00:00Z`. For others, use a `pattern`.

If your schema's `$schema` is draft 2019-09 or later, formats are **not** checked, because [the specification](https://json-schema.org/draft/2020-12/json-schema-validation#section-7.2.1) wants that off by default. The same goes for [OpenAPI](openapi.md#check-requests-and-responses). Turn it on with `--validateFormats` (`validateFormats: true`), or off for every draft with `--no-validateFormats`.

## Schemas that you didn't write

The output is code that runs, so nothing in a schema can add code to it. A `tsType` can only be a simple type, such as `Map<string, Date>` or `import('./my-types').MyType`. Others are an error, and so is one with a comment.

A `pattern` runs as it is written. Some take very long for the wrong text, such as `^(a+)+$`. Give these a `maxLength` in the same schema: it is checked first.

## What it can't do yet

- It needs an output for each schema, so it can't be combined with `--imports`, or with [one output for many schemas](cli.md#many-schemas-one-output).
- TypeScript enums (`tsEnumNames`) have no validator, since the name is taken. Types that contain them do.
- A type has no validator if it stands for several schemas that allow different values, such as two strings of which one has a `pattern`. A comment in the output names each such type.
- A `$ref` that leads back to itself for the same value, such as `{"anyOf": [{"$ref": "#"}]}`, is an error.
