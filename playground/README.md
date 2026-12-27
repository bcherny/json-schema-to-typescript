# Playground

The page at [bcherny.github.io/json-schema-to-typescript](https://bcherny.github.io/json-schema-to-typescript/): JSON Schema on the left, our types on the right as you type.

```sh
bun install && bun run build:server   # in the folder above: the page runs the library from its dist/
cd playground
bun install
bun start                             # http://localhost:8080, built again each time you load it
```

| File | What it does |
|-|-|
| [main.ts](src/main.ts) | The page: controls, examples, errors |
| [editors.ts](src/editors.ts) | The two [CodeMirror](https://codemirror.net) editors |
| [compiler.ts](src/compiler.ts), [worker.ts](src/worker.ts) | Compile in a [web worker](https://developer.mozilla.org/docs/Web/API/Web_Workers_API), so that typing never waits. One that hangs is replaced |
| [link.ts](src/link.ts) | Keeps the schema and the options in the address |
| [options.ts](src/options.ts) | The options that have a control. Add one here |
| [playground.test.ts](playground.test.ts) | Tests, which `bun run test` in the folder above runs too |

[playground.yml](../.github/workflows/playground.yml) puts it on GitHub Pages with each change to master. GitHub [redirects](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/about-custom-domains-and-github-pages) that address to the account's own domain, but always link to github.io.

## Links come from strangers

- Show what is in a schema, or made from it, as text. Never as HTML, and never run it. The page's [Content-Security-Policy](src/index.html) is a second line of defense.
- Opening a link sends no request to another site. A `$ref` to a URL is downloaded only after a click, for each site.
- A link sets only the options in [options.ts](src/options.ts).
