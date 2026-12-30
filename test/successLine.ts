/** Standard output without the line that says what a run did, which test/success.test.ts is about */
export const withoutSuccess = (stdout: string) =>
  stdout.replace(/^(Wrote .* \(\d+ ms\)|The types are up to date)\r?\n/m, '')
