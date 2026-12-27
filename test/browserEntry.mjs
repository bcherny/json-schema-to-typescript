// What browser.test.ts bundles for a browser
import {compile} from '../dist/src/index.js'
Object.assign(globalThis, {compile})
