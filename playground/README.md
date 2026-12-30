# Website

[bcherny.github.io/json-schema-to-typescript](https://bcherny.github.io/json-schema-to-typescript/): the docs, with examples that you can edit, and the [playground](https://bcherny.github.io/json-schema-to-typescript/playground/). Both run the library in the browser.

```sh
bun install && bun run build:server   # in the folder above: the pages run the library from its dist/
cd playground
bun install
bun start                             # http://localhost:8080, built again each time you load a page
```

[playground.yml](../.github/workflows/playground.yml) puts it on GitHub Pages with each change to master. GitHub [redirects](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/about-custom-domains-and-github-pages) that address to the account's own domain, but always link to github.io.

## The docs

To change a page, change its file in [docs/](../docs), or the [README](../README.md) for "Get started". What makes an example editable is its Markdown:

- A `json` block with the `ts` that it gives below it. If the blocks name their files (`// schemas/person.json`), the last command above says which options to use.
- A `json` block with a `ValidationError: …` below it. That is data, for the schema above it.
- A row in the tables of options and keywords. Its example is in [tryouts.ts](pages/tryouts.ts). A new row needs one, or the tests fail.

| File | What it does |
|-|-|
| [pages/docs.ts](pages/docs.ts), [pages/home.ts](pages/home.ts) | Make the pages, when you build the site |
| [llms.txt](https://llmstxt.org), and each page as Markdown | For coding agents. [pages/docs.ts](pages/docs.ts) makes them from the same files |
| [src/live.ts](src/live.ts) | Makes the examples editable |
| [src/search.ts](src/search.ts) | The search |
| [src/memoryFiles.ts](src/memoryFiles.ts) | Lets the library read files in a browser, for examples with several schemas |
| [site.test.ts](site.test.ts) | Tests: `bun test site.test.ts` |

## Style

The site is a manual, and looks like one. The first page is a page of the manual too.

- Only code has colors, the ones that TypeScript has in Visual Studio. Everything else is black, white or grey.
- No rounded corners, shadows or boxes. Use a line where two things meet.
- Use the sizes and spaces that [site.css](src/site.css) lists at its top.
- Write for a reader who has never heard of this library: short sentences, and an example where one says it better. Say what something does before you name it. No passive voice.

## The playground

| File | What it does |
|-|-|
| [src/main.ts](src/main.ts) | The page: controls, examples, errors |
| [src/editors.ts](src/editors.ts) | The two [CodeMirror](https://codemirror.net) editors, which the docs use too |
| [src/compiler.ts](src/compiler.ts), [src/worker.ts](src/worker.ts) | Compile in a [web worker](https://developer.mozilla.org/docs/Web/API/Web_Workers_API), so that typing never waits. It replaces one that hangs |
| [src/link.ts](src/link.ts) | Keeps the schema and the options in the address |
| [src/options.ts](src/options.ts) | The options that have a control. Add one here |
| [playground.test.ts](playground.test.ts) | Tests, which `bun run test` in the folder above runs too |

### Links come from strangers

- Show what is in a schema, or made from it, as text. Never as HTML, and never run it. The page's [Content-Security-Policy](src/index.html) is a second line of defense.
- Only the docs run the generated code, [to check data](src/check.ts), since their links can't hold a schema. Keep it that way.
- Opening a link sends no request to another site. The playground downloads a `$ref` to a URL only after a click, for each site.
- A link sets only the options in [src/options.ts](src/options.ts).
