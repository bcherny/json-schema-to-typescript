import {marked} from 'marked'
import {findCode, MENU, readmeSection, REPOSITORY, toHTML} from './docs'
import {escape, highlight} from './html'
import {layout} from './layout'
import {renderLive} from './live'
import type {Run} from './worker'

/** The front page: what the library does, shown by doing it. Its examples are those of the docs */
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
  const body = `    <main id="content">
      <h1>JSON Schema in, TypeScript out</h1>
      <p>Turn your JSON Schema and OpenAPI files into TypeScript types, and into code that checks data against them.</p>
      <div class="code"><pre class="shell"><code>${highlight('npx json-schema-to-typescript person.json', 'sh')}</code></pre></div>
      ${types}

      <h2>Check data while your program runs</h2>
      <p>Types are gone at run time. With <a href="docs/validators/">validators</a>, each type comes with code that tells whether a request or a file fits it. This example runs that code.</p>
      ${validators}

      <h2>Type a whole API</h2>
      <p>Pass an <a href="docs/openapi/">OpenAPI</a> document, and your calls are checked and their results have types.</p>
      ${code('docs/openapi.md', 'client.GET')}

      <h2>Keep the types up to date</h2>
      <p>List your schemas once in a <a href="docs/cli/#config-file">config file</a>. There is a <a href="docs/cli/#with-vite">Vite plugin</a> too.</p>
      ${code('docs/cli.md', 'npx json2ts --check  #')}

      <h2>Docs</h2>
      <ul class="docs">${MENU.map(
        _ =>
          `<li><a href="${_.path}">${escape(_.title)}</a><span>${toHTML(marked.lexer(_.description), 'README.md', '').replace(/<\/?(p|a)\b[^>]*>/g, '')}</span></li>`,
      ).join('')}</ul>

      <h2>Who uses it</h2>
      ${toHTML(marked.lexer(readmeSection('Who uses it')), 'README.md', '')}
      <footer>
        <span>MIT license, version __VERSION__</span>
        <a href="${REPOSITORY}/blob/master/CHANGELOG.md">Changelog</a>
        <a href="${REPOSITORY}/issues">Issues</a>
        <a href="https://www.npmjs.com/package/json-schema-to-typescript">npm</a>
      </footer>
    </main>`
  return layout({
    title: 'json-schema-to-typescript: JSON Schema in, TypeScript out',
    description:
      'Turn JSON Schema and OpenAPI into TypeScript types, and into code that checks data. Try it on the page.',
    root: '',
    kind: 'home',
    body,
  })
}
