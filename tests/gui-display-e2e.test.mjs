//! Guest display: Linux's virtio-gpu DRM driver + fbdev emulation draw into the VirtIO-GPU scanout,
//! an unprivileged guest user paints `/dev/fb0`, and the host reads the pixels back (`readScreen`,
//! `screenshotPng`); host input (`sendInput`, `typeText`, `click`) arrives on the guest's uinput
//! keyboard (event0) and absolute pointer (event1).

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))

// Fill the screen dark blue, then a red square at (40..120, 30..110), through the stride the driver reports.
const PAINT = `
import mmap, os
w, h = map(int, open('/sys/class/graphics/fb0/virtual_size').read().split(','))
bpp = int(open('/sys/class/graphics/fb0/bits_per_pixel').read())
stride = int(open('/sys/class/graphics/fb0/stride').read())
assert bpp == 32, bpp
fd = os.open('/dev/fb0', os.O_RDWR)
fb = mmap.mmap(fd, stride * h)
blue, red = bytes([0x60, 0x20, 0x10, 0]), bytes([0, 0, 0xff, 0])   # XRGB8888 in memory: B G R X
for y in range(h):
    fb[y * stride:y * stride + w * 4] = blue * w
for y in range(30, 110):
    fb[y * stride + 40 * 4:y * stride + 120 * 4] = red * 80
fb.flush()
print(w, h, stride)
`

// Record key and absolute-pointer events from both uinput devices until 12 have arrived.
const READ_INPUT = [
  'import os, select, struct',
  'fds = [os.open(p, os.O_RDONLY) for p in ("/dev/input/event0", "/dev/input/event1")]',
  'print("READY", flush=True)',
  'n = 0',
  'while n < 12:',
  '    for fd in select.select(fds, [], [], 10)[0]:',
  '        _, _, t, c, v = struct.unpack("llHHi", os.read(fd, 24))',
  '        if t in (1, 3):',
  '            print("key" if t == 1 else "abs", c, v, flush=True); n += 1',
  'print("DONE", flush=True)',
].join('\n')

test('GUI display + input: a guest user paints /dev/fb0, the host reads the scanout and types/clicks into evdev', { skip: !HAS_ALPINE }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'gui-display-e2e', app })
  try {
    await vm.start()
    const devs = await vm.exec({ cmd: 'ls -l /dev/fb0 /dev/dri/card0; cat /sys/class/graphics/fb0/name' })
    assert.equal(devs.exitCode, 0, `no display devices (kernel built without virtio-gpu DRM?): ${devs.stderr}`)
    assert.match(devs.stdout, /virtio_gpudrmfb|virtio_gpu/)

    const paint = await vm.exec({ argv: ['python3', '-c', PAINT], user: 'painter' })
    assert.equal(paint.exitCode, 0, paint.stderr)
    const [w, h] = paint.stdout.trim().split(' ').map(Number)

    // fbdev emulation flushes damage from a deferred-I/O worker: give the guest a moment.
    let screen = null
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      screen = await vm.readScreen()
      const i = (60 * screen.width + 80) * 4
      if (screen.frameSeq > 0n && screen.rgba[i] === 0xff && screen.rgba[i + 1] === 0 && screen.rgba[i + 2] === 0) break
      await vm.exec({ cmd: 'sleep 0.2' })
    }
    assert.equal(screen.width, w)
    assert.equal(screen.height, h)
    assert.ok(screen.frameSeq > 0n, 'the guest flushed at least one frame')
    const px = (x, y) => [...screen.rgba.subarray((y * screen.width + x) * 4, (y * screen.width + x) * 4 + 3)]
    assert.deepEqual(px(80, 60), [0xff, 0, 0], 'red square')
    assert.deepEqual(px(300, 300), [0x10, 0x20, 0x60], 'blue background')

    // Input: a guest reader records evdev events while the host types and clicks.
    await vm.exec({ cmd: `nohup python3 -c '${READ_INPUT}' > /tmp/input.log 2>&1 &` })
    const waitLog = async mark => {
      let log = ''
      for (let i = 0; i < 100 && !log.includes(mark); i++) log = (await vm.exec({ cmd: 'sleep 0.2; cat /tmp/input.log' })).stdout
      return log
    }
    assert.match(await waitLog('READY'), /READY/, 'input reader started')
    await vm.typeText('Hi\n')
    await vm.click(123, 45)
    const log = await waitLog('DONE')
    // Each device keeps its own order; the reader may interleave the two devices either way.
    const lines = log.split('\n')
    const keyboard = lines.filter(l => /^key (\d+)/.test(l) && Number(l.split(' ')[1]) < 0x100).join('\n')
    const pointer = lines.filter(l => l.startsWith('abs') || (/^key (\d+)/.test(l) && Number(l.split(' ')[1]) >= 0x100)).join('\n')
    assert.equal(keyboard, 'key 42 1\nkey 35 1\nkey 35 0\nkey 42 0\nkey 23 1\nkey 23 0\nkey 28 1\nkey 28 0', log)
    assert.equal(pointer, 'abs 0 123\nabs 1 45\nkey 272 1\nkey 272 0', log)

    const png = await vm.screenshotPng()
    assert.deepEqual([...png.subarray(1, 4)], [...Buffer.from('PNG')])
    if (process.env.CHRONOLOG_SCREENSHOT) writeFileSync(process.env.CHRONOLOG_SCREENSHOT, png)
  } finally {
    await vm.close()
    await app.close()
  }
})
