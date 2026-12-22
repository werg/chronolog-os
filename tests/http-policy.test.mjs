// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkHttpRequest, credentialHeaders, httpRequestOrigin } from '../packages/wasm-os/src/http-policy.mjs'

const host = 'api.example.org'
const request = { format: 'chronolog-http/v2', id: 'a', url: 'https://api.example.org/v2/notes', method: 'POST', secret: 'secret:api', body: { n: 1 } }

test('a request is shown by the origin it reaches, and only https without user information passes', () => {
  assert.deepEqual(checkHttpRequest(request).origin, 'https://api.example.org')
  assert.equal(checkHttpRequest({ ...request, url: 'https://API.Example.org:8443/x' }).origin, 'https://api.example.org:8443')
  assert.equal(httpRequestOrigin('https://API.Example.org:8443/x?y'), 'https://api.example.org:8443')
  assert.equal(httpRequestOrigin('http://api.example.org/'), null)
  for (const patch of [{ url: 'https://user@api.example.org/v2' }, { url: 'http://api.example.org/v2' },
    { url: 'https://api.example.org:443/v2' }, { url: 'https://ex%61mple.org/' }, { url: 'https://api.example.org/a b' },
    { method: 'GET' }, { method: 'TRACE' }, { headers: {} }, { secret: 'token' },
    { bodyRef: 'cas:sha256-' + '0'.repeat(64) }, { body: 'µ'.repeat(5000) }]) {
    assert.throws(() => checkHttpRequest({ ...request, ...patch }), /HTTP_INVALID/, JSON.stringify(patch))
  }
  // Only the v2 form exists: a v1 GET intent or a request without a method is refused.
  assert.throws(() => checkHttpRequest({ format: 'chronolog-http/v1', id: 'a', url: 'https://api.example.org/v2/notes' }), /HTTP_INVALID/)
  assert.throws(() => checkHttpRequest({ format: 'chronolog-http/v2', id: 'a', url: 'https://api.example.org/v2/notes' }), /HTTP_INVALID/)
})

test('refresh stays on the owner\'s device and only selected scalar fields enter the receipt', async () => {
  const b = await credentialHeaders({
    hostname: host, header: 'X-API-Key', fields: ['$.item.name', 'ok'],
    resolve: () => ({ accessToken: 'expired', expiresAtMs: 0 }), refresh: () => ({ accessToken: 'fresh' }),
  }, host)
  assert.equal(b.headers.get('x-api-key'), 'fresh')
  const encode = value => new TextEncoder().encode(JSON.stringify(value))
  assert.equal(new TextDecoder().decode(await b.project(encode({ item: { name: 'a', private: 'fresh' }, ok: true }), 200)), '{"item":{"name":"a"},"ok":true}')
  for (const name of ['fresh', { token: 'bad' }]) {
    await assert.rejects(b.project(encode({ item: { name }, ok: true }), 200), /PROJECTION_DENIED/)
  }
  await assert.rejects(credentialHeaders({ hostname: 'other.example', fields: ['ok'], resolve: () => 't' }, host), /HANDLE_DENIED/)
})
