const {spawn} = require('child_process'), fs = require('fs'), {join, resolve} = require('path'), os = require('os')
const [dist, tries, parallel] = process.argv.slice(2), cli = resolve(dist, 'src/cli.js')
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function one() {
  const top = fs.mkdtempSync(join(os.tmpdir(), 'w-')), at = p => join(top, p), log = t => fs.appendFileSync(top + '.log', Date.now() + ' TEST ' + t + '\n')
  const write = (p, t) => { log('writes ' + p); fs.mkdirSync(join(at(p), '..'), {recursive: true}); fs.writeFileSync(at(p), t) }
  const schema = type => JSON.stringify({title: 'Foo', type}), read = p => { try { return fs.readFileSync(at(p), 'utf8') } catch { return '' } }
  write('schemas/a.json', schema('string')); write('schemas/b.json', schema('string'))
  let out = ''
  const child = spawn('node', ['--require', resolve('trace.js'), cli, '-i', 'schemas', '-o', 'types', '--watch'], {cwd: top, env: {...process.env, TRACE: top + '.log'}})
  child.stdout.on('data', d => (out += d)); child.stderr.on('data', d => (out += d))
  const until = async f => { for (const s = Date.now(); !f(); await sleep(5)) if (Date.now() - s > 8000) return false; return true }
  await until(() => out.includes('Watching'))
  write('schemas/a.json', schema('number')); await until(() => out.includes('Updated types/a'))
  write('schemas/v1/deep/c.json', schema('number')); await until(() => read('types/v1/deep/c.d.ts').includes('number'))
  log('moves v1'); fs.renameSync(at('schemas/v1'), at('schemas/v2'))
  await until(() => read('types/v2/deep/c.d.ts').includes('number')); await until(() => !fs.existsSync(at('types/v1/deep/c.d.ts')))
  write('schemas/v2/deep/c.json', schema('boolean')); await until(() => read('types/v2/deep/c.d.ts').includes('boolean'))
  const delay = 15 + Math.random() * 35; for (const s = performance.now(); performance.now() - s < delay; ) await sleep(1)
  write('types/b.d.ts', 'mine')
  const {length} = out
  log('removes b.json'); fs.rmSync(at('schemas/b.json'))
  const ok = await until(() => out.slice(length).includes('No types changed')) && read('types/b.d.ts') === 'mine'
  child.kill(); await new Promise(r => child.exitCode !== null || child.signalCode ? r() : child.once('exit', r))
  const trace = fs.readFileSync(top + '.log', 'utf8')
  fs.rmSync(top, {recursive: true, force: true})
  const lines = trace.split('\n'), at2 = lines.findLastIndex(_ => _.includes('writes') && _.includes('deep/c.d.ts')), t = +lines[at2]?.split(' ')[0]
  const late = lines.slice(at2 + 1).filter(_ => /event .*c\.json/.test(_)).map(_ => +_.split(' ')[0] - t)
  if (late.length) lates.push(Math.max(...late))
  return ok ? undefined : trace.split('\n').slice(-30).join('\n') + '\nOUT ' + out.slice(length)
}
const lates = []
;(async () => {
  let left = +tries; const bad = []
  await Promise.all(Array.from({length: +parallel}, async () => { while (left-- > 0) { const r = await one(); if (r) bad.push(r) } }))
  console.log(`RESULT ${dist} on ${process.version}: ${bad.length} of ${tries} failed; an event about c.json came after its types were written in ${lates.length}, ms later: ${lates.sort((a, b) => a - b).slice(-10)}`)
  bad.slice(0, 3).forEach(_ => console.log('---\n' + _))
})()
