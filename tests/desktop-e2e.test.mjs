//! Shared X11 desktop (`VARIANT=desktop` initramfs): Xorg on the VirtIO-GPU framebuffer with
//! execd's uinput keyboard and pointer, twm, and windows from several guest users on one display.
//! The host sees the screen (`readScreen`) and drives it (`click`, `typeText`, `sendInput`).

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { createOsTestSession } from './helpers.mjs'

const DESKTOP_INITRD = 'alpine-riscv64-desktop-initramfs.cpio'
const HAS_DESKTOP = existsSync(resolve(import.meta.dirname, '../artifacts/linux', DESKTOP_INITRD))
const BACKGROUND = '32,48,96' // twm root, `xsetroot -solid "#203060"`

/**
 * Poll `check` until it returns a truthy value or `ms` of host time pass. Deadlines are host time:
 * the guest clock skips idle time, so guest seconds are no measure of how long X clients take.
 */
async function waitFor(vm, check, ms = 180_000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value || Date.now() > deadline) return value
    await vm.exec({ cmd: 'sleep 0.5' })
  }
}

test('Shared desktop: two users\' X clients on one screen, host clicks and types into alice\'s xterm', { skip: !HAS_DESKTOP }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'desktop-e2e', app, initrdFile: DESKTOP_INITRD, ramSize: 512 * 1024 * 1024 })
  try {
    await vm.start()
    const desktopLog = async () => (await vm.exec({ cmd: 'cat /tmp/desktop.log' })).stdout
    await waitFor(vm, async () => (await desktopLog()).includes('CHRONOLOG_DESKTOP_READY'))
    assert.match(await desktopLog(), /CHRONOLOG_DESKTOP_READY/)

    await vm.exec({ user: 'alice', cmd: 'nohup xterm -geometry 70x16+30+40 -T alice >/tmp/xterm-alice.log 2>&1 &' })
    await vm.exec({ user: 'bob', cmd: 'nohup xeyes -geometry 200x140+780+40 >/tmp/xeyes-bob.log 2>&1 &' })

    const pixel = (screen, x, y) => [...screen.rgba.subarray((y * screen.width + x) * 4, (y * screen.width + x) * 4 + 3)].join(',')
    let screen = null
    await waitFor(vm, async () => {
      screen = await vm.readScreen()
      // xterm's white text area and the white of xeyes' left eye.
      return pixel(screen, 60, 200) === '255,255,255' && pixel(screen, 830, 170) === '255,255,255'
    })
    assert.equal(screen.width, 1024)
    assert.equal(screen.height, 768)
    assert.equal(pixel(screen, 500, 500), BACKGROUND, 'twm root background')
    if (pixel(screen, 60, 200) !== '255,255,255') {
      const dump = await vm.exec({ cmd: 'ps -o pid,user,stat,time,args | grep -v "\\["; cat /tmp/xterm-alice.log; for p in $(ps -o pid,args | awk "/[x]term -geom/{print \\$1}"); do cat /proc/$p/wchan; echo; ls -l /proc/$p/fd; done; tail -5 /tmp/Xorg.0.log; date' })
      console.log(dump.stdout, dump.stderr)
    }
    assert.equal(pixel(screen, 60, 200), '255,255,255', 'alice\'s xterm is mapped')
    assert.equal(pixel(screen, 830, 170), '255,255,255', 'bob\'s xeyes is mapped')

    const ps = (await vm.exec({ cmd: 'ps -o user,args' })).stdout
    assert.match(ps, /alice +xterm/)
    assert.match(ps, /bob +xeyes/)

    // xeyes follows the pointer: the eyes look different with the pointer far left vs far right.
    const eyes = s => Buffer.from(s.rgba.subarray(60 * s.width * 4, 200 * s.width * 4)).toString('base64')
    await vm.sendInput([{ kind: 'move', x: 5, y: 760 }])
    await vm.exec({ cmd: 'sleep 1' })
    const lookingLeft = eyes(await vm.readScreen())
    await vm.sendInput([{ kind: 'move', x: 1015, y: 5 }])
    assert.ok(await waitFor(vm, async () => eyes(await vm.readScreen()) !== lookingLeft, 30_000), 'xeyes tracked the host pointer')

    // Focus alice's xterm with a click and type a command into her shell.
    await vm.click(200, 150)
    await vm.typeText('echo hello from $USER > note\n')
    const note = async () => (await vm.exec({ cmd: 'cat /home/alice/note 2>/dev/null' })).stdout
    await waitFor(vm, async () => (await note()).includes('hello'), 60_000)
    assert.equal(await note(), 'hello from alice\n')

    // The pointer has wheels, so evdev takes it for an absolute mouse rather than a touchscreen.
    const xlog = (await vm.exec({ cmd: 'cat /tmp/Xorg.0.log' })).stdout
    assert.match(xlog, /evdev: pointer: Configuring as mouse/, xlog)
    assert.doesNotMatch(xlog, /Configuring as touchscreen/)
    assert.match(xlog, /evdev: pointer: initialized for absolute axes/)

    // The wheel scrolls alice's xterm back through its history.
    await vm.typeText('clear; seq 1 120\n')
    const term = s => Buffer.from(s.rgba.subarray(60 * s.width * 4, 260 * s.width * 4)).toString('base64')
    let before = null
    await waitFor(vm, async () => (await vm.exec({ cmd: 'sleep 2' }), true) && before === (before = term(await vm.readScreen())), 60_000)
    await vm.sendInput([{ kind: 'move', x: 200, y: 150 }, { kind: 'wheel', dy: 5 }])
    assert.ok(await waitFor(vm, async () => term(await vm.readScreen()) !== before, 30_000), 'wheel scrolled the xterm')

    // Xft clients start promptly: fonts are indexed and the fontconfig cache is built into the image.
    const clockStart = Date.now()
    await vm.exec({ user: 'bob', cmd: 'nohup xclock -geometry 160x160+780+400 >/tmp/xclock-bob.log 2>&1 &' })
    const clockFace = s => {
      let marks = 0
      for (let y = 410; y < 550; y += 2) for (let x = 790; x < 930; x += 2) if (pixel(s, x, y) !== BACKGROUND && pixel(s, x, y) !== '255,255,255') marks++
      return marks
    }
    const drawn = await waitFor(vm, async () => {
      const s = await vm.readScreen()
      return pixel(s, 785, 405) !== BACKGROUND && clockFace(s) > 20
    }, 90_000)
    assert.ok(drawn, `xclock drew its face (${(await vm.exec({ cmd: 'cat /tmp/xclock-bob.log' })).stdout})`)
    console.log(`# xclock drawn after ${Date.now() - clockStart} ms`)

    // One clipboard for everyone on the desktop: the host puts text there, bob reads it, and back.
    await vm.setClipboard('shared clipboard ✓')
    assert.equal((await vm.exec({ user: 'bob', cmd: 'xsel --clipboard --output' })).stdout, 'shared clipboard ✓')
    await vm.exec({ user: 'bob', cmd: 'printf "from bob" | xsel --clipboard --input' })
    assert.equal(await vm.getClipboard(), 'from bob')

  } finally {
    if (process.env.CHRONOLOG_SCREENSHOT) writeFileSync(process.env.CHRONOLOG_SCREENSHOT, await vm.screenshotPng().catch(() => Buffer.alloc(0)))
    await vm.close()
    await app.close()
  }
})
