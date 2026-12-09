import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { QuickJsSandbox, STANDARD_MODULE_SOURCES } from '@chronolog/materializer'
import {
  checkoutGitTreeToVfs,
  createLog,
  createLogIdentity,
  exportVfsToGitTree,
  LogApplicationSession,
  LogService,
  LogSession,
} from '@chronolog/peer-session'
import { ContentAddressedStore, gitTreeHashFromFiles, MemoryBytesStore } from '@chronolog/records'
import { ChronologOsRuntime } from '../packages/os-runtime/src/index.mjs'
import { PersistentNativeRiscvJet, putCasBlob } from '../packages/riscv-core/ts/index.mjs'
import { mountChronologDesktop } from '../packages/web-desktop/src/desktop.mjs'

const enc = new TextEncoder()
const dec = new TextDecoder()

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_LINUX_ARTIFACTS =
  existsSync(resolve(LINUX_DIR, 'fw_jump.bin')) &&
  existsSync(resolve(LINUX_DIR, 'Image')) &&
  existsSync(resolve(LINUX_DIR, 'initramfs.cpio.gz'))

async function pumpUntil(jet, vfs9p, predicate, { uartInput = null, maxSteps = 200 } = {}) {
  let out = ''
  let pendingInput = uartInput ? enc.encode(uartInput) : new Uint8Array(0)
  let lastRes = null
  for (let i = 0; i < maxSteps; i++) {
    let advanceMtime = 0n
    if (lastRes && lastRes.stop.kind === 'wfi') {
      advanceMtime = lastRes.stop.wakeAtMtime && lastRes.stop.wakeAtMtime > lastRes.mtime
        ? lastRes.stop.wakeAtMtime
        : lastRes.mtime + 50_000n
    }
    const res = await jet.step({
      maxCycles: 2_000_000,
      advanceMtime,
      uartInput: pendingInput,
    })
    pendingInput = new Uint8Array(0)
    lastRes = res
    if (res.uartOut.byteLength > 0) {
      out += dec.decode(res.uartOut)
    }
    if (res.stop.kind === 'virtioMmio9p') {
      const reqBytes = await jet.readMmio9pRequest()
      const respBytes = await vfs9p.handleFrame(reqBytes)
      await jet.complete9p(respBytes)
      lastRes = null // immediately resume after completing 9P
      continue
    }
    if (res.stop.kind === 'wfi' && vfs9p && vfs9p.dirtyCount > 0) {
      await vfs9p.flush()
    }
    if (predicate(out, res)) {
      if (vfs9p && vfs9p.dirtyCount > 0) await vfs9p.flush()
      return { out, res }
    }
    if (res.stop.kind === 'halted' || res.stop.kind === 'fatal') {
      return { out, res }
    }
  }
  return { out, res: lastRes }
}

