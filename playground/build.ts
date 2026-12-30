import {cpSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {llmsTxt, PAGES, renderPage, toMarkdown} from './pages/docs'
import {homePage} from './pages/home'
import {docPage, topBar} from './pages/layout'
import {startWorker} from './pages/worker'
import {EXAMPLES} from './src/examples'

/*
 * Builds the site into dist/, from the docs and from the library as built in ../dist. With `--serve`, also serves it and
 * builds it again each time a page is opened.
 */

process.chdir(import.meta.dir)

const commit = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD']).stdout.toString().trim() || 'unknown'
const {version} = JSON.parse(readFileSync('../package.json', 'utf8'))

export async function build() {
  await Bun.build({
    entrypoints: ['src/main.ts', 'src/site.ts', 'src/worker.ts', 'src/start.ts'],
    outdir: 'dist',
    target: 'browser',
    minify: true,
    splitting: true,
    define: {COMMIT: JSON.stringify(commit), VERSION: JSON.stringify(version)},
  })
  const write = (path: string, html: string) => {
    mkdirSync(dirname(join('dist', path)), {recursive: true})
    writeFileSync(join('dist', path), html.replaceAll('__COMMIT__', commit).replaceAll('__VERSION__', version))
  }
  const {run, stop} = await startWorker()
  try {
    const pages = await Promise.all(PAGES.map(_ => renderPage(_, run)))
    pages.forEach(_ => write(`${_.path}index.html`, docPage(_)))
    write('search.json', JSON.stringify(pages.flatMap(_ => _.sections)))
    write('index.html', await homePage(run))
    write('llms.txt', llmsTxt())
    PAGES.map(toMarkdown).forEach(_ => write(_.path, _.text))
  } finally {
    stop()
  }
  write('playground/index.html', readFileSync('src/index.html', 'utf8').replace('__TOP__', topBar('../', 'playground')))
  for (const file of ['base.css', 'site.css', 'style.css']) {
    cpSync(`src/${file}`, `dist/${file}`)
  }
  cpSync(
    'node_modules/@fontsource-variable/schibsted-grotesk/files/schibsted-grotesk-latin-wght-normal.woff2',
    'dist/font.woff2',
  )
  for (const {id, file} of EXAMPLES) {
    cpSync(file, `dist/playground/examples/${id}.json`)
  }
}

if (import.meta.main) {
  rmSync('dist', {recursive: true, force: true})
  await build()
  if (process.argv.includes('--serve')) {
    const {url} = Bun.serve({
      port: 8080,
      hostname: 'localhost',
      async fetch(request) {
        const {pathname} = new URL(request.url)
        const isPage = pathname.endsWith('/')
        if (isPage) {
          await build()
        }
        const file = Bun.file(join('dist', pathname, isPage ? 'index.html' : ''))
        return (await file.exists()) ? new Response(file) : new Response('Not found', {status: 404})
      },
    })
    console.log(`Open ${url}`)
  }
}
