import {readFileSync} from 'node:fs'
import {posix} from 'node:path'
import {marked, Marked, type Token, type Tokens} from 'marked'
import {escape, highlight} from './html'
import {type Live, renderLive} from './live'
import {KEYWORDS, OPTIONS, toJSON, type Tryout} from './tryouts'
import type {Run} from './worker'

/*
 * Makes pages of README.md and docs/*.md, which are written to be read as they are. What makes an example live is that
 * the docs show a schema and then what it gives, which test/docs.test.ts checks.
 */

export const REPOSITORY = 'https://github.com/bcherny/json-schema-to-typescript'

/** The folder that the docs are in */
const SOURCE = posix.join(import.meta.dir, '../..')

export interface Page {
  /** In the repository, such as `docs/cli.md` */
  file: string
  /** Its address on the site, such as `docs/cli/` */
  path: string
  /** In the menu */
  title: string
  description: string
}

export interface Section {
  /** The page, and then the heading or the row of a table */
  page: string
  title: string
  /** From the site's root, with the `#` */
  url: string
  text: string
  level: number
}

export interface Rendered extends Page {
  html: string
  sections: Section[]
}

const read = (file: string) => readFileSync(posix.join(SOURCE, file), 'utf8')
export const readme = read('README.md')

/** The part of the README under a heading, without the heading */
export function readmeSection(heading: string): string {
  const part = readme.split(/^(?=## )/m).find(_ => _.startsWith(`## ${heading}\n`))
  if (!part) {
    throw new Error(`README.md has no section "${heading}", which the site needs`)
  }
  return part.slice(part.indexOf('\n') + 1).trim()
}

/** What the README lists under "Documentation", and before it how to start, which is a part of the README itself */
export const PAGES: Page[] = [
  {
    file: 'README.md',
    path: 'docs/',
    title: 'Get started',
    description: 'How to install it and generate your first types',
  },
  ...[...readmeSection('Documentation').matchAll(/^- \[(.+?)\]\(docs\/([\w-]+)\.md\)(?::? )(.+)$/gm)].map(
    ([, title, name, description]): Page => ({
      file: `docs/${name}.md`,
      path: `docs/${name}/`,
      title: title!,
      description: description![0]!.toUpperCase() + description!.slice(1),
    }),
  ),
  // (which "Get started" links to, so it isn't in the menu)
  {
    file: 'docs/alternatives.md',
    path: 'docs/alternatives/',
    title: 'Alternatives',
    description: 'How it compares with similar tools',
  },
]

export const MENU = PAGES.filter(_ => _.path !== 'docs/alternatives/')

const START = ['Installation', 'Usage', 'Alternatives']

export const SITE = 'https://bcherny.github.io/json-schema-to-typescript/'

export const markdownPath = ({path}: Page) => (path === 'docs/' ? 'docs/get-started.md' : path.replace(/\/$/, '.md'))

/** The page as Markdown, with links that work where the site serves it */
export function toMarkdown(page: Page): {path: string; text: string} {
  const text = sourceOf(page)
    .split(/(^ *```[^]*?^ *```$)/m)
    .map((part, i) => (i % 2 ? part : part.replace(/\]\(([^)\s]+)\)/g, (_, href) => `](${linkTo(href)})`)))
    .join('')
  function linkTo(href: string) {
    const url = toLink(href, page.file, SITE)
    const [address, hash] = url.split('#')
    const target = PAGES.find(({path}) => address === SITE + path)
    return target ? `${SITE}${markdownPath(target)}${hash ? `#${hash}` : ''}` : url
  }
  return {path: markdownPath(page), text: `${text.trim()}\n`}
}

