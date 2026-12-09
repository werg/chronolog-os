//! Linux in the canonical WASM (the browser's engine) across stateless paged steps:
//! - a boot sliced into many `stepRiscvMachine` calls, each resuming from the last `ramRoot` +
//!   device snapshot, is cycle-identical to one uninterrupted step (stores through the TLB fast
//!   path used to zero-fill non-resident pages instead of demand-loading them);
//! - RAM nodes the CAS no longer holds in memory are faulted in and the step restarts, with the
//!   previous step's reads (`pageReads` -> `warmPages`) preloaded so restarts stay rare;
//! - `detached` steps (no host bridge) answer 9P themselves, so full Alpine boots to a shell.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { defaultBootargs, encodeBootBundle, loadCanonicalRiscvWasm, stepRiscvMachine } from '../packages/riscv-core/ts/index.mjs'

const L = resolve(import.meta.dirname, '../artifacts/linux')
const file = f => new Uint8Array(readFileSync(resolve(L, f)))
const has = (...fs) => fs.every(f => existsSync(resolve(L, f)))
const dec = new TextDecoder()

/** Boot `initrd` in `slice`-cycle steps until `ready` has appeared and the guest idles (WFI). */
async function bootSliced({ initrd, ramSize, slice, ready, cas, wasm, maxSteps = 200 }) {
  let req = {
    profile: 'rv64gc-lp64d', bootBundle: true, detached: true, ramSize, maxCycles: slice,
    program: encodeBootBundle({ fwJump: file('fw_jump.bin'), kernelImage: file('Image'), initrd: file(initrd), bootargs: defaultBootargs() }),
  }
  let ramRoot = null
  let warmPages = null
  let uart = ''
  for (let steps = 1; steps <= maxSteps; steps++) {
    const r = await stepRiscvMachine(req, { wasm, cas, ramRoot, warmPages, maxFuel: 1e13, maxMemoryBytes: 1024 * 1024 * 1024 })
    warmPages = r.pageReads
    ramRoot = r.ramRoot
    uart += dec.decode(r.uartOut)
    assert.doesNotMatch(uart, /Kernel panic/, uart.slice(-2000))
    if (ready.test(uart) && r.stop.kind === 'wfi') return { r, ramRoot, uart, steps }
    req = { profile: 'rv64gc-lp64d', detached: true, ramSize, maxCycles: slice, snapshot: r.snapshot }
  }
  assert.fail(`no ${ready} after ${maxSteps} steps:\n${uart.slice(-2000)}`)
}

// A read cache smaller than the image makes steps fault pages in (demand-load and restart). Each
// fault replays the step from its start, so callers should size the cache to the working image:
// `faultingCas` exercises the fault path on the small BusyBox boot, `roomyCas` keeps Alpine fast.
const faultingCas = () => new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 16 << 20 })
const roomyCas = () => new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 1 << 30, maxCacheEntries: 1 << 16 })

test('WASM paged resume: a sliced BusyBox boot is cycle-identical to an uninterrupted one', { skip: !has('fw_jump.bin', 'Image', 'initramfs.cpio.gz') }, async () => {
  const wasm = loadCanonicalRiscvWasm()
  const ready = /CHRONOLOG_LINUX_READY/
  const whole = await bootSliced({ initrd: 'initramfs.cpio.gz', ramSize: 64 << 20, slice: 2_000_000_000, ready, cas: faultingCas(), wasm })
  const sliced = await bootSliced({ initrd: 'initramfs.cpio.gz', ramSize: 64 << 20, slice: 10_000_000, ready, cas: faultingCas(), wasm })
  assert.equal(whole.steps, 1)
  assert.ok(sliced.steps > 5, `sliced boot took ${sliced.steps} steps`)
  assert.equal(sliced.r.mcycle, whole.r.mcycle)
  assert.equal(sliced.uart, whole.uart)
})

test('WASM detached: full Alpine boots to a shell and runs commands across paged steps', { skip: !has('fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio') }, async () => {
  const wasm = loadCanonicalRiscvWasm()
  const cas = roomyCas()
  const ramSize = 256 << 20
  const boot = await bootSliced({ initrd: 'alpine-riscv64-initramfs.cpio', ramSize, slice: 50_000_000, ready: /CHRONOLOG_ALPINE_READY/, cas, wasm })
  let req = { profile: 'rv64gc-lp64d', detached: true, ramSize, maxCycles: 5_000_000, snapshot: boot.r.snapshot, uartInput: new TextEncoder().encode('echo "answer=$((6*7)) $(uname -m)"\n') }
  let ramRoot = boot.ramRoot
  let warmPages = boot.r.pageReads
  let out = ''
  for (let i = 0; i < 100 && !/answer=42 riscv64/.test(out); i++) {
    const r = await stepRiscvMachine(req, { wasm, cas, ramRoot, warmPages, maxFuel: 1e13, maxMemoryBytes: 1024 * 1024 * 1024 })
    ramRoot = r.ramRoot
    warmPages = r.pageReads
    out += dec.decode(r.uartOut)
    req = { profile: 'rv64gc-lp64d', detached: true, ramSize, maxCycles: 5_000_000, snapshot: r.snapshot,
      advanceMtime: r.stop.kind === 'wfi' && r.stop.wakeAtMtime ? r.stop.wakeAtMtime : 0n }
  }
  assert.match(out, /answer=42 riscv64/)
})
