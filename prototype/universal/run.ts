/** node prototype/universal/run.ts go|zod schema.json [Name] [--losses]: prints the output, and on stderr what was lost */
import {readFileSync} from 'node:fs'
import {basename} from 'node:path'
import {toGo} from './go.ts'
import {readModel} from './model.ts'

const [target, file, given] = process.argv.slice(2)
const schema = JSON.parse(readFileSync(file, 'utf8'))
const name = given ?? schema.title ?? basename(file, '.json')
const model = await readModel(schema)
console.log(target === 'zod' ? (await import('./zod.ts')).toZod(model, name) : toGo(model, name, 'main'))
for (const {at, keyword, what, why} of model.losses) console.error(`${what}: ${at} ${keyword}: ${why}`)