/** A list of the docs for coding agents: https://llmstxt.org */
export function llmsTxt(): string {
  const list = PAGES.map(_ => `- [${_.title}](${SITE}${markdownPath(_)}): ${unlink(_.description)}`)
  return `# json-schema-to-typescript

> Generates TypeScript types from JSON Schema and OpenAPI files, and functions that check data against them.

If the package is installed, the docs for that version are in \`node_modules/json-schema-to-typescript/docs/\`.

## Docs

${list.join('\n')}

## Optional

- [Changelog](https://raw.githubusercontent.com/bcherny/json-schema-to-typescript/master/CHANGELOG.md): What changed in each version
`
}

const unlink = (markdown: string) => markdown.replace(/\[(.*?)\]\(.*?\)/g, '$1')

const sourceOf = ({file}: Page) =>
  file === 'README.md'
    ? `# Get started\n\n${START.map(_ => `## ${_}\n\n${readmeSection(_)}`).join('\n\n')}`
    : read(file)

/** As GitHub does it, so that the same links work there and here */
export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s/g, '-')
}

/** Without Markdown and HTML */
const plain = (tokens: Token[]): string =>
  tokens
    .map(_ =>
      _.type === 'br'
        ? ' '
        : _.type === 'html'
          ? ''
          : 'tokens' in _ && _.tokens
            ? plain(_.tokens)
            : 'text' in _
              ? _.text
              : '',
    )
    .join('')
    .replaceAll('&lt;', '<')

/** @param from the file that it is in */
export function toLink(href: string, from: string, root: string): string {
  if (/^[a-z]+:|^#/i.test(href)) {
    return href
  }
  const [path, hash] = href.split('#')
  const file = posix.join(posix.dirname(from), path!)
  const page = PAGES.find(_ => _.file === file)
  const end = hash === undefined ? '' : `#${hash}`
  return page ? `${root}${page.path}${end}` : `${REPOSITORY}/blob/master/${file}${end}`
}

/** HTML for Markdown from `file`, for a page that gets to the site's root with `root` */
export function toHTML(tokens: Token[], file: string, root: string): string {
  const renderer = new Marked({
    renderer: {
      heading({tokens, depth}) {
        const id = slug(plain(tokens))
        const content = this.parser.parseInline(tokens)
        return depth === 1
          ? `<h1>${content}</h1>\n`
          : `<h${depth} id="${id}">${content} <a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${depth}>\n`
      },
      link({href, tokens}) {
        const url = toLink(href, file, root)
        return `<a href="${escape(url)}">${this.parser.parseInline(tokens)}</a>`
      },
      // (a flag that breaks after its dashes is hard to read)
      codespan: ({text}) => `<code${text.length <= 32 ? ' class="short"' : ''}>${escape(text)}</code>`,
      code: ({text, lang}) =>
        `<div class="code"><pre${lang === 'sh' ? ' class="shell"' : ''}><code>${highlight(text, lang ?? '')}</code></pre></div>\n`,
    },
  })
  return renderer.parser(tokens as Token[])
}

export async function renderPage(page: Page, run: Run): Promise<Rendered> {
  const root = '../'.repeat(page.path.split('/').length - 1)
  const tokens = marked.lexer(sourceOf(page))
  await makeLive(tokens, root, run)
  const {html, sections} = await renderTables(tokens, page, root, run)
  return {...page, html, sections}
}

// Examples

interface Block {
  code: Tokens.Code
  /** Where it is */
  siblings: Token[]
}

function codeIn(tokens: Token[]): Block[] {
  return tokens.flatMap((token): Block[] =>
    token.type === 'code'
      ? [{code: token as Tokens.Code, siblings: tokens}]
      : token.type === 'list'
        ? (token as Tokens.List).items.flatMap(_ => codeIn(_.tokens))
        : [],
  )
}

/** The files in an example that has a comment with the path above each */
function filesIn(code: string): Record<string, string> {
  const [, ...parts] = code.split(/^\/\/ (\S+\.\w+)\n/m)
  return Object.fromEntries(parts.flatMap((path, i) => (i % 2 ? [] : [[path, parts[i + 1]!.trimEnd()]])))
}

