// Logs what fs.watch tells and what is written
const fs = require('fs'), write = fs.writeFileSync, log = (...a) => write(process.env.TRACE, Date.now() + ' ' + a.join(' ') + '\n', {flag: 'a'})
const {watch, writeFileSync, rmSync} = fs
fs.watch = (d, o, f) => { log('watch', d.slice(-20)); return watch(d, o, (t, p) => { log('event', t, p); f(t, p) }) }
fs.writeFileSync = (p, ...a) => { log('writes', String(p).slice(-20)); return writeFileSync(p, ...a) }
fs.rmSync = (p, ...a) => { log('removes', String(p).slice(-20)); return rmSync(p, ...a) }
