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

test('Shared desktop: two users\' X clients on one screen, host clicks and types into alice\'s xterm', { skip: !HAS_DESKTOP }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'desktop-e2e', app, initrdFile: DESKTOP_INITRD, ramSize: 512 * 1024 * 1024 })
  try {
    await vm.start()
    let log = ''
    for (let i = 0; i < 120 && !log.includes('CHRONOLOG_DESKTOP_READY'); i++) {
      log = (await vm.exec({ cmd: 'sleep 0.5; cat /tmp/desktop.log' })).stdout
    }
    assert.match(log, /CHRONOLOG_DESKTOP_READY/, log)

    await vm.exec({ user: 'alice', cmd: 'nohup xterm -geometry 70x16+30+40 -T alice >/tmp/xterm-alice.log 2>&1 &' })
    await vm.exec({ user: 'bob', cmd: 'nohup xeyes -geometry 200x140+780+40 >/tmp/xeyes-bob.log 2>&1 &' })

    const pixel = (screen, x, y) => [...screen.rgba.subarray((y * screen.width + x) * 4, (y * screen.width + x) * 4 + 3)].join(',')
    let screen = null
    for (let i = 0; i < 120; i++) {
      screen = await vm.readScreen()
      // xterm's white text area and the white of xeyes' left eye.
      if (pixel(screen, 60, 200) === '255,255,255' && pixel(screen, 830, 170) === '255,255,255') break
      await vm.exec({ cmd: 'sleep 0.5' })
    }
    assert.equal(screen.width, 1024)
    assert.equal(screen.height, 768)
    assert.equal(pixel(screen, 500, 500), BACKGROUND, 'twm root background')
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
    await vm.exec({ cmd: 'sleep 1' })
    assert.notEqual(eyes(await vm.readScreen()), lookingLeft, 'xeyes tracked the host pointer')

    // Focus alice's xterm with a click and type a command into her shell.
    await vm.click(200, 150)
    await vm.typeText('echo hello from $USER > note\n')
    let note = ''
    for (let i = 0; i < 60 && !note.includes('hello'); i++) {
      note = (await vm.exec({ cmd: 'sleep 0.5; cat /home/alice/note 2>/dev/null' })).stdout
    }
    assert.equal(note, 'hello from alice\n')

    if (process.env.CHRONOLOG_SCREENSHOT) writeFileSync(process.env.CHRONOLOG_SCREENSHOT, await vm.screenshotPng())
  } finally {
    await vm.close()
    await app.close()
  }
})