/** What we generate imports nothing but types. Anything else is code to copy */
const isOutput = ({code: {lang, text}}: Block) => lang === 'ts' && !/^import (?!type )/m.test(text)

/** Replaces the schemas that have their output below them with an example to edit */
async function makeLive(tokens: Token[], root: string, run: Run): Promise<void> {
  const blocks = codeIn(tokens)
  const last = (before: number, lang: string) => blocks.slice(0, before).findLast(_ => _.code.lang === lang)
  const replace = async ({code}: Block, live: Omit<Live, 'root'>) => {
    const html = await renderLive({...live, root}, run)
    Object.assign(code, {type: 'html', text: html, block: true})
  }
  const drop = ({code}: Block) => Object.assign(code, {type: 'space'})
  const jobs: (() => Promise<void>)[] = []
  blocks.forEach((block, i) => {
    if (isOutput(block)) {
      const schema = last(i, 'json')!
      const {siblings} = block
      const from = siblings.indexOf(schema.code)
      const to = siblings.indexOf(block.code)
      const isNext = from >= 0 && siblings.slice(from + 1, to).every(_ => _.type === 'space' || _.type === 'code')
      const files = filesIn(schema.code.text)
      const isNamed = Object.keys(files).length > 0
      const live = isNamed
        ? {
            hasCommand: true,
            files,
            outputs: Object.keys(filesIn(block.code.text)),
            ...readCommand(last(i, 'sh')!.code.text),
          }
        : {files: {'example.json': schema.code.text}, outputs: ['example.ts'], mode: 'each' as const, options: {}}
      jobs.push(async () => {
        // (with text between the two, that is about the output: it stays, or the example goes there)
        await replace(isNamed && !isNext ? block : schema, live)
        if (isNext) {
          drop(block)
        }
      })
    } else if (/^ValidationError: /.test(block.code.text) && block.code.lang === '') {
      const data = last(i, 'json')!
      const schema = last(blocks.indexOf(data), 'json')!
      const [dataFile, text] = Object.entries(filesIn(data.code.text))[0]!
      const files = filesIn(schema.code.text)
      const live = {files, outputs: ['person.ts'], mode: 'each' as const, options: {validators: true}}
      jobs.push(async () => {
        await replace(data, {...live, data: text, dataFile})
        drop(block)
      })
    }
  })
  for (const job of jobs) {
    await job()
  }
}

/** `npx json2ts -i schemas/ -o types/ --imports` as the library takes it */
function readCommand(command: string): Pick<Live, 'mode' | 'options'> {
  const {imports, ...options} = Object.fromEntries(
    [...command.matchAll(/ --(no-)?([\w.]+)(?:=(\S+))?/g)].map(([, no, key, value]) => [key!, value ?? !no]),
  )
  return {mode: imports ? 'imports' : / -o \S+\.ts\b/.test(command) ? 'one' : 'each', options}
}

// Tables, and what there is to find on the page

