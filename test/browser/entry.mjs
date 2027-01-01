// What browser.test.ts and run.js bundle for a browser
import {compile, compileAll, compileFromFile} from '../../dist/src/index.js'
Object.assign(globalThis, {compile, compileAll, compileFromFile})
