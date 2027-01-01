// SPDX-License-Identifier: MIT
// The browser's store of secrets and sent requests, against the part of IndexedDB that it uses. A real browser
// runs it in the Desktop's checks.
import test from 'node:test'
import assert from 'node:assert/strict'
import { deviceStore } from '../packages/wasm-os/src/device-store.ts'

/** IndexedDB in memory: values are copies, and a write counts when its transaction completes. */
function fakeIndexedDb() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>(), state = { full: false }
  const later = (run: () => void) => { setTimeout(run) }
  const request = <T>(result: () => T) => {
    const made: { result?: T, error: unknown, onsuccess?: () => void } = { error: null }
    later(() => { made.result = result(); made.onsuccess?.() })
    return made
  }
  const factory = { open(name: string) {
    const fresh = !databases.has(name), stores = databases.get(name) ?? new Map<string, Map<string, unknown>>()
    databases.set(name, stores)
    const db = {
      createObjectStore(store: string) { stores.set(store, new Map()) },
      close() {},
      transaction(store: string, mode = 'readonly') {
        const rows = stores.get(store)!, work: (() => void)[] = []
        const transaction: { error: unknown, oncomplete?: () => void, onabort?: () => void, objectStore: () => unknown } = { error: null, objectStore: () => ({
          put(value: unknown, key: string) { assert.equal(mode, 'readwrite'); const copy = structuredClone(value); work.push(() => rows.set(key, copy)) },
          delete(key: string) { assert.equal(mode, 'readwrite'); work.push(() => rows.delete(key)) },
          get: (key: string) => request(() => structuredClone(rows.get(key))),
          getAll: () => request(() => structuredClone([...rows.values()])),
          getAllKeys: () => request(() => [...rows.keys()]),
        }) }
        if (mode === 'readwrite') later(() => {
          if (state.full) { transaction.error = new Error('QuotaExceededError'); return transaction.onabort?.() }
          for (const run of work) run()
          transaction.oncomplete?.()
        })
        return transaction
      },
    }
    const opening: { result: typeof db, onupgradeneeded?: () => void, onsuccess?: () => void } = { result: db }
    later(() => { if (fresh) opening.onupgradeneeded?.(); opening.onsuccess?.() })
    return opening
  } }
  return { factory: factory as unknown as IDBFactory, state }
}

test('a later write of the same request that fails is kept, whatever the earlier one did', async () => {
  const { factory, state } = fakeIndexedDb()
  const { journal } = deviceStore('p', factory)
  const first = journal.set('k', { phase: 'dispatching' }), second = journal.set('k', { phase: 'receipt', delivery: 'later' })
  await first
  state.full = true
  await second
  assert.deepEqual(await journal.get('k'), { phase: 'receipt', delivery: 'later' })
})

const secret = { placeholder: 'chronolog-secret-1', value: 'a-key-of-some-length', origins: ['https://a.test'], label: 'key' }

test('secrets and sent requests are there in the next tab, and gone once deleted', async () => {
  const { factory } = fakeIndexedDb()
  const first = deviceStore('p', factory), second = deviceStore('p', factory)
  await first.vault.put(secret)
  await first.vault.put({ ...secret, origins: ['https://a.test', 'https://b.test'] })
  await first.journal.set('k', { phase: 'dispatching' })
  assert.deepEqual(await second.vault.all(), [{ ...secret, origins: ['https://a.test', 'https://b.test'] }])
  assert.deepEqual(await second.journal.get('k'), { phase: 'dispatching' })
  assert.deepEqual(await second.journal.keys(), ['k'])
  await second.vault.delete(secret.placeholder)
  await second.journal.delete('k')
  assert.deepEqual(await first.vault.all(), [])
  assert.equal(await first.journal.get('k'), null)
  assert.deepEqual(await first.journal.keys(), [])
})

test('a full store says so for a secret, and this page still knows what it sent', async () => {
  const { factory, state } = fakeIndexedDb()
  const store = deviceStore('p', factory)
  await store.journal.set('old', { phase: 'dispatching' })
  state.full = true
  await assert.rejects(store.vault.put(secret), /QuotaExceededError/u)
  await store.journal.set('k', { phase: 'dispatching' })
  await store.journal.delete('old')
  assert.deepEqual(await store.journal.get('k'), { phase: 'dispatching' })
  assert.equal(await store.journal.get('old'), null)
  assert.deepEqual(await store.journal.keys(), ['k'])
})

test('without IndexedDB a secret is refused, not lost quietly', async () => {
  const none = undefined as unknown as IDBFactory, store = deviceStore('p', none)
  await assert.rejects(store.vault.put(secret), /DEVICE_STORE_MISSING/u)
  await store.journal.set('k', { phase: 'dispatching' })
  assert.deepEqual(await store.journal.get('k'), { phase: 'dispatching' })
})
