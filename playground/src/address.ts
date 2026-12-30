/** Where a page should be instead, if it shouldn't be where it is. `isFront` is whether it is the front page */
export function movedTo(address: string, isFront: boolean): string | undefined {
  const url = new URL(address)
  // (GitHub redirects there, over http, and browsers allow no copying without https)
  if (url.hostname === 'borischerny.com') {
    url.protocol = 'https:'
  }
  // The playground was the front page. Links to it go on, with the schema after the `#`
  if (isFront && /^#(code|example|schema)=/.test(url.hash)) {
    url.pathname = url.pathname.replace(/[^/]*$/, 'playground/')
  }
  return url.href === new URL(address).href ? undefined : url.href
}
