import {Options, OPTIONS, readOption} from './options'

/*
 * All of the page's state is in the address, after the `#`, which browsers don't send to the server:
 *
 *   #example=compose&style.semi=false   an example, and the options that aren't at their default
 *   #code=q1Yqyk…                       any other schema: deflated, in URL-safe base64
 *   #schema={"type":…                   a link of the demo that this page replaced, still understood
 */
export interface State {
  /** The id of an example, if `schema` isn't there */
  example?: string
  schema?: string
  options: Options
}

/** A short link can unpack to gigabytes */
const MAX_LENGTH = 10_000_000

export class TooLarge extends Error {}

/** Throws `TooLarge` if `fromHash` wouldn't take it */
export async function toHash({example, schema, options}: State): Promise<string> {
  if (schema && schema.length > MAX_LENGTH) {
    throw new TooLarge()
  }
  const params = [example === undefined ? `code=${await pack(schema ?? '')}` : `example=${example}`]
  for (const [key, value] of Object.entries(options)) {
    params.push(`${key}=${value}`)
  }
  const hash = `#${params.join('&')}`
  // Sites that turn addresses into links, like GitHub, leave out a `_` at the end
  return /[-_]$/.test(hash) ? `${hash}&end` : hash
}

/** Throws `TooLarge`, or another error if the link is damaged */
export async function fromHash(hash: string): Promise<State | undefined> {
  if (hash.startsWith('#schema=')) {
    return {schema: decodeURI(hash.slice('#schema='.length)), options: {}}
  }
  const params = new URLSearchParams(hash.slice(1))
  const options: Options = {}
  for (const option of OPTIONS) {
    const value = readOption(option, params.get(option.key) ?? '')
    if (value !== undefined && (value !== option.default || option.key === 'additionalProperties')) {
      options[option.key] = value
    }
  }
  const code = params.get('code')
  if (code !== null) {
    return {schema: await unpack(code), options}
  }
  const example = params.get('example')
  return example === null ? undefined : {example, options}
}

async function pack(text: string): Promise<string> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

async function unpack(code: string): Promise<string> {
  const bytes = Uint8Array.from(atob(code.replaceAll('-', '+').replaceAll('_', '/')), _ => _.charCodeAt(0))
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const {done, value} = await reader.read()
    if (done) {
      return text + decoder.decode()
    }
    text += decoder.decode(value, {stream: true})
    if (text.length > MAX_LENGTH) {
      await reader.cancel()
      throw new TooLarge()
    }
  }
}
