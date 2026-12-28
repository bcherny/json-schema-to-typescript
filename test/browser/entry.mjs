// What browser.test.ts and run.js bundle for a browser
import {compile, compileFromFile} from '../../dist/src/index.js'
Object.assign(globalThis, {compile, compileFromFile})
