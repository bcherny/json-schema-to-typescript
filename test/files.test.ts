import {execFileSync} from 'child_process'
import {pathToFileURL} from 'url'
import {afterAll, describe, expect, test} from 'bun:test'
import {mkdtempSync, rmSync, writeFileSync} from 'fs'
import {createServer, IncomingMessage, ServerResponse} from 'http'
import {AddressInfo} from 'net'
import {tmpdir} from 'os'
import {join} from 'path'
import {brotliCompressSync, deflateSync, gzipSync} from 'zlib'
import {compile, compileFiles, JSONSchema, RefOptions} from '../src'
import {download} from '../src/download'
import {hasOnly} from './e2eCases'

const suite = hasOnly() ? describe.skip : describe

const servers: ReturnType<typeof createServer>[] = []
afterAll(() => servers.forEach(_ => _.close()))

/** Its URL */
async function serve(answer: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(answer)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** (the servers here are local) */
const local = {safeUrlResolver: false}

const compiled = (schema: object, $refOptions: RefOptions) =>
  compile(schema as JSONSchema, 'Root', {bannerComment: '', additionalProperties: false, $refOptions})

suite('download', () => {
  test('refuses what is in a private network, however it is written', async () => {
    for (const host of [
      '127.0.0.1',
      '2130706433', // the same as a number
      '0x7f.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.0.1',
      '169.254.169.254', // the metadata of cloud servers
      '100.64.0.1',
      '0.0.0.0',
      '[::1]',
      '[::]',
      '[::ffff:127.0.0.1]',
      '[64:ff9b::10.0.0.1]',
      '[fd00::1]',
      '[fe80::1]',
      'localhost',
      'localhost.',
      'api.localhost',
      'metadata.google.internal',
      'printer.local',
      '8.8.8.8:22',
    ]) {
      await expect(download(`http://${host}/x.json`, {})).rejects.toThrow('is in a private network')
    }
    const url = await serve((_, response) => response.end('{}'))
    await expect(download(url, {})).rejects.toThrow('is in a private network')
    expect(String(await download(url, local))).toBe('{}')
  })

  test('reads only HTTP', async () => {
    for (const location of ['file:///etc/hosts', 'ftp://example.com/', 'data:,{}']) {
      const url = await serve((_, response) => response.writeHead(302, {location}).end())
      await expect(download(url, local)).rejects.toThrow('is not an HTTP URL')
    }
  })

  test('follows redirects, but not forever', async () => {
    const url = await serve(({url}, response) =>
      url === '/3' ? response.end('here') : response.writeHead(302, {location: `./${+url!.slice(1) + 1}`}).end(),
    )
    expect(String(await download(`${url}/0`, local))).toBe('here')
    expect(String(await download(`${url}/0`, {...local, redirects: 3}))).toBe('here')
    await expect(download(`${url}/0`, {...local, redirects: 2})).rejects.toThrow('more than 2 redirects')
    await expect(download(`${url}/4`, local)).rejects.toThrow('more than 5 redirects')
  })

  test('keeps headers from other sites', async () => {
    const seen: unknown[] = []
    const other = await serve(({headers}, response) => {
      seen.push(headers['x-token'], headers.accept)
      response.end('there')
    })
    const url = await serve(({url, headers}, response) => {
      seen.push(headers['x-token'])
      response.writeHead(302, {location: url === '/a' ? '/b' : other}).end()
    })
    expect(String(await download(`${url}/a`, {...local, headers: {'X-Token': 'secret', Accept: 'a/b'}}))).toBe('there')
    expect(seen).toEqual(['secret', 'secret', undefined, 'a/b'])
  })

  test('unpacks', async () => {
    for (const [encoding, body] of [
      ['gzip', gzipSync('{"a": 1}')],
      ['br', brotliCompressSync('{"a": 1}')],
      ['deflate', deflateSync('{"a": 1}')],
      ['identity, br, gzip', gzipSync(brotliCompressSync('{"a": 1}'))],
      ['', '{"a": 1}'],
    ] as const) {
      const url = await serve((_, response) => response.writeHead(200, {'content-encoding': encoding}).end(body))
      expect(String(await download(url, local))).toBe('{"a": 1}')
    }
  })

  test('stops at a size, also of what is packed', async () => {
    const large = Buffer.alloc(10 ** 6, 'x')
    const plain = await serve((_, response) => response.end(large))
    const packed = await serve((_, response) =>
      response.writeHead(200, {'content-encoding': 'gzip'}).end(gzipSync(large)),
    )
    for (const url of [plain, packed]) {
      expect(await download(url, local)).toHaveLength(10 ** 6)
      await expect(download(url, {...local, maxContentLength: 10 ** 5})).rejects.toThrow('larger than 100000 bytes')
    }
  })

  test('stops when a schema leads to ever more URLs', async () => {
    let requests = 0
    const chain = await serve(({url}, response) => {
      requests++
      response.end(JSON.stringify({properties: {next: {$ref: `/${Number(url!.slice(1)) + 1}`}}}))
    })
    const schema = {properties: {a: {$ref: `${chain}/1`}}}
    await expect(compiled(schema, {resolve: {http: local}})).rejects.toThrow(
      'the schema needs more than 1000 downloads',
    )
    expect(requests).toBe(1000)
  })

  test('stops at a size of all downloads together', async () => {
    const url = await serve((_, response) => response.end(JSON.stringify({description: 'x'.repeat(900)})))
    const schema = (count: number) => ({
      properties: Object.fromEntries(Array.from({length: count}, (_, i) => [`p${i}`, {$ref: `${url}/${i}`}])),
    })
    const options = {resolve: {http: {...local, maxContentLength: 1000}}}
    await compiled(schema(2), options)
    await expect(compiled(schema(3), options)).rejects.toThrow('all downloads together are larger than 2000 bytes')
  })

  test('a schema from elsewhere cannot lead to local files', async () => {
    const secret = __filename
    for (const $ref of [pathToFileURL(secret).href, pathToFileURL(secret).href.replace('file', 'FILE')]) {
      const url = await serve((_, response) => response.end(JSON.stringify({properties: {x: {$ref}}})))
      await expect(compiled({properties: {a: {$ref: url}}}, {resolve: {http: local}})).rejects.toThrow(
        'to a local file, as it is in http',
      )
    }
    // Nor to those in the working directory, which is where `root` looks for files
    const asked: string[] = []
    const url = await serve(({url}, response) => {
      asked.push(url!)
      response.end(url === '/a' ? '{"properties": {"x": {"$ref": "package.json"}}}' : '{"title": "Remote"}')
    })
    const $refOptions: RefOptions = {resolve: {http: local}, dereference: {externalReferenceResolution: 'root'}}
    expect(await compiled({properties: {a: {$ref: `${url}/a`}}}, $refOptions)).toContain('x?: Remote')
    expect(asked).toEqual(['/a', '/package.json'])
  })

  test('nor can one from a resolver of your own', async () => {
    for (const [from, $ref] of [
      ['db://a', pathToFileURL(__filename).href],
      ['gh:a/b.json', __filename],
    ]) {
      const db = {order: 1, canRead: /^(db|gh):/, read: () => ({$ref})}
      const compiling = compiled({properties: {a: {$ref: from}}}, {resolve: {db}})
      await expect(compiling).rejects.toThrow('to a local file, as it is in')
    }
  })

  // https://json-schema.org/draft/2020-12/json-schema-core#section-8.2.1
  test('a $ref to a file that is not there is one relative to the $id', async () => {
    const asked: string[] = []
    const url = await serve(({url}, response) => {
      asked.push(url!)
      const documents: Record<string, object> = {
        '/v1/address': {title: 'Address', properties: {owner: {$ref: 'person'}, lives: {$ref: 'root'}}},
        '/v1/person': {title: 'Person', properties: {name: {const: 'x'}}},
        '/v2/address': {title: 'Other', properties: {zip: {const: 2}}},
      }
      response.writeHead(documents[url!] ? 200 : 404).end(JSON.stringify(documents[url!]))
    })
    const schema = {
      $id: `${url}/v1/root`,
      title: 'Main',
      properties: {
        a: {$ref: 'address'},
        name: {$ref: 'address#/properties/owner/properties/name'},
        nested: {$id: '../v2/nested', properties: {b: {$ref: 'address'}}},
        file: {$ref: 'test/resources/References/address.json'},
      },
    }
    expect(await compiled(schema, {resolve: {http: local}})).toMatchSnapshot()
    // (neither what is a file, nor the schema itself, and the others once)
    expect(asked.sort()).toEqual(['/v1/address', '/v1/person', '/v2/address'])
  })

  test('which has to be allowed, and is no way to local files', async () => {
    const asked: string[] = []
    const url = await serve(({url}, response) => {
      asked.push(url!)
      response.end(JSON.stringify({$ref: url === '/leak' ? pathToFileURL(__filename).href : 'none'}))
    })
    const schema = ($ref: string, $id = `${url}/root`) => ({$id, properties: {a: {$ref}}})
    for (const resolve of [{http: false}, {external: false, http: local}]) {
      await expect(compiled(schema('address'), {resolve})).rejects.toThrow()
    }
    // (with the guard for private networks, as it is by default)
    await expect(compiled(schema('address'), {})).rejects.toThrow('private')
    // (an `$id` that is a name, or no HTTP URL, says nothing of where to look)
    for (const $id of ['Root', 'urn:example:root', 'file:///root', 'ftp://example.com/root']) {
      await expect(compiled(schema('address', $id), {resolve: {http: local}})).rejects.toThrow(/ENOENT[^.]*'$/)
    }
    expect(asked).toEqual([])
    await expect(compiled(schema('leak'), {resolve: {http: local}})).rejects.toThrow(
      'to a local file, as it is in http',
    )
  })

  test('if it is neither a file nor at that URL, the error has both', async () => {
    const url = await serve((_, response) => response.writeHead(404).end())
    const compiling = compiled({$id: `${url}/root`, properties: {a: {$ref: 'adress.json'}}}, {resolve: {http: local}})
    await expect(compiling).rejects.toThrow(
      new RegExp(
        `Unable to read "${process.cwd().replace(/\\/g, '/')}/adress.json".*ENOENT.*"${url}/adress.json".*404`,
      ),
    )
  })

  test('a schema that we have is not downloaded', async () => {
    const asked: string[] = []
    const url = await serve(({url}, response) => {
      asked.push(url!)
      const documents: Record<string, object> = {
        '/person': {title: 'Person', properties: {lives: {$ref: 'address.json'}, root: {$ref: 'root'}}},
      }
      response.writeHead(documents[url!] ? 200 : 404).end(JSON.stringify(documents[url!]))
    })
    const $refOptions: RefOptions = {resolve: {http: local}}
    const schema = {
      $id: `${url}/root`,
      title: 'Main',
      properties: {a: {$ref: 'person'}},
      $defs: {address: {$id: 'address.json', title: 'Address', properties: {zip: {const: 1}}}},
    }
    const types = await compiled(schema, $refOptions)
    expect(types).toMatchSnapshot()
    expect(asked).toEqual(['/person'])
    // (relative to the working directory is for files)
    expect(await compiled(schema, {...$refOptions, dereference: {externalReferenceResolution: 'root'}})).toBe(types)

    // To leave out what `person` declares, that is compiled too, and leads back to this schema
    asked.length = 0
    const declared = await compile(schema as JSONSchema, 'Root', {
      bannerComment: '',
      declareExternallyReferenced: false,
      $refOptions,
    })
    expect(declared).toContain('a?: Person')
    expect(declared).not.toContain('interface Person')
    expect(asked).toEqual(['/person'])
  })

  test('nor is one that a downloaded schema leads back to, however it is reached', async () => {
    const asked: string[] = []
    const url = await serve(({url}, response) => {
      asked.push(url!)
      const documents: Record<string, object> = {
        '/person': {title: 'Person', properties: {root: {$ref: 'root'}, zip: {$ref: 'zip'}}},
        '/zip': {title: 'Zip', properties: {code: {}}},
        '/tree': {title: 'Tree', $dynamicAnchor: 'p', properties: {child: {$dynamicRef: '#p'}}},
      }
      response.writeHead(documents[url!] ? 200 : 404).end(JSON.stringify(documents[url!]))
    })
    const properties = {a: {$ref: 'person'}, b: {$ref: `${url}/person`}, tree: {$ref: 'tree'}}
    for (const externalReferenceResolution of ['relative', 'root'] as const) {
      asked.length = 0
      const types = await compile({$id: `${url}/root`, title: 'Main', properties} as JSONSchema, 'Root', {
        additionalProperties: false,
        bannerComment: '',
        declareExternallyReferenced: false,
        $refOptions: {resolve: {http: local}, dereference: {externalReferenceResolution}},
      })
      expect(types).toBe('export interface Main {\n  a?: Person;\n  b?: Person;\n  tree?: Tree;\n}\n')
      expect(asked.sort()).toEqual(['/person', '/tree', '/zip'])
    }
  })

  test('nor is one in the files that are compiled together, whichever download is slow', async () => {
    let slow = ''
    const asked: string[] = []
    const url = await serve(({url}, response) => {
      asked.push(url!)
      const properties = url === '/a2' ? {x: {$ref: 'x'}} : {old: {}}
      setTimeout(() => response.end(JSON.stringify({title: url!.slice(1), properties})), url === slow ? 30 : 0)
    })
    const folder = mkdtempSync(join(tmpdir(), 'jstt-'))
    const schemas = {
      data: {default: {id: `${url}/item`}},
      order: {$id: `${url}/order`, properties: {a1: {$ref: 'a1'}, a2: {$ref: 'a2'}, item: {$ref: 'item'}}},
      item: {$id: `${url}/item`, title: 'Item', properties: {defs: {$ref: './defs.json#/$defs/y'}}},
      defs: {$id: `${url}/defs`, $defs: {x: {$id: 'x', title: 'X', properties: {new: {}}}, y: {title: 'Y'}}},
    }
    for (const [name, schema] of Object.entries(schemas)) {
      writeFileSync(join(folder, `${name}.json`), JSON.stringify(schema))
    }
    const files = Object.keys(schemas).map(_ => ({filename: `${_}.json`, outputPath: `${_}.d.ts`}))
    try {
      for (slow of ['/a1', '/a2']) {
        const [, order] = await compileFiles(files, {
          cwd: folder,
          bannerComment: '',
          $refOptions: {resolve: {http: local}},
        })
        expect(order).toMatch(/import .*Item.* from/)
        expect(order).toMatch(/import .*X.* from/)
      }
    } finally {
      rmSync(folder, {recursive: true})
    }
    expect([...new Set(asked)].sort()).toEqual(['/a1', '/a2'])
  })

  test('all $refs to a URL lead to the same schema', async () => {
    const asked: string[] = []
    const url = await serve(({url}, response) => {
      asked.push(url!)
      response.end(JSON.stringify({title: 'Person', properties: {a: {$ref: 'address'}, root: {$ref: 'root'}}}))
    })
    const $id = `${url}/address`
    const schema = {
      $id: `${url}/root`,
      title: 'Main',
      properties: {absolute: {$ref: $id}, person: {$ref: `${url}/person`}, file: {$ref: './test/address.json'}},
    }
    const files = {order: 1, canRead: /address\.json$/, read: () => ({$id, title: 'Address', properties: {}})}
    const types = await compiled(schema, {resolve: {http: local, files}})
    for (const property of ['absolute?: Address;', 'file?: Address;', 'a?: Address;', 'root?: Main;']) {
      expect(types).toContain(property)
    }
    // (also if the schema is itself from a URL)
    const properties = {person: {$ref: 'person'}}
    const options = {cwd: `${url}/`, $refOptions: {resolve: {http: local}}}
    asked.length = 0
    expect(await compile({...schema, properties} as JSONSchema, 'Root', options)).toContain('root?: Main;')
    expect(asked.sort()).toEqual(['/address', '/person'])
  })

  test('nor does what has the $id of the schema that it is in lead to itself', async () => {
    const own = {$id: 'http://example.com/address', anyOf: [{$ref: 'address'}, {type: 'string'}]}
    for (const schema of [own, {properties: {a: own}}]) {
      await expect(compiled(schema, {})).rejects.toThrow('ENOENT')
    }
  })

  test('a resolver of your own that does not have the file makes no difference', async () => {
    const url = await serve((_, response) => response.end('{"title": "There"}'))
    const schema = {$id: `${url}/root`, properties: {a: {$ref: 'there'}}}
    const read = () => undefined
    for (const resolve of [{mine: {canRead: true, read}}, {file: {read}}] as RefOptions['resolve'][]) {
      expect(await compiled(schema, {resolve: {http: local, ...resolve}})).toContain('There')
    }
  })

  test('nor does one that is out of order lead to another schema', async () => {
    const url = await serve((_, response) => response.end('{"title": "Public"}'))
    for (const error of [Object.assign(new Error('refused'), {code: 'ECONNREFUSED'}), new Error('HTTP status 503')]) {
      const mine = {order: 1, canRead: true, read: () => Promise.reject(error)}
      const compiling = compiled({$id: `${url}/root`, properties: {a: {$ref: 'item'}}}, {resolve: {http: local, mine}})
      await expect(compiling).rejects.toThrow('item')
    }
  })

  test('follows a redirect whose body has no end, and reports an error with one', async () => {
    const url = await serve(({url}, response) => {
      if (url === '/new') {
        response.end('here')
      } else {
        response.writeHead(url === '/old' ? 302 : 404, {location: '/new'}).write('…')
      }
    })
    expect(String(await download(`${url}/old`, {...local, timeout: 900}))).toBe('here')
    await expect(download(`${url}/none`, {...local, timeout: 900})).rejects.toThrow('HTTP status 404')
  })

  test('refuses to unpack over and over', async () => {
    const url = await serve((_, response) =>
      response.writeHead(200, {'content-encoding': Array(6).fill('gzip').join()}).end('x'),
    )
    await expect(download(url, local)).rejects.toThrow('too many content-encodings')
  })

  test('stops after a time, also in the middle', async () => {
    const silent = await serve(() => undefined)
    const slow = await serve((_, response) => void response.write('{'))
    for (const url of [silent, slow]) {
      await expect(download(url, {...local, timeout: 100})).rejects.toThrow('took longer than 100 ms')
    }
  })

  test('reports what went wrong', async () => {
    const missing = await serve((_, response) => response.writeHead(404).end())
    await expect(download(missing, local)).rejects.toThrow('HTTP status 404')
    const broken = await serve((request, response) => {
      response.writeHead(200, {'content-length': 100})
      response.write('{', () => request.socket.destroy())
    })
    await expect(download(broken, local)).rejects.toThrow()
    await expect(download('http://127.0.0.1:1/', local)).rejects.toThrow()
  })
})

suite('resolvers and parsers', () => {
  test('YAML has the values that JSON has, and merge keys', async () => {
    const read =
      'base: &base {type: string}\nVersion: {enum: [2023-10-16]}\nName: {<<: *base, description: 2024-05-01}\n'
    const $refOptions = {resolve: {db: {order: 1, canRead: true, read}}}
    const schema = {properties: {v: {$ref: 'a.yaml#/Version'}, n: {$ref: 'a.yaml#/Name'}}}
    const output = await compiled(schema, $refOptions)
    expect(output).toContain('"2023-10-16"')
    expect(output).toContain('* 2024-05-01')
    expect(output).toContain('n?: string;')
  })

  const properties = {a: {$ref: 'db://a'}}
  const Text = {title: 'Text', type: 'string'}

  test('the first in order that does not fail is used', async () => {
    const asked: string[] = []
    const resolver = (order: number, answer?: object) => ({
      order,
      canRead: /^db:/,
      read({url, extension}: {url: string; extension: string}) {
        asked.push(`${order} ${url} ${extension}`)
        if (!answer) {
          throw new Error(`no ${order}`)
        }
        return answer
      },
    })
    const resolve = {late: resolver(3, {title: 'Late', type: 'string'}), good: resolver(2, Text), bad: resolver(1)}
    expect(await compiled({properties}, {resolve})).toContain('  a?: Text;')
    expect(asked).toEqual(['1 db://a ', '2 db://a '])
    const nothing = {order: 1, canRead: true, read: () => undefined}
    expect(await compiled({properties}, {resolve: {nothing, good: resolver(2, Text)}})).toContain('  a?: Text;')
    await expect(compiled({properties}, {resolve: {bad: resolver(1)}})).rejects.toThrow(
      'Unable to read "db://a", which a $ref leads to: no 1',
    )
    await expect(compiled({properties}, {})).rejects.toThrow('no resolver in $refOptions.resolve is for it')
  })

  test('a resolver can give text, bytes, an object or a promise', async () => {
    const text = JSON.stringify(Text)
    for (const read of [text, () => Buffer.from(text), Text, async () => Text]) {
      expect(await compiled({properties}, {resolve: {db: {canRead: true, order: 1, read}}})).toContain('  a?: Text;')
    }
  })

  test('a parser for another format', async () => {
    const resolve = {db: {canRead: true, order: 1, read: 'Text: string'}}
    const parse = ({data}: {data: unknown}) => {
      const [title, type] = String(data).split(': ')
      return {title, type}
    }
    const schema = {properties: {a: {$ref: 'a.INI'}}}
    expect(await compiled(schema, {resolve, parse: {ini: {order: 1, canParse: '.ini', parse}}})).toContain('a?: Text;')
    const failing = {ini: {order: 1, canParse: '.ini', parse: () => Promise.reject(new Error('not this'))}}
    await expect(compiled(schema, {resolve, parse: failing})).rejects.toThrow(/Unable to parse ".*a.INI".*: not this/)
  })

  test('the ones that come with the library can be changed or switched off', async () => {
    const url = await serve(({headers}, response) => response.end(JSON.stringify({...Text, title: headers['x-name']})))
    const schema = {properties: {a: {$ref: `${url}/a.json`}}}
    await expect(compiled(schema, {})).rejects.toThrow('safeUrlResolver')
    const http = {...local, headers: {'x-name': 'Mine'}}
    expect(await compiled(schema, {resolve: {http}})).toContain('  a?: Mine;')
    await expect(compiled(schema, {resolve: {http: false}})).rejects.toThrow('no resolver')
    await expect(compiled(schema, {resolve: {http, external: false}})).rejects.toThrow('external is off')
  })

  test.skipIf(process.platform === 'win32')('a file that never ends does not block the process', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'pipe-'))
    const pipe = join(folder, 'pipe')
    execFileSync('mkfifo', [pipe])
    const output = compiled({properties: {a: {$ref: pipe}}}, {})
    await new Promise(resolve => setTimeout(resolve, 20)) // (never fires if it does)
    writeFileSync(pipe, 'title: Text\ntype: string')
    expect(await output).toContain('  a?: Text;')
    rmSync(folder, {recursive: true})
  })
})
