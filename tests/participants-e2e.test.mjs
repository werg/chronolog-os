//! Page participants -> guest accounts: SSH arriving over page signals (`attachSshServerToEphemeralChannel`)
//! runs as root only for the machine's owner; every other admitted participant gets their own Linux
//! account, keyed by their Chronolog account id (one account across their devices) and named after
//! the name they chose on the page. Unadmitted authors are refused.

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { participantGuestUser, TendrilSshServer } from '../packages/sandbox/src/ssh-server.mjs'
import { attachSshServerToEphemeralChannel, bridgeStreamToEphemeralChannel } from '../packages/sandbox/src/ssh-proxy.mjs'
import { createOsTestSession } from './helpers.mjs'

const execFileAsync = promisify(execFile)
const HAS_ALPINE = existsSync(resolve(import.meta.dirname, '../artifacts/linux/alpine-riscv64-initramfs.cpio'))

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

const key = c => c.repeat(64)
const OWNER = key('0')
const ADA_LAPTOP = key('a')
const ADA_PHONE = key('b')
const OTHER_ADA = key('c')
const ANONYMOUS = `3f2a${key('d').slice(4)}`
const STRANGER = key('e')
const MEMBERS = new Map([
  [ADA_LAPTOP, { accountId: 'acct-ada', displayName: 'Ada Lovelace' }],
  [ADA_PHONE, { accountId: 'acct-ada', displayName: 'Ada Lovelace' }],
  [OTHER_ADA, { accountId: 'acct-other', displayName: 'Ada Lovelace' }],
])

test('Participants: owner is root, each person gets one named account across devices, strangers are refused', { skip: !HAS_ALPINE }, async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'chronolog-participants-'))
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'participants-e2e', app })
  const ssh = new TendrilSshServer({
    machine: vm,
    app,
    guestUser: participantGuestUser({
      machine: vm,
      isOwner: async actor => actor === OWNER,
      describe: async actor => MEMBERS.get(actor) ?? null,
    }),
  })
  const hub = signalHub()
  const admitted = new Set([OWNER, ADA_LAPTOP, ADA_PHONE, OTHER_ADA, ANONYMOUS])
  const bridge = attachSshServerToEphemeralChannel({
    sshServer: ssh,
    channel: hub.endpoint(key('f')),
    authorizeAuthor: async actor => admitted.has(actor),
  })

  // One local socket per participant; each connection becomes an SSH session over the signal hub.
  const servers = []
  let sessions = 0
  const sockets = new Map()
  const socketFor = authorId => {
    if (sockets.has(authorId)) return sockets.get(authorId)
    const path = join(workDir, `${authorId.slice(0, 6)}.sock`)
    sockets.set(authorId, path)
    const server = net.createServer(conn => {
      bridgeStreamToEphemeralChannel({ channel: hub.endpoint(authorId), sessionId: `s${++sessions}`, stdin: conn, stdout: conn })
    })
    server.listen(path)
    servers.push(server)
    return path
  }
  const proxyScript = join(workDir, 'proxy.mjs')
  writeFileSync(proxyScript, `
import { bridgeStdioToSocket } from ${JSON.stringify(resolve(import.meta.dirname, '../packages/sandbox/src/ssh-proxy.mjs'))};
await bridgeStdioToSocket({ unixSocketPath: process.argv[2] });
`)
  const sshArgs = authorId => [
    '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'BatchMode=yes',
    '-o', 'LogLevel=ERROR', '-o', `ProxyCommand=node ${proxyScript} ${socketFor(authorId)}`,
  ]
  const sshAs = async (authorId, command) => {
    const { stdout } = await execFileAsync('ssh', [...sshArgs(authorId), 'root@box.tendril', command], { timeout: 120_000 })
    return stdout
  }
  // An interactive login shell (a PTY session, which `chronolog who` lists) fed `script`.
  const shellAs = (authorId, script) => new Promise((resolveShell, rejectShell) => {
    const child = spawn('ssh', ['-tt', ...sshArgs(authorId), 'root@box.tendril'], { stdio: ['pipe', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.on('error', rejectShell)
    child.on('close', () => resolveShell(out))
    child.stdin.write(script)
    setTimeout(() => child.kill(), 60_000).unref()
  })

  try {
    await vm.start()
    const whoami = 'echo "$(id -un) $(id -u) $HOME"'
    assert.match(await sshAs(OWNER, whoami), /^root 0 \/root/)
    // Asking for root changes nothing for a participant: the policy picks the account.
    const ada = (await sshAs(ADA_LAPTOP, whoami)).trim()
    assert.match(ada, /^ada-lovelace (\d+) \/home\/ada-lovelace$/)
    assert.equal((await sshAs(ADA_PHONE, whoami)).trim(), ada, 'one account across a person\'s devices')
    assert.match(await sshAs(OTHER_ADA, whoami), /^ada-lovelace2 \d+ \/home\/ada-lovelace2/, 'a second person with the same name')
    assert.match(await sshAs(ANONYMOUS, whoami), /^anon-3f2a \d+ \/home\/anon-3f2a/)
    await assert.rejects(sshAs(STRANGER, whoami), 'an author the page has not admitted gets no session')

    // Separate people cannot write each other's homes.
    await sshAs(ADA_LAPTOP, 'echo mine > ~/note')
    assert.match(await sshAs(OTHER_ADA, '(echo x > /home/ada-lovelace/note) 2>&1; echo "exit=$?"'), /Permission denied[\s\S]*exit=1/)

    // A terminal session is labelled with the participant's chosen name.
    const who = await shellAs(ADA_LAPTOP, 'chronolog who\nexit\n')
    assert.match(who, /ada-lovelace\s+pts\/\d+\s+\d\d:\d\d Ada Lovelace/, who)

    // The principal <-> account mapping lives in the machine.
    const accounts = await vm.listGuestAccounts()
    const by = Object.fromEntries(accounts.map(a => [a.user, a]))
    assert.deepEqual(
      { principal: by['ada-lovelace'].principal, displayName: by['ada-lovelace'].displayName },
      { principal: 'acct-ada', displayName: 'Ada Lovelace' },
    )
    assert.equal(by['ada-lovelace2'].principal, 'acct-other')
    assert.equal(by['anon-3f2a'].principal, ANONYMOUS)
    assert.equal(by['anon-3f2a'].displayName, null)
  } finally {
    bridge.close?.()
    for (const s of servers) s.close()
    await vm.close()
    await app.close()
  }
})
