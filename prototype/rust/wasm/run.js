// `const {compile} = require('./run')`: how a browser would call the WebAssembly build
const fs = require('fs')
const wasm = new WebAssembly.Module(
  fs.readFileSync(__dirname + '/target/wasm32-unknown-unknown/release/jstt_wasm.wasm'),
)
const {exports: lib} = new WebAssembly.Instance(wasm, {})
exports.compile = schema => {
  const text = new TextEncoder().encode(JSON.stringify(schema))
  const at = lib.alloc(text.length)
  new Uint8Array(lib.memory.buffer).set(text, at)
  const result = lib.compile(at, text.length)
  const length = new DataView(lib.memory.buffer).getUint32(result, true)
  return new TextDecoder().decode(new Uint8Array(lib.memory.buffer, result + 4, length))
}
