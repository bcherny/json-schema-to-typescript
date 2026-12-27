import {cpSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {EXAMPLES} from './src/examples'

/*
 * Builds the page into dist/, from the library as built in ../dist. With `--serve`, also serves it and builds it again
 * each time it is opened.
 */

process.chdir(import.meta.dir)

const commit = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD']).stdout.toString().trim() || 'unknown'
const {version} = JSON.parse(readFileSync('../package.json', 'utf8'))

export async function build() {
  mkdirSync('dist/examples', {recursive: true})
  await Bun.build({
    entrypoints: ['src/main.ts', 'src/worker.ts'],
    outdir: 'dist',
    target: 'browser',
    minify: true,
    define: {COMMIT: JSON.stringify(commit), VERSION: JSON.stringify(version)},
  })
  writeFileSync('dist/index.html', readFileSync('src/index.html', 'utf8').replaceAll('__COMMIT__', commit))
  cpSync('src/style.css', 'dist/style.css')
  for (const {id, file} of EXAMPLES) {
    cpSync(file, `dist/examples/${id}.json`)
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
        if (pathname === '/') {
          await build()
        }
        const file = Bun.file(join('dist', pathname === '/' ? 'index.html' : pathname))
        return (await file.exists()) ? new Response(file) : new Response('Not found', {status: 404})
      },
    })
    console.log(`Open ${url}`)
  }
}