test('Real RV64GC Linux 6.6.75 + OpenSBI + BusyBox boots, mounts live Prolly chronolog/vfs over VirtIO-MMIO 9P2000.L, round-trips Git SHA-1, captures golden WFI snapshot, and drives WebGPU/ANSI workstation', { skip: !HAS_LINUX_ARTIFACTS }, async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const owner = createLogIdentity({ accountId: 'root' })
  const genesis = await createLog(host, {
    creator: owner,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'proc/linux'], order: 'arrival' }],
  })

  const setupCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const sandbox = new QuickJsSandbox()
  const schemaRef = `cas:sha256-${await setupCas.put(enc.encode(STANDARD_MODULE_SOURCES['chronolog/schema']), [], 'public')}`
  const reducerRef = `cas:sha256-${await setupCas.put(enc.encode(STANDARD_MODULE_SOURCES['chronolog/reducer']), [], 'public')}`
  const vfsRef = `cas:sha256-${await setupCas.put(enc.encode(STANDARD_MODULE_SOURCES['chronolog/vfs']), [], 'public')}`
  const procRef = `cas:sha256-${await setupCas.put(enc.encode(STANDARD_MODULE_SOURCES['chronolog/proc']), [], 'public')}`
  const sharedImports = {
    'chronolog/schema': schemaRef,
    'chronolog/reducer': reducerRef,
    'chronolog/vfs': vfsRef,
    'chronolog/proc': procRef,
  }

  const setup = new LogSession({
    logId: genesis.logId,
    identity: owner,
    host,
    domains: genesis.domains,
    modules: { cas: setupCas, sandbox },
  })
  await setup.bootFromHost()
  assert.equal((await setup.bindTopic({ domain: 'os', topic: 'vfs', module: vfsRef, imports: sharedImports })).ok, true)
  assert.equal((await setup.bindTopic({ domain: 'os', topic: 'proc/linux', module: procRef, imports: sharedImports })).ok, true)

  const app = await LogApplicationSession.open({
    genesis,
    identity: owner,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
  })
  await app.sync()

  // 1. Seed unified Prolly-backed `chronolog/vfs` in pure JS (zero Linux needed!)
  await checkoutGitTreeToVfs(app, {
    vfsTopic: 'vfs',
    files: {
      'README.md': '# Unified Chronolog VFS\n',
      'hello.txt': 'HELLO_FROM_PURE_JS_CHRONOLOG\n',
    },
  })

  const runtime = new ChronologOsRuntime({ app })
  const desktop = await mountChronologDesktop({ runtime, documentObj: null, navigatorObj: null })

  const fwJump = new Uint8Array(readFileSync(resolve(LINUX_DIR, 'fw_jump.bin')))
  const kernelImage = new Uint8Array(readFileSync(resolve(LINUX_DIR, 'Image')))
  const initrd = new Uint8Array(readFileSync(resolve(LINUX_DIR, 'initramfs.cpio.gz')))

  const jet = new PersistentNativeRiscvJet()
  try {
    await jet.init({ profile: 'rv64gc-lp64d', ramSize: 64 * 1024 * 1024 })
    await jet.bootLinux({
      fwJump,
      kernelImage,
      initrd,
      bootargs: 'console=ttyS0 earlycon=sbi rdinit=/init',
    })

    // 2. Boot real Linux 6.6.75 all the way to BusyBox `/bin/sh` (`CHRONOLOG_LINUX_READY`)
    const booted = await pumpUntil(jet, runtime.vfs9p, out => out.includes('CHRONOLOG_LINUX_READY'), { maxSteps: 120 })
    assert.ok(booted.out.includes('Linux version 6.6.75'), 'Expected real Linux 6.6.75 kernel banner')
    assert.ok(booted.out.includes('CHRONOLOG_LINUX_READY'), 'Expected BusyBox /init ready marker')

    // Stream boot log into anchored ephemeral-shared PTY channel & ANSI terminal
    await desktop.ptyChannel.send(booted.out)
    assert.ok(desktop.terminal.renderText().includes('CHRONOLOG_LINUX_READY'))

    // 3. Capture secret-free Golden Pre-Booted WFI Snapshot into Chronolog CAS (`ramRoot` + `deviceSnapRoot`)
    const snapStep = await jet.step({ maxCycles: 200_000, cas: app.cas, ramRoot: null })
    const deviceSnapRoot = await putCasBlob(app.cas, snapStep.snapshot, { children: snapStep.ramRoot ? [snapStep.ramRoot] : [] })
    assert.match(deviceSnapRoot, /^[0-9a-f]{64}$/u)
    assert.match(snapStep.ramRoot, /^[0-9a-f]{64}$/u)

    // 4. Execute real interactive Linux commands mounting live Chronolog Prolly VFS over VirtIO-MMIO 9P2000.L!
    const script = [
      'uname -a',
      'mount -t 9p -o trans=virtio,version=9p2000.L,cache=none chronolog /mnt',
      'ls /mnt',
      'cat /mnt/hello.txt',
      'echo "HELLO_FROM_REAL_LINUX_6_6" > /mnt/from-linux.txt',
      'cat /mnt/from-linux.txt',
      'echo "__CHRONOLOG_E2E_DONE__"',
    ].join('\n') + '\n'

    const shellRes = await pumpUntil(
      jet,
      runtime.vfs9p,
      // The tty echoes the typed script, so match the marker only as its own output line.
      out => /(?:^|[\r\n])__CHRONOLOG_E2E_DONE__[\r\n]/.test(out),
      { uartInput: script, maxSteps: 180 },
    )

    assert.ok(shellRes.out.includes('Linux chronolog-os 6.6.75'), `Expected uname output, got:\n${shellRes.out}`)
    assert.ok(shellRes.out.includes('HELLO_FROM_PURE_JS_CHRONOLOG'), `Expected 9P read of JS file, got:\n${shellRes.out}`)
    assert.ok(shellRes.out.includes('HELLO_FROM_REAL_LINUX_6_6'), `Expected 9P readback of Linux write, got:\n${shellRes.out}`)

    // 5. Verify pure-JS Chronolog & Git bridge observe Linux's write bit-exact WITHOUT Linux!
    const treeRoot = await app.query('vfs', { query: 'treeRoot', arguments: {} })
    const exported = await exportVfsToGitTree(app.cas, treeRoot)
    const expectedTreeSha = gitTreeHashFromFiles({
      'README.md': '# Unified Chronolog VFS\n',
      'hello.txt': 'HELLO_FROM_PURE_JS_CHRONOLOG\n',
      'from-linux.txt': 'HELLO_FROM_REAL_LINUX_6_6\n',
    })
    assert.equal(exported.treeSha, expectedTreeSha, 'Pure-JS Git Tree SHA-1 must match files written inside real Linux 6.6 over 9P2000.L!')

    // 6. Verify ephemeral WebGPU / framebuffer surface channel (self-sovereign EphemeralTopicEngine)
    const testPixels = new Uint8Array(16 * 16 * 4).fill(0xaa)
    await desktop.fbChannel.send({ width: 16, height: 16, format: 'bgra8', pixels: Array.from(testPixels) })
    assert.equal(desktop.presenter.framesPresented, 1)
    assert.equal(desktop.presenter.lastFrame.width, 16)
    assert.equal(desktop.presenter.lastFrame.height, 16)

    // 7. Verify GPU scanout IPC from `virtio-gpu` 2D device
    const scanout = await jet.readGpuScanout()
    assert.equal(scanout.width, 1024)
    assert.equal(scanout.height, 768)

    // 8. Instant Golden Pre-Booted WFI Snapshot Restore into a brand-new VM (ZERO OpenSBI/Linux reboot!)
    const restoredJet = new PersistentNativeRiscvJet()
    try {
      const tRestore = Date.now()
      await restoredJet.restoreFromCasSnapshot({
        cas: app.cas,
        deviceSnapRoot,
        ramRoot: snapStep.ramRoot,
        ramSize: 64 * 1024 * 1024,
      })
      const restoredOut = await pumpUntil(
        restoredJet,
        runtime.vfs9p,
        out => out.includes('__GOLDEN_RESTORE_OK__'),
        { uartInput: 'echo "__GOLDEN_RESTORE_OK__"\n', maxSteps: 40 },
      )
      const restoreMs = Date.now() - tRestore
      assert.ok(restoredOut.out.includes('__GOLDEN_RESTORE_OK__'), `Expected instant restore echo, got:\n${restoredOut.out}`)
      assert.ok(restoreMs < 5000, `Golden snapshot restore should be near-instant, took ${restoreMs}ms`)
    } finally {
      restoredJet.close()
    }
  } finally {
    jet.close()
    desktop.unmount()
    await app.close()
  }
})
