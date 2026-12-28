// SPDX-License-Identifier: MIT
// Requests to other hosts (`src/http/outside.rs`), against the site that os.mts makes up: bun outside.ts
import https from 'node:https'

const SITE = 'https://site.test'
const wrong: string[] = []
async function check(what: string, does: () => Promise<unknown>, expected: unknown): Promise<void> {
  const got = await does().catch((error: unknown) => { const { code, message } = error as { code?: string; message: string }; return [code, message] })
  if (JSON.stringify(got) !== JSON.stringify(expected)) wrong.push(`${what}: ${JSON.stringify(got)}`)
}
const text = async (path: string, init?: RequestInit): Promise<unknown> => { const answer = await fetch(SITE + path, init); return [answer.status, answer.url, answer.headers.get('x-made'), await answer.text()] }

await check('what the device sent', async () => (await fetch(`${SITE}/echo?a=b`, { method: 'POST', headers: { 'x-key': 'k\u00fc' }, body: 'gr\u00fc\u00dfe' })).json(), { method: 'POST', url: `${SITE}/echo?a=b`, key: 'k\u00fc', body: 'gr\u00fc\u00dfe' })
await check('a body whose length nobody knows', async () => ((await (await fetch(`${SITE}/echo`, { method: 'POST', body: new Blob(['one', 'two']).stream(), duplex: 'half' } as RequestInit)).json()) as { body: string }).body, 'onetwo')
await check('a status and headers', () => text('/missing'), [404, `${SITE}/missing`, 'yes', 'not here'])
await check('no body', () => text('/empty', { method: 'HEAD' }), [200, `${SITE}/empty`, 'yes', ''])
await check('many at once', () => Promise.all(Array.from({ length: 20 }, async (_, n) => ((await (await fetch(`${SITE}/echo?${n}`)).json()) as { url: string }).url)), Array.from({ length: 20 }, (_, n) => `${SITE}/echo?${n}`))
await check('parts as they come', async () => {
  const parts: string[] = [], reader = (await fetch(`${SITE}/parts`)).body!.getReader(), decoder = new TextDecoder()
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(decoder.decode(value)) }
  return [parts.length > 1, parts.join('')]
}, [true, 'data: 1\n\ndata: 2\n\ndata: 3\n\n'])
await check('two megabytes', async () => (await (await fetch(`${SITE}/large`)).bytes()).every((byte, n) => byte === n % 251), true)
await check('an answer that breaks off', async () => (await fetch(`${SITE}/broken`)).text().then(() => 'whole', (error: { code?: string }) => error.code), 'ECONNRESET')
await check('node:https', () => new Promise((done, failed) => { https.get(`${SITE}/missing`, answer => { let body = ''; answer.on('data', (part: Buffer) => { body += part.toString() }); answer.on('end', () => { done([answer.statusCode, body]) }) }).on('error', failed) }), [404, 'not here'])
await check('a site that the person refused', () => fetch('https://refused.test/'), ['EACCES', 'EACCES: The person who runs this program did not allow the request'])
if (wrong.length > 0) { console.error(wrong.join('\n')); process.exit(1) }
console.log('outside ok')
