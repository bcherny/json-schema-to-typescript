// The library reads these of Node's `process`
Object.assign(globalThis, {process: {env: {}, cwd: () => '/'}})
