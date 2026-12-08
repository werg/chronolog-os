//! Chaos test for a real Linux guest on the replicated `chronolog/vfs` CRDT.
//!
//! A booted Linux guest edits `/mnt` (9P, `cache=none`) while two remote peers edit the same log
//! through lossy, duplicating, partitioned links, go offline and crash/restart. The guest's own
//! peer (`vmhost`, configured like a production sandbox session: no sync timer) runs over a lossy,
//! duplicating, jittery link. Mid-run the guest also checkpoints, rewinds to random earlier
//! checkpoints and reads remote files. After healing:
//!
//! 1. All replicas (both remote peers and the VM's) hold the identical tree, and so does a late
//!    joiner replaying the log.
//! 2. The guest sees exactly that converged tree through `/mnt` (every file, byte for byte).
//! 3. The guest's own files equal the guest's model; each remote peer's files equal its model.
//! 4. Mid-run, every guest read of a remote file returned a value that peer actually wrote (no
//!    phantom or torn reads), and every rewind restored the guest's RAM state of that checkpoint
//!    while the log-backed `/mnt` kept every write made after it.
//! 5. A live fork of the converged machine sees the same `/mnt`.
//!
//! `CHAOS_ARCH=riscv64|arm64 CHAOS_SEEDS=5 CHAOS_STEPS=60 node --test tests/vm-crdt-chaos.test.mjs`

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createLogIdentity, LogApplicationSession } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { ChaosNet, ChaosPeer, healAndConverge, isChaos, mulberry32, trapStrayRejections, vfsSnapshot } from './chaos/harness.mjs'
import { createOsTestSession } from './helpers.mjs'
import { rangeBytes } from '../packages/os-runtime/src/bytes.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS = {
  arm64: existsSync(resolve(LINUX_DIR, 'Image-arm64')) && existsSync(resolve(LINUX_DIR, 'alpine-aarch64-initramfs.cpio')),
  riscv64: existsSync(resolve(LINUX_DIR, 'fw_jump.bin')) && existsSync(resolve(LINUX_DIR, 'Image')) && existsSync(resolve(LINUX_DIR, 'alpine-riscv64-initramfs.cpio')),
}
const ARCH = process.env.CHAOS_ARCH ?? (HAS.arm64 ? 'arm64' : 'riscv64')
const SEEDS = (process.env.CHAOS_SEEDS ?? '5').split(',').map(Number)
const STEPS = Number(process.env.CHAOS_STEPS ?? 36)
const sha = text => createHash('sha256').update(text).digest('hex')
const vfsUpdate = (command, args) => ({ topic: 'vfs', input: { command, arguments: args } })

async function localStat(app, path) {
  const view = await app.readView()
  try {
    const st = await view.query('vfs', { query: 'stat', arguments: { path } })
    if (!st || st.kind !== 'file') return null
    const rr = await view.query('vfs', { query: 'readRange', arguments: { path, offset: 0, length: Number(st.size ?? 0) } })
    return { opId: st.opId, text: Buffer.from(rangeBytes(rr)).toString('utf8') }
  } finally {
    view.release()
  }
}

async function sh(vm, cmd) {
  const r = await vm.exec({ cmd, timeoutMs: 60_000 })
  assert.equal(r.exitCode, 0, `guest: ${cmd}\n${r.stderr}`)
  return r.stdout
}

/** Every regular file the guest sees under /mnt (minus the synthetic control tree): path -> sha256. */
const TREE_PY = `
import hashlib, json, os
out = {}
for root, dirs, files in os.walk('/mnt'):
    if root == '/mnt' and 'chronolog' in dirs:
        dirs.remove('chronolog')
    for f in files:
        p = os.path.join(root, f)
        with open(p, 'rb') as fh:
            out[p[len('/mnt'):]] = hashlib.sha256(fh.read()).hexdigest()
print(json.dumps(out, sort_keys=True))
`

async function guestTree(vm) {
  const r = await vm.exec({ argv: ['python3', '-c', TREE_PY], timeoutMs: 60_000 })
  assert.equal(r.exitCode, 0, r.stderr)
  return JSON.parse(r.stdout)
}

