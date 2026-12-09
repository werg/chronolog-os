//! Per-user desktops: each page participant gets their own X display (Xvnc, as their guest account)
//! and drives it over RFB through an ephemeral channel. Nobody else can see or feed their session,
//! and their programs land on their own display.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { participantGuestUser } from '../packages/sandbox/src/ssh-server.mjs'
import { attachDesktopsToChannel, openDesktopOverChannel, RfbClient } from '../packages/sandbox/src/rfb.mjs'
import { createOsTestSession } from './helpers.mjs'

const DESKTOP_INITRD = 'alpine-riscv64-desktop-initramfs.cpio'
const HAS_DESKTOP = existsSync(resolve(import.meta.dirname, '../artifacts/linux', DESKTOP_INITRD))
const BACKGROUND = [32, 48, 96] // the session's root window, `xsetroot -solid "#203060"`

/** An in-memory signal topic: every endpoint sees every frame, stamped with its sender's author id. */
function signalHub() {
  const listeners = new Set()
  return {
    endpoint(authorId) {
      return {
        async send(data) {
          for (const fn of [...listeners]) queueMicrotask(() => fn({ data, authorId }))
        },
        onFrame(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      }
    },
  }
}

/** Poll `check` until truthy or `ms` of host time pass (the guest clock skips idle time). */
async function waitFor(vm, check, ms = 180_000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value || Date.now() > deadline) return value
    await vm.exec({ cmd: 'sleep 0.5' })
  }
}

const key = c => c.repeat(64)
const HOST = key('f')
const ALICE = key('a')
const BOB = key('b')
const STRANGER = key('e')
const MEMBERS = new Map([
  [ALICE, { accountId: 'acct-alice', displayName: 'Alice' }],
  [BOB, { accountId: 'acct-bob', displayName: 'Bob' }],
])

test('User desktops: each participant drives their own display over RFB; others cannot see or reach it', { skip: !HAS_DESKTOP }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'user-desktops-e2e', app, initrdFile: DESKTOP_INITRD, ramSize: 512 * 1024 * 1024 })
  const hub = signalHub()
  const bridge = attachDesktopsToChannel({
    machine: vm,
    channel: hub.endpoint(HOST),
    authorizeAuthor: async actor => MEMBERS.has(actor),
    guestUser: participantGuestUser({ machine: vm, describe: async actor => MEMBERS.get(actor) ?? null }),
  })
  const viewers = []
  const desktopFor = async authorId => {
    const client = new RfbClient(openDesktopOverChannel({ channel: hub.endpoint(authorId), to: HOST }))
    viewers.push(client)
    return { client, info: await client.connect() }
  }

  try {
    await vm.start()
    // The image also brings up the shared display :0 at boot; let it finish starting first.
    await waitFor(vm, async () => (await vm.exec({ cmd: 'cat /tmp/desktop.log' })).stdout.includes('CHRONOLOG_DESKTOP_READY'))
    // A session's X server, twm and xterm take tens of seconds to start on the emulated CPU, so
    // the two users log in one after the other.
    const alice = await desktopFor(ALICE)
    assert.deepEqual(alice.info, { width: 1024, height: 768, name: 'alice' })

    // Each session comes up on its own display: background, then an xterm at +40+40.
    const xtermUp = c => {
      const [r, g, b] = c.pixel(100, 200)
      return r === 255 && g === 255 && b === 255 && c.pixel(900, 700).join() === BACKGROUND.join()
    }
    const sessionUp = async ({ client }) =>
      assert.ok(await waitFor(vm, async () => (await client.nextUpdate({ timeoutMs: 3000 }).catch(() => {}), xtermUp(client)), 300_000), 'session xterm is drawn')
    await sessionUp(alice)
    const bob = await desktopFor(BOB)
    assert.equal(bob.info.name, 'bob')
    await sessionUp(bob)

    // Alice types into her xterm (twm focuses the window under the pointer).
    alice.client.pointer(300, 200)
    alice.client.typeText('echo typed by $USER on $DISPLAY > rfb-note\n')
    const note = async () => (await vm.exec({ cmd: 'cat /home/alice/rfb-note 2>/dev/null' })).stdout
    await waitFor(vm, async () => (await note()).includes('typed'), 60_000)
    assert.equal(await note(), 'typed by alice on :1\n')
    assert.equal((await vm.exec({ cmd: 'cat /home/bob/rfb-note 2>/dev/null' })).stdout, '', 'bob\'s session got none of it')

    // Programs a user starts land on their own display.
    assert.equal((await vm.exec({ user: 'alice', cmd: 'echo $DISPLAY' })).stdout.trim(), ':1')
    assert.equal((await vm.exec({ user: 'bob', cmd: 'echo $DISPLAY' })).stdout.trim(), ':2')

    // Isolation inside the guest: bob can neither open alice's RFB socket nor her X display.
    const peek = await vm.exec({
      user: 'bob',
      cmd: 'python3 -c "import socket; socket.socket(socket.AF_UNIX).connect(\'/run/chronolog/desktops/alice/rfb.sock\')" 2>&1; echo "rfb=$?"; xsetroot -display :1 -solid red 2>&1; echo "x=$?"',
    })
    assert.match(peek.stdout, /Permission denied[\s\S]*rfb=1/, peek.stdout)
    assert.match(peek.stdout, /Authorization required[\s\S]*unable to open display ':1'[\s\S]*x=[1-9]/, peek.stdout)

    // Clipboard both ways, per user: the viewer's text reaches alice's X clipboard, and hers comes back.
    alice.client.setClipboard('from alice\'s browser')
    const clip = async user => (await vm.exec({ user, cmd: 'xsel --clipboard --output 2>/dev/null' })).stdout
    await waitFor(vm, async () => (await clip('alice')) === 'from alice\'s browser', 30_000)
    assert.equal(await clip('alice'), 'from alice\'s browser')
    assert.equal(await clip('bob'), '', 'bob\'s clipboard is his own')
    const copied = new Promise(r => alice.client.once('clipboard', r))
    await vm.exec({ user: 'alice', cmd: 'printf "copied in the guest" | xsel --clipboard --input' })
    alice.client.requestUpdate(true)
    assert.equal(await Promise.race([copied, new Promise(r => setTimeout(() => r('timeout'), 60_000))]), 'copied in the guest')

    // A second viewer of alice's (a second device) shares her display rather than starting another.
    const again = await desktopFor(ALICE)
    assert.equal(again.info.name, 'alice')
    await again.client.nextUpdate({ incremental: false })
    assert.ok(xtermUp(again.client))

    // Someone the page has not admitted gets no desktop.
    const stranger = openDesktopOverChannel({ channel: hub.endpoint(STRANGER), to: HOST })
    await new Promise(r => stranger.once('close', r))
    assert.equal(stranger.closeReason, 'ADMISSION_DENIED')
  } finally {
    for (const v of viewers) v.close()
    bridge.close()
    await vm.close()
    await app.close()
  }
})
