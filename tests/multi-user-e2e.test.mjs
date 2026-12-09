//! Multi-user Linux on one machine: guest accounts created on first use (`chronolog-execd`),
//! per-user exec / PTY / SSH logins, Unix permissions between users, `chronolog who`, and root-only
//! Zero-VM SFTP (it bypasses Linux permissions).

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { TendrilSshServer } from '../packages/sandbox/src/ssh-server.mjs'
import { createOsTestSession } from './helpers.mjs'

const execFileAsync = promisify(execFile)
const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))

async function waitFor(get, re, ms = 20_000) {
  const deadline = Date.now() + ms
  while (!re.test(get()) && Date.now() < deadline) await new Promise(r => setTimeout(r, 40))
  return re.test(get())
}

test('Multi-user: guest accounts, per-user exec/PTY/SSH, permissions between users, chronolog who, root-only SFTP', { skip: !HAS_ALPINE }, async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'chronolog-multiuser-'))
  const keyPath = join(workDir, 'id_ed25519')
  await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-q'])
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'multi-user-e2e', app })
  const ssh = new TendrilSshServer({ machine: vm, app, authorizedKeys: [readFileSync(`${keyPath}.pub`, 'utf8').trim()] })
  const ptys = []
  try {
    await vm.start()

    // 1. Accounts appear on first use, each with its own uid, home and shared group.
    const a = await vm.exec({ cmd: 'id -un; id -gn; echo "$HOME"; pwd; ulimit -u; id -Gn', user: 'alice' })
    assert.equal(a.exitCode, 0, a.stderr)
    const [aName, aGroup, aHome, aPwd, aProcs, aGroups] = a.stdout.trim().split('\n')
    assert.deepEqual([aName, aGroup, aHome, aPwd], ['alice', 'chronolog', '/home/alice', '/home/alice'])
    assert.equal(aProcs, '128', 'users get a per-uid process cap (no cgroups in the guest kernel)')
    assert.match(aGroups, /\bvideo\b/, 'users may draw on the display')
    const b = await vm.exec({ cmd: 'id -u; echo hi-from-bob > ~/note.txt && cat ~/note.txt', user: 'bob' })
    assert.equal(b.exitCode, 0, b.stderr)
    const [bobUid, note] = b.stdout.trim().split('\n')
    const aliceUid = (await vm.exec({ cmd: 'id -u', user: 'alice' })).stdout.trim()
    assert.notEqual(bobUid, aliceUid)
    assert.ok(Number(bobUid) >= 1001 && Number(aliceUid) >= 1001)
    assert.equal(note, 'hi-from-bob')

    // 2. Unix permissions hold between users: bob can read alice's home but not write it, nor root's files.
    const deny = await vm.exec({ cmd: 'ls /home/alice >/dev/null && echo CAN_LIST; touch /home/alice/x 2>/dev/null || echo NO_WRITE; cat /etc/shadow >/dev/null 2>&1 || echo NO_SHADOW', user: 'bob' })
    assert.deepEqual(deny.stdout.trim().split('\n'), ['CAN_LIST', 'NO_WRITE', 'NO_SHADOW'])
    // A requested cwd is entered with the user's own permissions (root's home is closed to them).
    await vm.exec({ cmd: 'mkdir -p /root/private && chmod 700 /root' })
    const cwd = await vm.exec({ cmd: 'pwd', user: 'bob', cwd: '/root/private' })
    assert.equal(cwd.stdout.trim(), '/home/bob')

    // 3. Root is unchanged (cwd /mnt, uid 0); malformed names are refused.
    const root = await vm.exec({ cmd: 'id -u; pwd' })
    assert.deepEqual(root.stdout.trim().split('\n'), ['0', '/mnt'])
    const bad = await vm.exec({ cmd: 'true', user: 'Robert"; rm -rf /' })
    assert.equal(bad.ok, false)
    assert.match(bad.stderr, /BAD_USER/)

    // 4. Two interactive users at once: login shells in their homes, listed by `chronolog who`.
    const alicePty = await vm.openPty({ user: 'alice', from: 'alice-laptop' })
    const bobPty = await vm.openPty({ user: 'bob', from: 'bob-phone' })
    ptys.push(alicePty, bobPty)
    let aliceOut = ''
    alicePty.on('data', d => { aliceOut += d.toString('utf8') })
    bobPty.on('data', () => {})
    alicePty.write('echo "WHOAMI=$(whoami) PWD=$PWD"; chronolog who; echo WHO_DONE\n')
    assert.ok(await waitFor(() => aliceOut, /(?:^|[\r\n])WHO_DONE[\r\n]/), aliceOut)
    assert.match(aliceOut, /WHOAMI=alice PWD=\/home\/alice/)
    assert.match(aliceOut, /alice\s+pts\/\d+\s+\d\d:\d\d alice-laptop/)
    assert.match(aliceOut, /bob\s+pts\/\d+\s+\d\d:\d\d bob-phone/)
    bobPty.close()
    await new Promise(r => setTimeout(r, 500))
    const who = await vm.exec({ cmd: 'chronolog who' })
    assert.doesNotMatch(who.stdout, /bob/)

    // 5. Stock OpenSSH: the login name picks the account; SFTP is root-only.
    const { port } = await ssh.listen({ host: '127.0.0.1', port: 0 })
    const sshArgs = ['-i', keyPath, '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'LogLevel=ERROR']
    const { stdout: carol } = await execFileAsync('ssh', [...sshArgs, '-p', String(port), 'carol@127.0.0.1', 'whoami; pwd'])
    assert.deepEqual(carol.trim().split('\n'), ['carol', '/home/carol'])
    const batch = join(workDir, 'sftp.batch')
    writeFileSync(batch, 'ls /\n')
    await assert.rejects(execFileAsync('sftp', [...sshArgs, '-P', String(port), '-b', batch, 'carol@127.0.0.1']))
    const { stdout: rootSftp } = await execFileAsync('sftp', [...sshArgs, '-P', String(port), '-b', batch, 'root@127.0.0.1'])
    assert.match(rootSftp, /sftp> ls \//)
  } finally {
    for (const p of ptys) p.close()
    await ssh.close()
    await vm.close()
    await app.close()
    rmSync(workDir, { recursive: true, force: true })
  }
})
