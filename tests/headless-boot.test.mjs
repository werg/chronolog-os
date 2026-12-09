import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))

/** Boot (or load its golden), check the console, and measure the device state a checkpoint keeps. */
async function bootAndMeasure(display) {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: `headless-${display}`, app, display })
  try {
    await vm.start()
    const r = await vm.exec({ cmd: 'cat /proc/cmdline; ls /sys/class/graphics 2>/dev/null | tr "\\n" " "; echo; echo ok' })
    assert.equal(r.exitCode, 0, r.stderr)
    const step = vm.jet.step.bind(vm.jet)
    let deviceBytes = null
    vm.jet.step = async options => {
      const out = await step(options)
      if (options?.maxCycles === 0 && out.snapshot) deviceBytes = out.snapshot.length
      return out
    }
    await vm.checkpoint({ label: 'measure' })
    const [cmdline, graphics] = r.stdout.split('\n')
    return { cmdline, graphics: graphics.trim(), deviceBytes }
  } finally {
    await vm.close().catch(() => {})
  }
}

test('a headless machine boots without a scanout, and its checkpoints carry no framebuffer', { skip: !HAS_ALPINE, timeout: 600_000 }, async () => {
  const headless = await bootAndMeasure(false)
  assert.match(headless.cmdline, /virtio_gpu\.modeset=0/)
  assert.equal(headless.graphics, '', 'no framebuffer device')
  const shown = await bootAndMeasure(true)
  assert.doesNotMatch(shown.cmdline, /modeset=0/)
  assert.match(shown.graphics, /fb0/)
  console.log(`device state: headless ${headless.deviceBytes} B, display ${shown.deviceBytes} B`)
  assert.ok(headless.deviceBytes < shown.deviceBytes / 4, `headless ${headless.deviceBytes} B vs display ${shown.deviceBytes} B`)
})
