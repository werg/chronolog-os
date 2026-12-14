// SPDX-License-Identifier: MIT
// A log with an OS `os/dev`, its drive and a process tree, for foreground job tests.
import assert from 'node:assert/strict'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { osBuiltins } from '../packages/vm/src/db.mjs'
import { bindOsTopic } from '../packages/wasm-os/src/os-browser.mjs'
import { createOs, jobDescriptors } from '../packages/wasm-os/src/os.mjs'
import { execOnOs } from '../packages/wasm-os/src/jobs.mjs'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.mjs'
import { quickSettlement } from './helpers.mjs'

export const TTY = Object.freeze({ cols: 80, rows: 24 })
/** Terminal output as plain words: escape sequences and carriage returns become spaces. */
export const plain = text => String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][A-Z0-9]|\x1b[=>]/gu, ' ').replace(/[ \r]+/gu, ' ')

/**
 * `jobs(cas)` returns the OS `jobs` map (command -> descriptor ref or launcher entry); the process
 * tree admits their descriptors.
 */
export async function openJobOs(t, jobs) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'alice' })
  const genesis = await createLog(host, { settlement: quickSettlement(host), creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev', 'procs'] }] })
  const open = derive => LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(),
    syncIntervalMs: 0, builtins: osBuiltins(), derive })
  const app = await open({ policy: { mode: 'execute' }, attest: true })
  t.after(() => app.close())
  await app.sync()
  await bindOsTopic(app, 'vfs', { accountsTopic: 'os/dev' })
  const os = await createOs(app, { name: 'dev', packages: {}, jobs: await jobs(app.cas) })
  const config = app.session.authority.latest().registers.bindings.get('os/dev').config
  await bindProcTree(app, { descriptors: jobDescriptors(config) })
  const proc = (pid, session = app) => session.query('procs', { query: 'get', arguments: { pid } })
  const deliver = (pid, data) => [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid, kind: 'stdin', data, step: true } } }]
  // Each input is one signed operation; it applies the drive writes its step stages.
  const send = async (pid, data, { operationId = `key.${globalThis.crypto.randomUUID()}` } = {}) => {
    const updates = deliver(pid, data)
    const preview = await app.simulate({ updates, operationId })
    assert.ok(preview.outcomes.every(o => o.outcome === 'accepted'), JSON.stringify(preview.outcomes))
    if (preview.states?.procs?.driveOutput?.commands?.length) {
      updates.push({ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'procs' } } })
    }
    const done = await (await app.submit({ domain: 'os', operationId, attest: true, updates })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode)
    await app.sync()
    return proc(pid)
  }
  /** The outcome of an input that is only previewed: refused inputs are never signed. */
  const preview = async (pid, data) => (await app.simulate({ updates: deliver(pid, data) })).outcomes
  const exec = (argv, pid, extra = {}) => execOnOs(app, { name: 'dev', argv, pid, tty: TTY, cwd: '/mnt', ...extra })
  const file = (path, session = app) => session.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })
  const writeFile = async (path, text) => {
    const done = await (await app.submit({ domain: 'os', attest: true, updates: [{ topic: 'vfs', command: 'writeFile',
      input: { command: 'writeFile', arguments: { path, text } } }] })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode)
    await app.sync()
  }
  return { app, os, host, genesis, identity, open, proc, send, preview, exec, file, writeFile }
}