async function renderTables(tokens: Token[], page: Page, root: string, run: Run) {
  const sections: Section[] = [{page: page.title, title: page.title, url: page.path, text: '', level: 1}]
  const html: string[] = []
  for (const token of tokens) {
    const {text} = sections.at(-1)!
    if (token.type === 'heading' && token.depth > 1) {
      const title = plain(token.tokens!)
      sections.push({page: page.title, title, url: `${page.path}#${slug(title)}`, text: '', level: token.depth})
    } else if (token.type !== 'table' && token.type !== 'html' && token.type !== 'heading') {
      sections.at(-1)!.text = `${text} ${textOf(token)}`.trim()
    }
    if (token.type !== 'table') {
      html.push(toHTML([token], page.file, root))
      continue
    }
    const table = token as Tokens.Table
    const tryouts = tryoutsFor(table)
    const isOptions = tryouts === OPTIONS
    const rows: string[] = []
    const used = new Set(sections.map(_ => _.url))
    const inline = (cell: Tokens.TableCell) =>
      toHTML([{type: 'text', raw: '', text: '', tokens: cell.tokens}], page.file, root)
    for (const row of table.rows) {
      const name = plain(row[0]!.tokens)
      let id = slug(name) || 'row'
      while (used.has(`${page.path}#${id}`)) {
        id += '-1'
      }
      used.add(`${page.path}#${id}`)
      const text = row
        .slice(1)
        .map(_ => plain(_.tokens))
        .join(' ')
      sections.push({page: page.title, title: name, url: `${page.path}#${id}`, text, level: 9})
      const tryout = tryouts && Object.hasOwn(tryouts, name) ? tryouts[name]! : undefined
      const button = tryout ? `<button type="button" class="try" aria-expanded="false">Try it</button>` : ''
      const action = tryouts ? `<td class="action">${button}</td>` : ''
      const cells = row.map(inline)
      rows.push(
        isOptions
          ? `<tr id="${id}"><th scope="row"><code>${escape(name)}</code><span class="type">${cells[1]}</span></th>` +
              `<td>${cells[3]}<p class="default">Default: ${cells[2]}</p></td>${action}</tr>`
          : `<tr id="${id}">${cells
              .map((cell, i) => {
                const label = escape(plain(table.header[i]!.tokens))
                return i
                  ? `<td${row.length > 2 ? ` data-label="${label}"` : ''}>${cell}</td>`
                  : `<th scope="row">${cell}</th>`
              })
              .join('')}${action}</tr>`,
      )
      if (tryout) {
        const {value} = tryout as {value?: unknown}
        const live = await renderLive(
          {
            files: {'example.json': toJSON(tryout.schema)},
            outputs: ['example.ts'],
            mode: 'each',
            options: tryout.options ?? {},
            toggle: isOptions ? {key: name, value} : undefined,
            root,
          },
          run,
        )
        rows.push(
          `<template><tr class="tryout"><td colspan="${isOptions ? 3 : table.header.length + 1}">${live}</td></tr></template>`,
        )
      }
    }
    const head = isOptions
      ? '<th scope="col">Option</th><th scope="col">What it does</th>'
      : table.header.map(_ => `<th scope="col">${inline(_)}</th>`).join('')
    const last = tryouts ? '<td></td>' : ''
    html.push(
      `<div class="table"><table class="${isOptions ? 'options' : ''}"><thead><tr>${head}${last}</tr></thead><tbody>${rows.join('\n')}</tbody></table></div>`,
    )
  }
  return {html: html.join('\n'), sections}
}

function tryoutsFor({header, rows}: Tokens.Table): Record<string, Tryout> | undefined {
  const names = rows.map(_ => plain(_[0]!.tokens))
  return plain(header[0]!.tokens) === 'key' && names.includes('additionalProperties')
    ? OPTIONS
    : /^(JSON Schema|Keyword)$/.test(plain(header[0]!.tokens))
      ? KEYWORDS
      : undefined
}

/** For the search */
function textOf(token: Token): string {
  if (token.type === 'html' || token.type === 'space') {
    return '' // (an example, or what one replaced)
  }
  if (token.type === 'list') {
    return (token as Tokens.List).items.map(textOf).join(' ')
  }
  if (token.type === 'code') {
    return token.lang === 'sh' ? token.text : ''
  }
  return 'tokens' in token && token.tokens
    ? token.tokens.map(_ => ('tokens' in _ && _.tokens ? plain(_.tokens) : textOf(_))).join('')
    : 'text' in token
      ? token.text
      : ''
}

/** The code block in a file of the docs that has this text in it, to show it on the front page too */
export function findCode(file: string, text: string): Tokens.Code {
  const found = codeIn(marked.lexer(read(file))).find(_ => _.code.text.includes(text))
  if (!found) {
    throw new Error(`${file} has no example with "${text}", which the front page shows`)
  }
  return found.code
}
