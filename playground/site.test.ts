import {afterAll, beforeAll, describe, expect, test} from 'bun:test'
import {existsSync, readdirSync} from 'fs'
import {join} from 'path'
import type {Rendered} from './pages/docs'
import {KEYWORDS, OPTIONS, OPTIONS_WITHOUT, toJSON} from './pages/tryouts'
import type {Run} from './pages/worker'
import {movedTo} from './src/address'
import {find} from './src/search'

// `bun run test` in the folder above runs this too, where what the pages are made with isn't installed
const suite = existsSync(join(import.meta.dir, 'node_modules')) ? describe : describe.skip

suite('the docs', () => {
  let pages: Rendered[]
  let home: string
  let run: Run
  let stop = () => {}
  beforeAll(async () => {
    const [{PAGES, renderPage}, {homePage}, {startWorker}] = await Promise.all([
      import('./pages/docs'),
      import('./pages/home'),
      import('./pages/worker'),
    ])
    ;({run, stop} = await startWorker())
    pages = await Promise.all(PAGES.map(_ => renderPage(_, run)))
    home = await homePage(run)
  }, 60_000)
  afterAll(() => stop())

  test('each file has a page', () => {
    const files = readdirSync(join(import.meta.dir, '../docs')).map(_ => `docs/${_}`)
    expect(pages.map(_ => _.file).sort()).toEqual(['README.md', ...files].sort())
  })

  test('coding agents get a list of the docs as Markdown, whose links work', async () => {
    const {llmsTxt, PAGES, SITE, toMarkdown} = await import('./pages/docs')
    const files = PAGES.map(toMarkdown)
    const headings = new Map(files.map((_, i) => [_.path, new Set(pages[i]!.html.match(/(?<= id=")[^"]+/g))]))
    const links = [llmsTxt(), ...files.map(_ => _.text.replace(/^ *```[^]*?^ *```$/gm, ''))]
      .flatMap(_ => [..._.matchAll(/\]\(([^)\s]+)\)/g)].map(_ => _[1]!))
      .filter(_ => _.startsWith(SITE))
    expect(links.length).toBeGreaterThan(files.length)
    const isBroken = (link: string) => {
      const [path, hash] = link.slice(SITE.length).split('#')
      return path !== '' && path !== 'playground/' && !(hash ? headings.get(path!)?.has(hash) : headings.has(path!))
    }
    expect(links.filter(isBroken)).toEqual([])
  })

  test('links lead to a page and a heading that are there', () => {
    const idsIn = (html: string) => new Set([...html.matchAll(/ id="([^"]+)"/g)].map(_ => _[1]!))
    const ids = new Map([
      ['', idsIn(home)],
      ['playground/', new Set()],
      ...pages.map(_ => [_.path, idsIn(_.html)] as const),
    ])
    const broken = [{path: '', html: home}, ...pages].flatMap(({path, html}) =>
      [...html.matchAll(/ href="([^"]*)"/g)]
        .map(([, href]) => new URL(href!, `http://site/${path}`))
        .filter(({host, pathname, hash}) => {
          const page = pathname.slice(1)
          const isKnown = ids.get(page)?.has(decodeURIComponent(hash.slice(1)))
          return (
            host === 'site' &&
            !/\.\w+$/.test(page) &&
            !(isKnown || (ids.has(page) && (!hash || page === 'playground/')))
          )
        })
        .map(_ => `${path || 'the front page'} links to ${_.pathname}${_.hash}`),
    )
    expect(broken).toEqual([])
  })

  test('each option and keyword has an example, or says why not', () => {
    const rows = (file: string, table: RegExp) => {
      const {html} = pages.find(_ => _.file === file)!
      const tables = html.split('<table').filter(_ => table.test(_))
      return tables.flatMap(_ => [..._.matchAll(/<tr id=/g)]).length
    }
    const {sections} = pages.find(_ => _.file === 'docs/options.md')!
    const options = sections.filter(_ => _.level === 9 && !/^(resolve|parse|dereference)\./.test(_.title))
    expect(options.map(_ => _.title).sort()).toEqual([...Object.keys(OPTIONS), ...OPTIONS_WITHOUT].sort())
    const keywords = pages.find(_ => _.file === 'docs/json-schema.md')!.sections.filter(_ => _.level === 9)
    expect(keywords.map(_ => _.title).sort()).toEqual(Object.keys(KEYWORDS).sort())
    expect(rows('docs/json-schema.md', /class="try"/)).toBe(keywords.length)
  })

  const example = {outputs: ['a.ts'], mode: 'each' as const}

  test('the example of each option shows what it does', async () => {
    const same: string[] = []
    for (const [key, {schema, options = {}, value}] of Object.entries(OPTIONS)) {
      const files = {'a.json': JSON.stringify(schema)}
      const [without, together] = await Promise.all([
        run({...example, files, options}),
        run({...example, files, options: {...options, [key]: value}}),
      ])
      if (without.outputs['a.ts'] === together.outputs['a.ts']) {
        same.push(key)
      }
    }
    expect(same).toEqual([])
  })

  test('data is checked with the validators', async () => {
    const files = {'a.json': '{"title": "Person", "type": "object", "properties": {"age": {"type": "integer"}}}'}
    const options = {validators: true}
    const check = async (data: string) => (await run({...example, files, options, data})).check
    expect(await check('{"age": 36}')).toEqual({type: 'Person'})
    expect(await check('{"age": 36.5}')).toEqual({
      type: 'Person',
      error: 'ValidationError: Not a valid Person: age must be an integer',
    })
    expect(await check('{')).toMatchObject({error: expect.stringMatching(/^SyntaxError/)})
  })

  test('mistakes have their place in the file', async () => {
    const text = '{\n  "properties": {"a": {"type": "strng"}}\n}'
    const files = {'b.json': '{}', 'schemas/a.json': text}
    const error = run({outputs: ['a.ts', 'b.ts'], mode: 'each', files, options: {}})
    const {offset, length, file} = JSON.parse((await error.catch(_ => _.message)).replace(/^.*?: /, '')).response
      .problem
    expect([file, text.slice(offset, offset + length)]).toEqual(['schemas/a.json', '"strng"'])
    const typo = {'address.json': '{}', 'a.json': '{"properties": {"a": {"$ref": "adress.json"}}}'}
    const missing = run({outputs: ['a.ts', 'b.ts'], mode: 'each', files: typo, options: {}})
    expect(await missing.catch(_ => _.message)).toContain('Did you mean \\"address.json\\"?')
  })

  test('an edit to try changes one file, and only where it says', () => {
    for (const example of home.split('data-example=').slice(1)) {
      const code = example.replace(/<[^>]+>/g, '')
      for (const [, from, to] of example.matchAll(/data-from="([^"]*)" data-to="([^"]*)"/g)) {
        expect([code.split(from!).length - 1, code.split(to!).length - 1]).toEqual([1, 0])
      }
    }
  })

  test('code keeps its text, and each line says how far it is indented', async () => {
    const {highlight} = await import('./pages/html')
    const code = '// a.json\n{\n\n  "a": [\n    1]\n}'
    for (const language of ['json', 'sh']) {
      const html = highlight(code, language)
      expect(html.replace(/<[^>]+>/g, '').replaceAll('&quot;', '"')).toBe(code)
      expect([...html.matchAll(/class="line"( style="--indent: (\d+)")?/g)].map(_ => _[2] ?? '0').join('')).toBe(
        '000240',
      )
    }
  })

  test('the search finds options, keywords and headings', () => {
    const sections = pages.flatMap(_ => _.sections)
    expect(find(sections, 'readonly')[0]!.url).toBe('docs/options/#readonly')
    expect(find(sections, 'vite plugin').map(_ => _.url)).toContain('docs/cli/#with-vite')
    expect(find(sections, 'nonexistent')).toEqual([])
    expect(find(sections, ' ')).toEqual([])
    expect(sections.filter(_ => /<\/|class=/.test(_.text)).map(_ => _.url)).toEqual([])
  })
})

test('examples are laid out without changing them', () => {
  for (const {schema} of [...Object.values(OPTIONS), ...Object.values(KEYWORDS)]) {
    expect(JSON.parse(toJSON(schema))).toEqual(schema)
  }
})

test('old links to the playground still lead there', () => {
  const site = 'https://borischerny.com/json-schema-to-typescript/'
  for (const hash of ['#code=q1Yq_w&readonly=true', '#example=compose', '#schema=%7B%22a%22:%20%22b&c=1%22%7D']) {
    expect(movedTo(site + hash, true)).toBe(`${site}playground/${hash}`)
    expect(movedTo(site.replace('https', 'http') + hash, true)).toBe(`${site}playground/${hash}`)
    expect(movedTo(`${site}playground/${hash}`, false)).toBeUndefined()
  }
  expect(movedTo(site, true)).toBeUndefined()
  expect(movedTo('http://localhost:8080/', true)).toBeUndefined()
  expect(movedTo('http://borischerny.com/json-schema-to-typescript/docs/cli/#options', false)).toBe(
    `${site}docs/cli/#options`,
  )
})
