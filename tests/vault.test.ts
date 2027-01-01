import assert from 'node:assert/strict'
import test from 'node:test'
import { concealHead, concealing, concealIssued, exposedIn, keepSecret, mayIssue, memoryVault, reveal, SecretElsewhere, secretsIn } from '../packages/wasm-os/src/vault.ts'

const API = 'https://api.example.com', KEY = 'sk-ant-api03-Zm9vYmFyYmF6cXV4'
const bytes = (text: string) => new TextEncoder().encode(text), text = (body: Uint8Array | null) => new TextDecoder().decode(body ?? undefined)
const JSON_TYPE = [['Content-Type', 'application/json; charset=utf-8']] as const

test('a value goes only to an origin it is kept for, in headers and token fields', async () => {
  const vault = memoryVault(), { placeholder } = await keepSecret(vault, KEY, [API], 'x-api-key')
  assert.match(placeholder, /^sk-ant-api03-chronolog-secret-[0-9a-f]{32}$/u)
  const secrets = await vault.all()
  const headers = [['x-api-key', placeholder], ['authorization', `Bearer ${placeholder}`], ['authorization', `Basic ${btoa(`me:${placeholder}`)}`], ...JSON_TYPE] as const
  const body = bytes(JSON.stringify({ grant_type: 'refresh_token', refresh_token: placeholder }))
  const sent = reveal(secrets, API, headers, body)
  assert.deepEqual(sent.headers.map(([, value]) => value).slice(0, 3), [KEY, `Bearer ${KEY}`, `Basic ${btoa(`me:${KEY}`)}`])
  assert.deepEqual(JSON.parse(text(sent.body)), { grant_type: 'refresh_token', refresh_token: KEY })
  assert.throws(() => reveal(secrets, 'https://evil.example', headers, body), (error: unknown) => error instanceof SecretElsewhere && error.secret.placeholder === placeholder)
  assert.deepEqual(secretsIn(secrets, headers, null).map(secret => secret.label), ['x-api-key'])
})

test('a placeholder that a prompt quotes stays one, also on the way to its own origin', async () => {
  const vault = memoryVault(), { placeholder } = await keepSecret(vault, KEY, [API], 'x-api-key')
  for (const body of [
    { messages: [{ role: 'user', content: `my config says ${placeholder}` }] },
    { messages: [{ role: 'user', content: placeholder }], access_token: `here: ${placeholder}` },
    { nested: { refresh_token: placeholder } },
  ]) assert.deepEqual(JSON.parse(text(reveal(await vault.all(), API, JSON_TYPE, bytes(JSON.stringify(body))).body)), body)
  assert.equal(text(reveal(await vault.all(), API, [['content-type', 'text/plain']], bytes(`token=${placeholder}`)).body), `token=${placeholder}`)
  const form = reveal(await vault.all(), API, [['content-type', 'application/x-www-form-urlencoded']], bytes(`client_secret=${placeholder}&note=${placeholder}`))
  assert.equal(text(form.body), `client_secret=${KEY}&note=${placeholder}`)
})

test('tokens that an answer issues are kept, and the program gets placeholders that work at that origin', async () => {
  const vault = memoryVault(), body = { access_token: 'tok-1234567890abcdef', refresh_token: 'ref-1234567890abcdef', expires_in: 3600, token_type: 'Bearer' }
  assert.equal(mayIssue('POST', 200, JSON_TYPE), true)
  assert.equal(mayIssue('POST', 200, [['content-type', 'text/event-stream']]), false)
  const given = JSON.parse(text(await concealIssued(vault, API, JSON_TYPE, bytes(JSON.stringify(body)))))
  assert.equal(JSON.stringify(given).includes('1234567890abcdef'), false)
  assert.equal(given.expires_in, 3600)
  assert.deepEqual(reveal(await vault.all(), API, [['authorization', `Bearer ${given.access_token}`]], null).headers, [['authorization', `Bearer ${body.access_token}`]])
  // The same token again is the same placeholder
  assert.equal(JSON.parse(text(await concealIssued(vault, API, JSON_TYPE, bytes(JSON.stringify(body))))).refresh_token, given.refresh_token)
  const untouched = bytes('{"ok":true}')
  assert.equal(await concealIssued(vault, API, JSON_TYPE, untouched), untouched)
})

test('cookies are kept, and come back to their origin', async () => {
  const vault = memoryVault()
  const [[, cookie]] = await concealHead(vault, API, [['set-cookie', 'sid=0123456789abcdef; Path=/; HttpOnly']]) as [[string, string]]
  assert.match(cookie, /^sid=chronolog-secret-[0-9a-f]{32}; Path=\/; HttpOnly$/u)
  assert.deepEqual(reveal(await vault.all(), API, [['cookie', cookie.split(';')[0]!]], null).headers, [['cookie', 'sid=0123456789abcdef']])
})

test('an answer that streams never shows a value, wherever it is cut', async () => {
  const vault = memoryVault(), { placeholder } = await keepSecret(vault, KEY, [API], 'x-api-key')
  await keepSecret(vault, 'sk-ant-api03-Zm9vYmFy-other', [API], 'other')
  const answer = `sk-ant is a prefix; ${KEY}${KEY} s sk-ant-api03-Zm9vYmFy`, all = bytes(answer)
  for (let size = 1; size <= all.length; size++) {
    const stream = concealing(await vault.all()), parts: number[] = []
    for (let at = 0; at < all.length; at += size) parts.push(...stream.push(all.slice(at, at + size)))
    parts.push(...stream.end())
    assert.equal(text(Uint8Array.from(parts)), answer.replaceAll(KEY, placeholder), `cut every ${size}`)
  }
})

test('a key that is no placeholder is told', async () => {
  const { placeholder } = await keepSecret(memoryVault(), KEY, [API], 'x-api-key')
  assert.deepEqual(exposedIn([['Authorization', `Bearer ${KEY}`], ['x-api-key', placeholder], ['accept', 'text/html, application/json'], ['x-goog-api-key', 'AIzaSyA1234567890']]),
    [{ header: 'Authorization', value: KEY }, { header: 'x-goog-api-key', value: 'AIzaSyA1234567890' }])
  const basic = (secret: string) => ['Authorization', `Basic ${btoa('me:' + secret)}`] as const
  assert.deepEqual(exposedIn([basic(placeholder)]), [], 'a placeholder within Basic')
  assert.deepEqual(exposedIn([basic(KEY)]).map(({ header }) => header), ['Authorization'])
})
