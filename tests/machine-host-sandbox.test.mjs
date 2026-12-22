//! The machine host inside the reducer sandbox: chronolog:machine (the canonical reactor) and the
//! real chronolog/vfs: Linux booted by the host's own boot derivation, then a command on it against
//! a drive state from the log.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { QuickJsSandbox } from '@chronolog/materializer'
import { DEFAULT_RUNTIME_MANIFEST } from '@chronolog/protocol'
import { preloadRamTree } from '../packages/riscv-core/ts/reactor.mjs'
import { installMachineHost, linuxBootBundle, putBootBundle } from '../packages/vm/src/machines.mjs'
import { createOsTestSession } from './helpers.mjs'
import { present } from './present.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const T = 1_765_000_000_000
const dave = { principal: 'acct_dave_7f3e', user: 'dave', uid: 1001 }
const erin = { principal: 'acct_erin_91c2', user: 'erin', uid: 1002 }

test('machine host in the sandbox: one command on the canonical machine against the log drive, twice the same, and the same again faulting in every RAM page', { skip: !HAS_ALPINE, timeout: 1_800_000 }, async () => {
  const { app } = await createOsTestSession()
  try {
    await app.submit({ updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/input.txt', base64: Buffer.from('from the log\n').toString('base64') } } }] }).then(s => s.finalized())
    // Each vendored package declares its own copy of the store class
    const cas = /** @type {any} */ (app.cas)
    const { emulator, host, hostImports: std } = await installMachineHost(cas)
    const snapshot = app.session.captureSnapshot()
    // A topic's state is open JSON
    const drive = /** @type {any} */ (present(snapshot.domains.get(present(snapshot.topicToDomain.get('vfs')))).states.get('vfs'))
    const sandbox = new QuickJsSandbox()
    const linux = linuxBootBundle({ linuxDir: LINUX_DIR })
    const bundle = await putBootBundle(cas, linux.bytes)
    let machine = null
    /** @type {(inputs: any, store?: any) => Promise<any>} */ // the result's `ok` unions are not narrowed without strictNullChecks; `value` is open JSON
    const derive = (inputs, store = cas) => sandbox.invoke({
      imports: { ...std, 'chronolog/machine-host': host },
      builtins: DEFAULT_RUNTIME_MANIFEST.builtins,
      machine: { emulators: [emulator], maxRamBytes: 1 << 30 },
      moduleSpecifier: 'chronolog/machine-host',
      exportName: 'default',
      method: 'derive',
      logId: 'a'.repeat(64),
      state: null,
      payload: {
        emulator: `cas:sha256-${emulator}`,
        context: { drive, users: [dave, erin] },
        inputs: { ...inputs, timeMs: T, author: 'c'.repeat(64), opId: 'd'.repeat(64) },
      },
      tx: { logId: 'a'.repeat(64), opId: 'b'.repeat(64), author: 'c'.repeat(64), authorTimestampMs: T, operationId: 'b'.repeat(64) },
      topics: {},
      executionState: null,
      publicOnly: true,
      cas: store,
      casPartition: 'public',
      readOnly: false,
      maxMemoryBytes: 256 * 1024 * 1024,
      maxFuel: 1_000_000_000,
      reportUsage: true,
    })
    // The image: Linux booted in the same host, as the vm topic's `boot` does
    let t0 = Date.now()
    const booted = await derive({ boot: { bundle, profile: linux.profile }, maxCycles: 200_000_000_000 })
    console.log(`# boot derivation: ${Date.now() - t0} ms`, booted.ok ? JSON.stringify(booted.usage) : `${booted.code} ${booted.detail ?? ''}`)
    assert.equal(booted.ok, true, booted.ok ? '' : `${booted.code} ${booted.detail ?? ''}`)
    machine = booted.value.output.machine
    assert.match(booted.value.output.result.stdout, /CHRONOLOG_ALPINE_READY/u)
    // The RAM image must be readable synchronously: walk it into the store's cache
    const ramNodes = await preloadRamTree(cas, machine.ramRoot.replace(/^cas:sha256-/u, ''))
    const invoke = (store = cas) => derive({
      machine,
      command: { cmd: 'set -e; whoami; cat /mnt/input.txt; echo made > /mnt/made.txt; ls /mnt', account: dave },
      maxCycles: 20_000_000_000,
    }, store)
    const runs = []
    const usages = []
    for (let i = 0; i < 2; i++) {
      const t = Date.now()
      const r = await invoke()
      console.log(`# sandbox run ${i}: ${Date.now() - t} ms`, r.ok ? JSON.stringify(r.usage) : `${r.code} ${r.detail ?? ''}`)
      assert.equal(r.ok, true, r.ok ? '' : `${r.code} ${r.detail ?? ''}`)
      runs.push({ ...r.value.output, reads: r.value.reads })
      usages.push(r.usage)
    }
    // A replica that holds none of the RAM: each node arrives only when the run asks for it (with its
    // siblings, as a store fetches). Resumable faults continue the machine where it stopped, so the
    // run, its reads and its usage are the run that had every page
    // ...and one that fetches a node at a time, so the run stops and resumes once per node it needs
    for (const siblings of [true, false]) {
      const hidden = new Set([...ramNodes.keys()].filter(h => h !== machine.ramRoot.replace(/^cas:sha256-/u, '')))
      let fetches = 0
      const lazy = new Proxy(cas, {
        get(target, prop) {
          if (prop === 'getSync') return (h, partition) => (hidden.has(h) ? null : target.getSync(h, partition))
          if (prop === 'getSyncView') return (h, partition) => (hidden.has(h) ? null : target.getSyncView(h, partition))
          if (prop === 'hasSync') return (h, partition) => !hidden.has(h) && target.hasSync(h, partition)
          if (prop === 'ensureLoaded') {
            return async (h, partition, opts = {}) => {
              fetches++
              hidden.delete(h)
              const parent = siblings && opts.siblingsOf !== undefined ? target.getSync(opts.siblingsOf, 'any') : null
              for (const link of parent?.links ?? []) hidden.delete(link)
              return target.ensureLoaded(h, partition, opts)
            }
          }
          const v = Reflect.get(target, prop, target)
          return typeof v === 'function' ? v.bind(target) : v
        },
      })
      const t = Date.now()
      const lazyRun = await invoke(lazy)
      console.log(`# faulting run (${siblings ? 'with siblings' : 'one node at a time'}): ${Date.now() - t} ms, ${fetches} fetches, ${hidden.size} nodes never needed`, lazyRun.ok ? JSON.stringify(lazyRun.usage) : `${lazyRun.code} ${lazyRun.detail ?? ''}`)
      assert.equal(lazyRun.ok, true, lazyRun.ok ? '' : `${lazyRun.code} ${lazyRun.detail ?? ''}`)
      assert.ok(fetches > 10, `the run faulted pages in (${fetches} fetches)`)
      assert.deepEqual({ ...lazyRun.value.output, reads: lazyRun.value.reads }, runs[0], 'faulting changes nothing about the run')
      assert.deepEqual(lazyRun.usage, usages[0], 'nor what it is charged')
    }
    const [a, b] = runs
    assert.equal(a.result.exitCode, 0, JSON.stringify(a))
    assert.deepEqual(a.result.stdout.split('\n').slice(0, 2), ['dave', 'from the log'])
    assert.deepEqual(a.commands.map(c => [c.command, c.arguments.path]), [['mkdir', '/home'], ['mkdir', '/home/dave'], ['writeFile', '/made.txt']], 'the user\'s home is made on the drive')
    assert.ok(Object.hasOwn(a.reads.entries, '/input.txt'))
    assert.deepEqual(b, a)

    // Inside the guest: a command runs as its user, and neither /etc/passwd nor `chronolog nscd`
    // (erin, looked up through the share) tells anyone which account is behind a user
    const asDave = await derive({ machine, command: { cmd: "id -u; cat /etc/passwd; python3 -c 'import pwd; print(*pwd.getpwnam(\"erin\"), sep=\":\")'", account: dave }, maxCycles: 20_000_000_000 })
    assert.equal(asDave.ok, true, asDave.ok ? '' : `${asDave.code} ${asDave.detail ?? ''}`)
    const seen = asDave.value.output.result
    assert.equal(seen.exitCode, 0, JSON.stringify(seen))
    assert.equal(seen.stdout.split('\n')[0], '1001', 'the command runs as its user, never uid 0')
    assert.match(seen.stdout, /^dave:x:1001:1000::\/home\/dave:\/bin\/bash$/mu)
    assert.match(seen.stdout, /^erin:x:1002:1000::\/home\/erin:\/bin\/bash$/mu, 'nscd answers for another user')
    assert.doesNotMatch(seen.stdout, /acct_|chronolog=/u, 'no account id in /etc/passwd or in nscd answers')
    // ...and one without an account never runs: not as uid 0, not at all
    const noAccount = await derive({ machine, command: { cmd: 'id -u > /mnt/ran-as.txt; id -u' }, maxCycles: 20_000_000_000 })
    assert.equal(noAccount.ok, true, noAccount.ok ? '' : `${noAccount.code} ${noAccount.detail ?? ''}`)
    const refused = noAccount.value.output
    assert.deepEqual(refused.result, { exitCode: 125, stdout: '', stderr: 'chronolog: EXEC_NO_ACCOUNT\n' }, 'an exec with no account never runs as uid 0')
    assert.equal((refused.commands ?? []).some(c => c.arguments?.path === '/ran-as.txt'), false, 'nothing it would have written reaches the drive')
  } finally {
    await app.close()
  }
})
