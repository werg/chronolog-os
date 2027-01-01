// SPDX-License-Identifier: MIT
// What the browser of one person keeps for their programs, in IndexedDB: the values of keys and tokens
// (vault.ts) and the requests that were sent (outside.ts). Tabs share it. Nothing of it is on a log, and whoever
// can run scripts at this page's origin can read it, as with everything that a browser keeps for a site.
import type { HttpJournal, HttpJournalRow } from './http.ts'
import type { Secret, Vault } from './vault.ts'

const answered = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error ?? new Error('DEVICE_STORE_FAILED'))
})

/** The stores under `name`. Without IndexedDB, as in some private windows, a call that keeps a secret fails. */
export function deviceStore(name = 'chronolog-os', factory: IDBFactory | undefined = globalThis.indexedDB): { vault: Vault, journal: HttpJournal, close: () => Promise<void> } {
  let opened: Promise<IDBDatabase> | null = null
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (!factory) throw new Error('DEVICE_STORE_MISSING')
    const request = factory.open(name, 1)
    request.onupgradeneeded = () => { for (const store of ['secrets', 'requests']) request.result.createObjectStore(store) }
    request.onerror = () => reject(request.error ?? new Error('DEVICE_STORE_FAILED'))
    request.onsuccess = () => {
      const db = request.result
      // Another tab deletes or renews it, or the browser takes it away: the next call opens it again
      db.onversionchange = () => { db.close(); opened = null }
      db.onclose = () => { opened = null }
      resolve(db)
    }
  }).catch((error: unknown) => { opened = null; throw error })
  /** Done once the browser has it, and not already when it took the call. */
  const write = async (store: string, act: (at: IDBObjectStore) => void) => {
    const transaction = (await open()).transaction(store, 'readwrite')
    act(transaction.objectStore(store))
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('DEVICE_STORE_FAILED'))
    })
  }
  const read = async <T>(store: string, act: (at: IDBObjectStore) => IDBRequest<T>) => answered(act((await open()).transaction(store).objectStore(store)))
  // A full or closed store must not send a request twice in the page that sent it
  const here = new Map<string, HttpJournalRow | null>()
  const lenient = async (key: string, value: HttpJournalRow | null) => {
    here.set(key, value)
    try {
      await write('requests', at => { if (value) at.put(value, key); else at.delete(key) })
      // What was set meanwhile is for its own write, which may fail
      if (here.get(key) === value) here.delete(key)
    } catch { /* `here` has it */ }
  }
  return {
    vault: {
      all: () => read('secrets', at => at.getAll() as IDBRequest<Secret[]>),
      put: secret => write('secrets', at => at.put(secret, secret.placeholder)),
      delete: placeholder => write('secrets', at => at.delete(placeholder)),
    },
    journal: {
      async get(key) {
        const mine = here.get(key)
        if (mine !== undefined) return mine
        return await read('requests', at => at.get(key) as IDBRequest<HttpJournalRow | undefined>).catch(() => null) ?? null
      },
      set: (key, value) => lenient(key, value),
      delete: key => lenient(key, null),
      async keys() {
        const stored = await read('requests', at => at.getAllKeys()).catch(() => [])
        return [...new Set([...stored.map(String), ...here.keys()])].filter(key => here.get(key) !== null)
      },
    },
    async close() { const db = await opened?.catch(() => null); opened = null; db?.close() },
  }
}