async function runVmChaos(seed) {
  const rng = mulberry32(seed)
  const { host, genesis, app: setupApp, identity: aliceId } = await createOsTestSession()
  const ids = { alice: aliceId, bob: createLogIdentity({ accountId: 'bob' }), vmhost: createLogIdentity({ accountId: 'vmhost' }) }
  for (const name of ['bob', 'vmhost']) await setupApp.admitMember({ principalHex: ids[name].publicKeyHex, role: 'writer', accountId: name })
  await setupApp.sync()
  await setupApp.close()

  const net = new ChaosNet(host, rng, { dropBefore: 0.1, dropAfter: 0.08, duplicate: 0.1 })
  net.enabled = false
  const remotes = [
    await new ChaosPeer({ name: 'alice', identity: ids.alice, genesis, net, store: new MemoryBytesStore() }).open(),
    await new ChaosPeer({ name: 'bob', identity: ids.bob, genesis, net, store: new MemoryBytesStore() }).open(),
  ]
  const vmPeer = await new ChaosPeer({ name: 'vmhost', identity: ids.vmhost, genesis, net, store: new MemoryBytesStore() }).open()
  const peers = [...remotes, vmPeer]
  for (const p of peers) assert.ok(await p.trySync(), `${p.name} bootstrap`)

  const vm = new TendrilMachine({ id: `vm-chaos-${seed}`, app: vmPeer.app, arch: ARCH })
  let fork = null
  const trace = []
  try {
    const boot = await vm.start()
    assert.equal(boot.state, 'running')
    await sh(vm, 'mkdir -p /mnt/guest && echo 0 > /tmp/ctr')
    net.enabled = true

    let seq = 0
    const token = who => `${who}#${seed}.${++seq}.${rng.int(1e6).toString(36)}`
    const guestModel = new Map() // /guest/... -> text
    const remoteModels = { alice: new Map(), bob: new Map() }
    const remoteHistory = new Map() // path -> Set of every text ever written there
    const uncertain = new Set()
    const shared = []
    const checkpoints = [] // { root, ctr }
    let ctr = 0
    const counts = { guestOps: 0, remoteOps: 0, guestRemoteReads: 0, checkpoints: 0, rewinds: 0, crashes: 0 }

    const guestActions = {
      async write() {
        const path = `/guest/g${rng.int(5)}.txt`
        const text = token('guest')
        await sh(vm, `printf %s '${text}' > /mnt${path}`)
        guestModel.set(path, text)
      },
      async append() {
        const files = [...guestModel.keys()]
        if (files.length === 0) return guestActions.write()
        const path = rng.pick(files)
        const text = `+${token('guest')}`
        await sh(vm, `printf %s '${text}' >> /mnt${path}`)
        guestModel.set(path, guestModel.get(path) + text)
      },
      async remove() {
        const files = [...guestModel.keys()]
        if (files.length === 0) return guestActions.write()
        const path = rng.pick(files)
        await sh(vm, `rm /mnt${path}`)
        guestModel.delete(path)
      },
      async rename() {
        const files = [...guestModel.keys()]
        if (files.length === 0) return guestActions.write()
        const from = rng.pick(files)
        const to = `/guest/r${++seq}.txt`
        await sh(vm, `mv /mnt${from} /mnt${to}`)
        guestModel.set(to, guestModel.get(from))
        guestModel.delete(from)
      },
      async readRemote() {
        const who = rng.pick(['alice', 'bob'])
        const path = `/peers/${who}/f${rng.int(4)}.txt`
        const got = await sh(vm, `cat /mnt${path} 2>/dev/null || printf %s __ABSENT__`)
        counts.guestRemoteReads++
        if (got !== '__ABSENT__') {
          assert.ok(remoteHistory.get(path)?.has(got), `guest read ${path} = ${JSON.stringify(got)}: never written by ${who}`)
        }
      },
      async counter() {
        ctr = Number((await sh(vm, 'n=$(cat /tmp/ctr); echo $((n+1)) > /tmp/ctr; cat /tmp/ctr')).trim())
      },
      async checkpoint() {
        const saved = await vm.checkpoint({ label: `chaos-${seq}` })
        checkpoints.push({ root: saved.checkpointRoot, ctr })
        counts.checkpoints++
      },
      async rewind() {
        if (checkpoints.length === 0) return guestActions.checkpoint()
        const target = rng.pick(checkpoints)
        await vm.rewind(target.root)
        counts.rewinds++
        const got = Number((await sh(vm, 'cat /tmp/ctr')).trim())
        assert.equal(got, target.ctr, 'rewind restores guest RAM state (/tmp is tmpfs)')
        ctr = got
        // /mnt is the log, not RAM: every guest write made after the checkpoint is still there
        for (const [path, text] of guestModel) {
          assert.equal(await sh(vm, `cat /mnt${path}`), text, `after rewind, ${path} keeps its latest content`)
        }
      },
    }
    const remoteAction = async p => {
      const kind = rng.pick(['write', 'write', 'append', 'remove', 'contested', 'contested', 'sync', 'sync', 'offline', 'partition', 'crash'])
      trace.push(`${p.name} ${kind}`)
      const model = remoteModels[p.name]
      const submit = async (updates, paths) => {
        try {
          return await p.app.submit({ updates })
        } catch (err) {
          if (!isChaos(err)) throw err
          for (const x of paths) uncertain.add(x)
          return null
        }
      }
      const remember = (path, text) => {
        if (!remoteHistory.has(path)) remoteHistory.set(path, new Set())
        remoteHistory.get(path).add(text)
      }
      counts.remoteOps++
      switch (kind) {
        case 'write': {
          const path = `/peers/${p.name}/f${rng.int(4)}.txt`
          const text = token(p.name)
          remember(path, text)
          if (await submit([vfsUpdate('writeFile', { path, text, concurrency: 'lww' })], [path])) model.set(path, text)
          break
        }
        case 'append': {
          const files = [...model.keys()]
          if (files.length === 0) break
          const path = rng.pick(files)
          const text = model.get(path) + `+${token(p.name)}`
          remember(path, text)
          if (await submit([vfsUpdate('append', { path, text: text.slice(model.get(path).length) })], [path])) model.set(path, text)
          break
        }
        case 'remove': {
          const files = [...model.keys()]
          if (files.length === 0) break
          const path = rng.pick(files)
          if (await submit([vfsUpdate('delete', { path })], [path])) model.delete(path)
          break
        }
        case 'contested': {
          const path = rng.pick(['/shared/a.txt', '/shared/b.txt'])
          const seen = await localStat(p.app, path)
          const text = token(p.name)
          const op = await submit([vfsUpdate('writeFile', { path, text, concurrency: 'conflict-fork', expectedOpId: seen ? seen.opId : null })], [])
          shared.push({ token: text, saw: seen?.text ?? null, certain: op !== null })
          break
        }
        case 'sync':
          await p.trySync()
          break
        case 'offline':
          p.setOffline(!p.offline)
          break
        case 'partition':
          p.setPartitioned(!p.link.partitioned)
          break
        case 'crash':
          counts.crashes++
          await p.crashAndRestart()
          break
      }
    }

    const guestWeights = [['write', 6], ['append', 3], ['remove', 2], ['rename', 2], ['readRemote', 4], ['counter', 4], ['checkpoint', 2], ['rewind', 2]]
    const guestTotal = guestWeights.reduce((s, [, w]) => s + w, 0)
    const pickGuest = () => {
      let x = rng.int(guestTotal)
      for (const [name, w] of guestWeights) if ((x -= w) < 0) return name
      return 'write'
    }
    for (let step = 0; step < STEPS; step++) {
      const g = pickGuest()
      trace.push(`step ${step}: guest ${g}`)
      counts.guestOps++
      // the guest and 0-2 remote peers act concurrently
      await Promise.all([guestActions[g](), ...rng.shuffle(remotes).slice(0, rng.int(3)).map(remoteAction)])
    }

    // ---- heal and check
    const { rounds, snapshots } = await healAndConverge(peers, net, rng)
    for (let i = 1; i < snapshots.length; i++) assert.deepEqual(snapshots[i], snapshots[0], `${peers[i].name} diverged`)
    const final = snapshots[0]
    const joiner = await LogApplicationSession.open({ genesis, identity: ids.alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
    try {
      await joiner.sync()
      assert.deepEqual(await vfsSnapshot(joiner), final, 'late joiner replay')
    } finally {
      await joiner.close()
    }

    // 2. the guest sees exactly the converged tree
    const expectedGuest = Object.fromEntries(Object.entries(final.entries).filter(([, e]) => e.kind === 'file').map(([path, e]) => [path, sha(e.text)]))
    assert.deepEqual(await guestTree(vm), expectedGuest, 'guest /mnt equals the converged VFS')

    // 3. single-writer models
    const filesUnder = prefix => new Map(Object.entries(final.entries).filter(([k, e]) => k.startsWith(prefix) && e.kind === 'file').map(([k, e]) => [k, e.text]))
    assert.deepEqual(filesUnder('/guest/'), guestModel, "guest's own files")
    for (const p of remotes) {
      const actual = filesUnder(`/peers/${p.name}/`)
      for (const path of new Set([...actual.keys(), ...remoteModels[p.name].keys()])) {
        if (!uncertain.has(path)) assert.equal(actual.get(path), remoteModels[p.name].get(path), `${path} (writer ${p.name})`)
      }
    }
    const sharedTexts = [...filesUnder('/shared/').values()]
    const seenBy = new Set(shared.map(s => s.saw).filter(Boolean))
    for (const s of shared) if (s.certain) assert.ok(sharedTexts.includes(s.token) || seenBy.has(s.token), `contested write ${s.token} lost`)

    // 5. a live fork sees the same /mnt
    fork = (await vm.fork({ id: `vm-chaos-${seed}-fork`, branchId: `chaos-${seed}` })).machine
    assert.deepEqual(await guestTree(fork), expectedGuest, 'forked machine /mnt')

    return { seed, arch: ARCH, steps: STEPS, healRounds: rounds, files: Object.keys(expectedGuest).length, ...counts, net: net.stats }
  } catch (err) {
    err.message += `\n  trace (last 20): ${trace.slice(-20).join(' | ')}`
    throw err
  } finally {
    await fork?.close().catch(() => {})
    await vm.close().catch(() => {})
    for (const p of peers) await p.close()
  }
}

for (const seed of SEEDS) {
  test(`${ARCH} Linux guest on the VFS CRDT under chaos: guest + 2 remote writers converge, guest sees the converged tree, rewinds keep the log (seed ${seed})`, { skip: !HAS[ARCH] && `no ${ARCH} Linux artifacts`, timeout: 30 * 60_000 }, async () => {
    const trap = trapStrayRejections()
    try {
      const summary = await runVmChaos(seed)
      console.log(`# vm-chaos ${JSON.stringify(summary)}`)
    } finally {
      trap.dispose()
    }
    assert.deepEqual(trap.stray.map(e => String(e?.stack ?? e)), [], 'unhandled non-chaos rejections')
  })
}
