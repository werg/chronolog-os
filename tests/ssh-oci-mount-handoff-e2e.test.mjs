//! Real OpenSSH (`ssh`, `sftp`, `ssh -L`, `ProxyCommand`), Zero-VM VFS Mount + Git,
//! OCI `linux/riscv64` Importer + `devcontainer.json`, & Multiplayer Live Handoff E2E (Milestones C, D, E).

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { bytesToHex, sha256Sync } from '../packages/os-runtime/src/bytes.mjs'
import { MicroNixLayerRegistry } from '../packages/virtio-9p/src/micro-nix.mjs'
import {
  exportVfsGitSnapshot,
  importOciTarLayers,
  loadDevContainerConfig,
  mountVfsDirectory,
  pullOciImage,
  TendrilMachine,
  TendrilSshServer,
} from '../packages/sandbox/src/index.mjs'
import { LockstepWindowSession } from '../packages/web-desktop/src/lockstep-session.mjs'
import { createOsTestSession } from './helpers.mjs'

const execFileAsync = promisify(execFile)
const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE =
  existsSync(resolve(LINUX_DIR, 'fw_jump.bin')) &&
  existsSync(resolve(LINUX_DIR, 'Image')) &&
  existsSync(resolve(LINUX_DIR, 'alpine-riscv64-initramfs.cpio'))

