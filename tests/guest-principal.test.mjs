import test from 'node:test'
import assert from 'node:assert/strict'
import { guestPrincipal, participantGuestUser } from '../packages/sandbox/src/index.mjs'

test('a principal the guest can store passes through unchanged', () => {
  assert.equal(guestPrincipal('acct-ada'), 'acct-ada')
  assert.equal(guestPrincipal('a'.repeat(128)), 'a'.repeat(128))
})

test('account ids with a kind prefix and long device keys become a stable hash', () => {
  const hosted = guestPrincipal('hosted:01JABCDEF')
  assert.match(hosted, /^sha256-[0-9a-f]{64}$/)
  assert.equal(guestPrincipal('hosted:01JABCDEF'), hosted)
  assert.notEqual(guestPrincipal('hosted:01JABCDEG'), hosted)
  assert.match(guestPrincipal('ab'.repeat(1952)), /^sha256-[0-9a-f]{64}$/)
  for (const id of ['hosted:x', 'ab'.repeat(1952)]) assert.ok(guestPrincipal(id).length <= 128)
})

test('participantGuestUser hands execd a principal it accepts', async () => {
  const seen = []
  const machine = { ensureGuestAccount: async ({ principal, name }) => { seen.push(principal); return { user: name, uid: 1001, created: true } } }
  const guestUser = participantGuestUser({ machine, describe: async () => ({ accountId: 'hosted:ada', displayName: 'Ada' }) })
  await guestUser({ actor: 'cd'.repeat(1952) })
  assert.match(seen[0], /^[A-Za-z0-9_.-]{1,128}$/)
})
