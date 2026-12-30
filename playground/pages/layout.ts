import {markdownPath, MENU, type Page, type Rendered, REPOSITORY} from './docs'
import {escape} from './html'

export const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%23123a6e'/%3E%3Cpath d='M12 7c-4 0-1 8-5 9 4 1 1 9 5 9M17 11l6 5-6 5' fill='none' stroke='%23fff' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"

interface Layout {
  title: string
  description: string
  root: string
  /** The class of the body */
  kind: 'home' | 'doc'
  body: string
  /** The address of the same page as Markdown */
  markdown?: string
}

/** build.ts puts in the commit, so that a browser never mixes the files of two versions */
export function layout({title, description, root, kind, body, markdown}: Layout): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>${escape(title)}</title>
    <meta name="description" content="${escape(description)}" />
    <meta property="og:title" content="${escape(title)}" />
    <meta property="og:description" content="${escape(description)}" />
${markdown ? `    <link rel="alternate" type="text/markdown" href="${root}${markdown}" />\n` : ''}    <link rel="icon" href="${ICON}" />
    <link rel="preload" href="${root}font.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="${root}base.css?v=__COMMIT__" />
    <link rel="stylesheet" href="${root}site.css?v=__COMMIT__" />
    <script src="${root}start.js?v=__COMMIT__" data-root="${root}"></script>
    <script type="module" src="${root}site.js?v=__COMMIT__"></script>
  </head>
  <body class="${kind}">
    <a class="skip" href="#content">Skip to the content</a>
    ${topBar(root, kind === 'doc' ? 'docs' : undefined)}
${body}
    <dialog id="search" aria-label="Search the docs">
      <input type="search" placeholder="Search the docs" aria-label="Search the docs" autocomplete="off" spellcheck="false" />
      <ol></ol>
      <p hidden></p>
    </dialog>
  </body>
</html>
`
}

export function topBar(root: string, current?: 'docs' | 'playground'): string {
  const link = (path: string, text: string, isCurrent: boolean) =>
    `<a href="${root}${path}"${isCurrent ? ' aria-current="true"' : ''}>${text}</a>`
  return `<div class="top" role="navigation" aria-label="Site">
      <a class="name" href="${root || './'}">json-schema-to-typescript</a>
      <span class="space"></span>
      ${current === 'playground' ? '' : '<button type="button" id="search-button" aria-keyshortcuts="/" title="Search (press /)">Search</button>'}
      ${link('docs/', 'Docs', current === 'docs')}
      ${link('playground/', 'Playground', current === 'playground')}
      <a href="${REPOSITORY}">GitHub</a>
    </div>`
}

export function docPage(page: Rendered): string {
  const root = '../'.repeat(page.path.split('/').length - 1)
  const at = MENU.findIndex(_ => _.path === page.path)
  const item = (_: Page) => {
    const isCurrent = _.path === page.path
    const sections = isCurrent ? page.sections.filter(_ => _.level === 2) : []
    return `<li><a href="${root}${_.path}"${isCurrent ? ' aria-current="page"' : ''}>${escape(_.title)}</a>${
      sections.length
        ? `<ul>${sections.map(_ => `<li><a href="#${escape(_.url.split('#')[1]!)}">${escape(_.title)}</a></li>`).join('')}</ul>`
        : ''
    }</li>`
  }
  const next = at < 0 ? undefined : MENU[at + 1]
  const body = `    <div class="columns">
      <details class="menu" open>
        <summary>${escape(page.title)}</summary>
        <nav aria-label="Docs"><ul>${MENU.map(item).join('')}<li><a href="${REPOSITORY}/blob/master/CHANGELOG.md">Changelog</a></li></ul></nav>
      </details>
      <main id="content">
${page.html}
        <footer>
          ${next ? `<a class="next" href="${root}${next.path}">Next: ${escape(next.title)}</a>` : ''}
          <a href="${REPOSITORY}/blob/master/${page.file}">This page on GitHub</a>
        </footer>
      </main>
    </div>`
  const title = `${page.title} · json-schema-to-typescript`
  return layout({title, description: page.description, root, kind: 'doc', body, markdown: markdownPath(page)})
}