/** Build a valid POSIX ustar tar archive from `{ path, content?, kind? }` entries. */
function buildUstarTar(entries) {
  const blocks = []
  for (const ent of entries) {
    const hdr = Buffer.alloc(512, 0)
    const name = ent.path.replace(/^\/+/, '')
    const data = ent.kind === 'dir' ? Buffer.alloc(0) : Buffer.from(ent.content ?? '')
    hdr.write(name.slice(0, 100), 0, 'utf8')
    hdr.write((ent.mode ?? (ent.kind === 'dir' ? 0o755 : 0o644)).toString(8).padStart(7, '0') + '\0', 100, 'ascii')
    hdr.write('0000000\0', 108, 'ascii')
    hdr.write('0000000\0', 116, 'ascii')
    hdr.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
    hdr.write('00000000000\0', 136, 'ascii')
    hdr.write('        ', 148, 'ascii')
    hdr[156] = ent.kind === 'dir' ? '5'.charCodeAt(0) : '0'.charCodeAt(0)
    hdr.write('ustar\0', 257, 'ascii')
    hdr.write('00', 263, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += hdr[i]
    hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
    blocks.push(hdr)
    if (data.length > 0) {
      const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0)
      data.copy(padded)
      blocks.push(padded)
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(blocks)
}

test('Milestone C: Real stock OpenSSH (ssh exec, ProxyCommand, Zero-VM SFTP on hibernated VM, ssh -L port forward) + Zero-VM VFS mount & Git', { skip: !HAS_ALPINE }, async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'chronolog-ssh-e2e-'))
  const keyPath = join(workDir, 'id_ed25519')
  await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-q'])
  const pubLine = readFileSync(`${keyPath}.pub`, 'utf8').trim()

  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'ssh-e2e-vm', app })
  const ssh = new TendrilSshServer({
    machine: vm,
    app,
    authorizedKeys: [pubLine],
  })

  try {
    await vm.start()
    const { port: sshPort } = await ssh.listen({ host: '127.0.0.1', port: 0 })

    const baseSshArgs = [
      '-i', keyPath,
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'LogLevel=ERROR',
    ]

    // 1. Real stock OpenSSH `ssh` -> Curve25519 + Ed25519 + AES-256-GCM + exec over AF_VSOCK!
    const { stdout: execOut } = await execFileAsync('ssh', [
      ...baseSshArgs,
      '-p', String(sshPort),
      'root@127.0.0.1',
      'echo "STOCK_OPENSSH_OK:$(uname -m)"',
    ])
    assert.equal(execOut.trim(), 'STOCK_OPENSSH_OK:riscv64')

    // 2. Real stock OpenSSH with custom `ProxyCommand` transport!
    const proxyScript = join(workDir, 'proxy.mjs')
    writeFileSync(proxyScript, `
import { bridgeStdioToSocket } from ${JSON.stringify(resolve(import.meta.dirname, '../packages/sandbox/src/ssh-proxy.mjs'))};
await bridgeStdioToSocket({ host: '127.0.0.1', port: ${sshPort} });
`)
    const { stdout: proxyOut } = await execFileAsync('ssh', [
      ...baseSshArgs,
      '-o', `ProxyCommand=node ${proxyScript}`,
      'root@my-app.tendril',
      'echo "PROXY_COMMAND_OK"',
    ])
    assert.equal(proxyOut.trim(), 'PROXY_COMMAND_OK')

    // 3. Real stock OpenSSH `ssh -L` port-forwarding a live HTTP/1.1 server inside Alpine Linux!
    const srvStart = await vm.exec({
      argv: ['python3', '-c', [
        'import os, socket, sys',
        's = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)',
        's.bind(("127.0.0.1", 8099)); s.listen(8)',
        'pid = os.fork()',
        'if pid > 0:',
        '    print("READY", flush=True); os._exit(0)',
        'os.setsid()',
        'for fd in (0, 1, 2):',
        '    dn = os.open("/dev/null", os.O_RDWR); os.dup2(dn, fd); os.close(dn)',
        'while True:',
        '    c, _ = s.accept(); c.recv(4096)',
        '    body = b"HELLO_OVER_SSH_L_VSOCK\\n"',
        '    c.sendall(b"HTTP/1.1 200 OK\\r\\nContent-Length: " + str(len(body)).encode() + b"\\r\\nConnection: close\\r\\n\\r\\n" + body)',
        '    c.close()',
      ].join('\n')],
    })
    assert.ok(srvStart.stdout.includes('READY'), `sshweb http server failed: ${srvStart.stdout} ${srvStart.stderr}`)
    const localForwardPort = 39000 + Math.floor(Math.random() * 10000)
    const tunnelProc = spawn('ssh', [
      ...baseSshArgs,
      '-N',
      '-L', `127.0.0.1:${localForwardPort}:127.0.0.1:8099`,
      '-p', String(sshPort),
      'root@127.0.0.1',
    ], { stdio: 'ignore' })
    try {
      let body = null
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${localForwardPort}/hi.txt`)
          if (r.ok) { body = (await r.text()).trim(); break }
        } catch {
          await new Promise(r => setTimeout(r, 120))
        }
      }
      assert.equal(body, 'HELLO_OVER_SSH_L_VSOCK')
    } finally {
      tunnelProc.kill('SIGTERM')
    }

    // 4. HIBERNATE Linux completely (`0 RAM / 0 CPU`) -> run real stock `sftp` directly against Prolly VFS!
    await vm.hibernate()
    assert.equal(vm.state, 'hibernated')
    const uploadSrc = join(workDir, 'upload.txt')
    const downloadDst = join(workDir, 'download.txt')
    writeFileSync(uploadSrc, 'SFTP_ZERO_VM_DIRECT_TO_PROLLY_VFS\n')
    const batchFile = join(workDir, 'sftp.batch')
    writeFileSync(batchFile, `put ${uploadSrc} /sftp-test.txt\nget /sftp-test.txt ${downloadDst}\nls /\n`)
    await execFileAsync('sftp', [
      '-i', keyPath,
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'LogLevel=ERROR',
      '-P', String(sshPort),
      '-b', batchFile,
      'root@127.0.0.1',
    ])
    assert.equal(readFileSync(downloadDst, 'utf8'), 'SFTP_ZERO_VM_DIRECT_TO_PROLLY_VFS\n')
    // Linux MUST STILL BE HIBERNATED — SFTP never even had to wake the VM!
    assert.equal(vm.state, 'hibernated')

    // 5. Zero-VM Local Directory Mount (`mountVfsDirectory`) + Zero-VM Git Tree SHA-1 export!
    const mntDir = join(workDir, 'local-mount')
    const mounted = await mountVfsDirectory({ app, mountDir: mntDir, watchLocal: false })
    try {
      assert.equal(readFileSync(join(mntDir, 'sftp-test.txt'), 'utf8'), 'SFTP_ZERO_VM_DIRECT_TO_PROLLY_VFS\n')
      writeFileSync(join(mntDir, 'from-ide.txt'), 'EDITED_BY_LOCAL_IDE\n')
      await mounted.pushLocalFile(join(mntDir, 'from-ide.txt'))
      const gitSnap = await exportVfsGitSnapshot({ app })
      assert.match(gitSnap.treeSha, /^[0-9a-f]{40}$/)
      assert.equal(vm.state, 'hibernated')
    } finally {
      mounted.unmount()
    }

    // 6. Now run `ssh` exec again -> auto-wakes hibernated VM in ~600ms AND sees the file edited by local IDE!
    const { stdout: wokeOut } = await execFileAsync('ssh', [
      ...baseSshArgs,
      '-p', String(sshPort),
      'root@127.0.0.1',
      'cat /mnt/from-ide.txt',
    ])
    assert.equal(wokeOut.trim(), 'EDITED_BY_LOCAL_IDE')
    assert.equal(vm.state, 'running')
  } finally {
    await ssh.close()
    await vm.close()
    await app.close()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Milestone D: OCI linux/riscv64 multi-layer whiteout import, Registry v2 pull with Bearer auth & SHA-256 verification, and devcontainer.json', async () => {
  const { app } = await createOsTestSession()
  const layers = new MicroNixLayerRegistry()
  const workDir = mkdtempSync(join(tmpdir(), 'chronolog-oci-e2e-'))

  try {
    // 1. Multi-layer OCI `.tar.gz` with whiteout (`.wh.removed.txt`)
    const layer1 = gzipSync(buildUstarTar([
      { path: 'etc/app.conf', content: 'version=1\n' },
      { path: 'etc/removed.txt', content: 'should-be-deleted\n' },
    ]))
    const layer2 = gzipSync(buildUstarTar([
      { path: 'etc/app.conf', content: 'version=2\n' },
      { path: 'etc/.wh.removed.txt', content: '' },
      { path: 'usr/bin/hello', content: '#!/bin/sh\necho hi\n', mode: 0o755 },
    ]))

    const imp = await importOciTarLayers({
      cas: app.cas,
      layers,
      name: 'local/demo',
      version: '1.0',
      tarBuffers: [layer1, layer2],
      mountPrefix: '/nix/oci',
    })
    assert.equal(imp.fileCount, 2)
    assert.equal(layers.stat(`${imp.storePrefix}/etc/removed.txt`), null, 'OCI whiteout must delete lower-layer file')
    const confBytes = await layers.read(app.cas, `${imp.storePrefix}/etc/app.conf`, 0, 64)
    assert.equal(Buffer.from(confBytes).toString('utf8'), 'version=2\n')
    assert.ok(layers.stat('/usr/bin/hello'), 'FHS /usr/bin projection must be mounted read-only')

    // 2. Real HTTP OCI Distribution Spec / Registry v2 server (Image Index -> linux/riscv64 + Bearer auth + SHA-256)
    const layerDigest = `sha256:${bytesToHex(sha256Sync(layer2))}`
    const configBytes = Buffer.from(JSON.stringify({ config: { Env: ['PATH=/usr/bin:/bin'], Cmd: ['/bin/sh'], WorkingDir: '/app' } }))
    const configDigest = `sha256:${bytesToHex(sha256Sync(configBytes))}`
    const platManifest = Buffer.from(JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { digest: configDigest, size: configBytes.length },
      layers: [{ digest: layerDigest, size: layer2.length }],
    }))
    const platDigest = `sha256:${bytesToHex(sha256Sync(platManifest))}`
    const indexManifest = Buffer.from(JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        { digest: 'sha256:0000', platform: { os: 'linux', architecture: 'amd64' } },
        { digest: platDigest, platform: { os: 'linux', architecture: 'riscv64' } },
      ],
    }))

    const regSrv = http.createServer((req, res) => {
      if (req.url.startsWith('/token')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ token: 'oci-bearer-ok' }))
        return
      }
      if (req.headers.authorization !== 'Bearer oci-bearer-ok') {
        const host = req.headers.host
        res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="http://${host}/token",service="reg",scope="repo:pull"` })
        res.end()
        return
      }
      if (req.url === '/v2/org/tool/manifests/3.21') { res.writeHead(200); res.end(indexManifest); return }
      if (req.url === `/v2/org/tool/manifests/${platDigest}`) { res.writeHead(200); res.end(platManifest); return }
      if (req.url === `/v2/org/tool/blobs/${configDigest}`) { res.writeHead(200); res.end(configBytes); return }
      if (req.url === `/v2/org/tool/blobs/${layerDigest}`) { res.writeHead(200); res.end(layer2); return }
      res.writeHead(404); res.end()
    })
    await new Promise(r => regSrv.listen(0, '127.0.0.1', r))
    const regPort = regSrv.address().port
    try {
      const pulled = await pullOciImage({
        imageRef: `127.0.0.1:${regPort}/org/tool:3.21`,
        cas: app.cas,
        layers: new MicroNixLayerRegistry(),
        scheme: 'http',
        mountPrefix: '/nix/pulled',
      })
      assert.equal(pulled.platform, 'linux/riscv64')
      assert.equal(pulled.layerCount, 1)
      assert.equal(pulled.workingDir, '/app')
      assert.deepEqual(pulled.cmd, ['/bin/sh'])
    } finally {
      await new Promise(r => regSrv.close(r))
    }

    // 3. DevContainer (`devcontainer.json` with JSONC comments)
    mkdirSync(join(workDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(workDir, '.devcontainer/devcontainer.json'), `{
      // JSONC comment supported cleanly
      "name": "Chronolog Agent Dev",
      "image": "alpine:3.21",
      "forwardPorts": [5173, 8000],
      "containerEnv": { "NODE_ENV": "development" },
      "postCreateCommand": "python3 --version",
    }`)
    const dc = loadDevContainerConfig(workDir)
    assert.equal(dc.name, 'Chronolog Agent Dev')
    assert.equal(dc.image, 'alpine:3.21')
    assert.deepEqual(dc.forwardPorts, [5173, 8000])
    assert.equal(dc.containerEnv.NODE_ENV, 'development')
  } finally {
    await app.close()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Milestone E: Multiplayer Live Handoff (Agent <-> Human takeOver guarded by $admission) + forkToPrivate (0 wire bytes)', async () => {
  // Minimal in-memory deterministic VM stub + shared pub/sub channel proving handoff & fork semantics
  const listeners = []
  const sharedChannel = {
    sent: [],
    onFrame(fn) { listeners.push(fn); return () => {} },
    async send(data) {
      sharedChannel.sent.push(data)
      for (const fn of listeners) fn({ data })
    },
  }
  const makeStubVm = () => ({
    async step(req) {
      const text = new TextDecoder().decode(req.uartInput || new Uint8Array(0))
      const prev = new TextDecoder().decode(req.snapshot || new Uint8Array(0))
      const next = prev + text
      const snap = new TextEncoder().encode(next)
      const digest = bytesToHex(sha256Sync(snap)).slice(0, 16)
      return { snapshot: snap, ramRoot: bytesToHex(sha256Sync(snap)), ramDigest: digest, mcycle: BigInt(next.length), uartOut: req.uartInput }
    },
  })

  const allowedControllers = new Set(['agent-1', 'human-alice'])
  const agentWin = new LockstepWindowSession({
    windowId: 'shared-shell',
    tier: 'ephemeral-shared',
    vmClient: makeStubVm(),
    channel: sharedChannel,
    actorId: 'agent-1',
    controllerId: 'agent-1',
    canTakeOver: actor => allowedControllers.has(actor),
  })
  const humanWin = new LockstepWindowSession({
    windowId: 'shared-shell',
    tier: 'ephemeral-shared',
    vmClient: makeStubVm(),
    channel: sharedChannel,
    actorId: 'human-alice',
    controllerId: 'agent-1',
    canTakeOver: actor => allowedControllers.has(actor),
  })

  // 1. Agent drives shared window; human watches in bit-identical lockstep
  await agentWin.sendInput('AGENT_STEP_1\n')
  await humanWin._queue
  assert.equal(humanWin.ramDigest, agentWin.ramDigest)
  assert.ok(humanWin.terminal.renderText().includes('AGENT_STEP_1'))

  // 2. Before Take Over, human cannot inject input
  await assert.rejects(() => humanWin.sendInput('TOO_EARLY\n'), /LOCKSTEP_NOT_CONTROLLER/)

  // 3. Unauthorized spectator cannot take over
  await assert.rejects(() => humanWin.takeOver('untrusted-guest'), /LOCKSTEP_TAKEOVER_DENIED/)

  // 4. Human clicks "Take Over" -> `$admission` allows -> human now drives live session!
  await humanWin.takeOver('human-alice')
  assert.equal(agentWin.controllerId, 'human-alice')
  assert.equal(humanWin.controllerId, 'human-alice')
  await humanWin.sendInput('HUMAN_DEBUG_FIX\n')
  await agentWin._queue
  assert.equal(agentWin.ramDigest, humanWin.ramDigest)
  assert.ok(agentWin.terminal.renderText().includes('HUMAN_DEBUG_FIX'))

  // 5. Human forks to a strictly private `ephemeral-local` copy -> 0 wire bytes!
  const sentBeforeFork = sharedChannel.sent.length
  const privateCopy = humanWin.forkToPrivate({ vmClient: makeStubVm() })
  assert.equal(privateCopy.tier, 'ephemeral-local')
  const privRes = await privateCopy.sendInput('PRIVATE_EXPERIMENT\n')
  assert.equal(privRes.wireBytesSent, 0)
  assert.equal(sharedChannel.sent.length, sentBeforeFork, 'forkToPrivate must emit ZERO wire messages')
  assert.ok(privateCopy.terminal.renderText().includes('PRIVATE_EXPERIMENT'))
  assert.ok(!agentWin.terminal.renderText().includes('PRIVATE_EXPERIMENT'))
})
