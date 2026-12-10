// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { authorizeHttp, credentialHeaders } from '../packages/wasm-os/src/http-policy.mjs'

const host = 'api.example.org'
const policy = { rules: [{ host, methods: ['POST'], pathPrefix: '/v2', secret: 'secret:api' }] }
const request = { format: 'chronolog-http/v2', id: 'a', url: 'https://api.example.org/v2/notes', method: 'POST', secret: 'secret:api', body: { n: 1 } }

test('HTTP policy binds exact host, method, path segments and secret together', () => {
  assert.equal(authorizeHttp(request, policy).method, 'POST')
  for (const path of ['/v20', '/v2/../other', '/v2/%2e%2e/other', '/v2/a%2fb', '/v2/a%255cb', '/v2/a;b']) {
    assert.throws(() => authorizeHttp({ ...request, url: 'https://' + host + path }, policy), /DENIED/)
  }
  for (const patch of [{ url: 'https://user@api.example.org/v2' }, { method: 'GET' }, { method: 'DELETE' },
    { secret: 'secret:other' }, { url: 'https://api.example.org:8888/v2/' }, { headers: {} },
    { bodyRef: 'cas:sha256-' + '0'.repeat(64) }, { body: 'µ'.repeat(5000) }]) {
    assert.throws(() => authorizeHttp({ ...request, ...patch }, policy))
  }
  assert.throws(() => authorizeHttp(request, { allow: [host], mode: 'outbox' }), /DENIED/)
})

test('refresh stays host-side and only selected scalar fields leave the host', async () => {
  const b = await credentialHeaders({
    hostname: host, header: 'X-API-Key', fields: ['$.item.name', 'ok'],
    resolve: () => ({ accessToken: 'expired', expiresAtMs: 0 }), refresh: () => ({ accessToken: 'fresh' }),
  }, host)
  assert.equal(b.headers.get('x-api-key'), 'fresh')
  assert.equal(String(await b.project(Buffer.from('{"item":{"name":"a","private":"fresh"},"ok":true}'))), '{"item":{"name":"a"},"ok":true}')
  for (const name of ['fresh', { token: 'bad' }]) {
    await assert.rejects(b.project(Buffer.from(JSON.stringify({ item: { name }, ok: true }))), /PROJECTION_DENIED/)
  }
})
