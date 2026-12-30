import {marked} from 'marked'
import {findCode, readmeSection, REPOSITORY, toHTML} from './docs'
import {highlight} from './html'
import {firstPage} from './layout'
import {renderLive} from './live'
import type {Run} from './worker'

/** The first page of the manual. Its examples are those of the docs */
export async function homePage(run: Run): Promise<string> {
  const person = findCode('README.md', '"title": "Person"').text
  const code = (file: string, text: string) => {
    const {text: code, lang} = findCode(file, text)
    return `<div class="code"><pre><code>${highlight(code, lang ?? '')}</code></pre></div>`
  }
  const ada = findCode('docs/validators.md', '// ada.json').text.replace(/^.*\n/, '')
  const schema = findCode('docs/validators.md', '// person.json').text.replace(/^.*\n/, '')

  const types = await renderLive(
    {
      files: {'person.json': person},
      outputs: ['person.ts'],
      outputName: 'person.d.ts',
      mode: 'each',
      options: {},
      root: '',
      edits: [
        {label: 'Require the age', from: '"required": ["name"]', to: '"required": ["name", "age"]'},
        {
          label: 'Allow any other hair color',
          from: '{"enum": ["black", "brown", "blue"]}',
          to: '{"anyOf": [{"enum": ["black", "brown", "blue"]}, {"type": "string"}]}',
        },
        {
          label: 'Add up to two pets',
          from: '"name": {"type": "string"},',
          to: '"name": {"type": "string"},\n    "pets": {"type": "array", "maxItems": 2, "items": {"type": "string"}},',
        },
        {label: 'Make a typo', from: '"type": "integer"', to: '"type": "integr"'},
      ],
    },
    run,
  )
  const validators = await renderLive(
    {
      files: {'person.json': schema},
      outputs: ['person.ts'],
      mode: 'each',
      options: {validators: true},
      data: ada,
      dataFile: 'ada.json',
      root: '',
      edits: [
        {label: 'Add the name', from: '{"age"', to: '{"name": "Ada", "age"'},
        {label: 'Fix the age', from: '"age": 36.5,', to: '"age": 36,'},
        {label: 'Fix the hair color', from: '"hairColor": "red"', to: '"hairColor": "brown"'},
      ],
    },
    run,
  )
  const main = `<h1>json-schema-to-typescript</h1>
      <p><a href="https://json-schema.org">JSON Schema</a> is a format that describes what JSON data looks like. This tool reads a schema and writes the TypeScript types for it:</p>
      <div class="code"><pre class="shell"><code>${highlight('npx json-schema-to-typescript person.json', 'sh')}</code></pre></div>
      <p>Edit this schema, and the type changes with it. Or try one of these changes:</p>
      ${types}

      <h2>Check data</h2>
      <p>TypeScript doesn't check the data that your program reads from a file or an API. With <code class="short">--validators</code>, you also get functions that do. Here, the data has three mistakes. <a href="docs/validators/">More about validators</a></p>
      ${validators}

      <h2>Web APIs</h2>
      <p>An <a href="https://www.openapis.org">OpenAPI</a> file describes a web API. From one, you get types for each request and response. A client such as <a href="https://openapi-ts.dev/openapi-fetch/">openapi-fetch</a> can use them. <a href="docs/openapi/">More about OpenAPI</a></p>
      ${code('docs/openapi.md', 'client.GET')}

      <h2>In a project</h2>
      <p>List your schemas in a <a href="docs/cli/#config-file">config file</a>. Then one command generates all types:</p>
      ${code('docs/cli.md', 'npx json2ts --check  #')}
      <p>If you use Vite, there is a <a href="docs/cli/#with-vite">plugin</a>. To start, <a href="docs/#installation">install the package</a>.</p>

      <h2>Who uses it</h2>
      ${toHTML(marked.lexer(readmeSection('Who uses it')), 'README.md', '')}
      <footer>
        <span>Version __VERSION__, MIT license</span>
        <a href="${REPOSITORY}/issues">Report a problem</a>
        <a href="https://www.npmjs.com/package/json-schema-to-typescript">npm</a>
      </footer>`
  return firstPage(main, 'Generates TypeScript types from JSON Schema and OpenAPI files. Try it in your browser.')
}
