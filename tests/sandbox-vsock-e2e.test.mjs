//! Real Linux 6.6.75 + Alpine 3.21 `AF_VSOCK` E2E Verification (Milestones A & B):
//! 1. Structured `exec()` over `virtio-vsock` (`chronolog-execd`) + Prolly VFS persistence
//! 2. Interactive Linux PTY (`pty.openpty()`) + live `TIOCSWINSZ` `SIGWINCH` resize (`40 120`)
//! 3. Live Port Exposure (`python3 -m http.server 8000` inside Linux -> host `fetch()` over `AF_VSOCK`)
//! 4. Policy-Filtered `SSH_AUTH_SOCK` over `AF_VSOCK` (host-held Ed25519 signs allowed, denies blocked)
//! 5. MCP / LSP stdio bridge over `AF_VSOCK` (live JSON-RPC round-trip)
//! 6. Scale-to-Zero Hibernation (`hibernate()`) + transparent auto-wake + Instant Live `fork()` + `rewind()`
//! 7. Capability-gated `HostEgressProxy` with wire-level `chronolog-secret://` injection

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { FilteredSshAgentProxy } from '../packages/sandbox/src/ssh-agent-proxy.mjs'
import { HostEgressProxy } from '../packages/sandbox/src/host-egress-proxy.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE =
  existsSync(resolve(LINUX_DIR, 'fw_jump.bin')) &&
  existsSync(resolve(LINUX_DIR, 'Image')) &&
  existsSync(resolve(LINUX_DIR, 'alpine-riscv64-initramfs.cpio'))

test('Milestones A & B: Real Alpine Linux AF_VSOCK exec, PTY+SIGWINCH, port exposure, filtered SSH_AUTH_SOCK, MCP stdio bridge, hibernate/wake, fork & rewind', { skip: !HAS_ALPINE }, async () => {
  const { app } = await createOsTestSession()
  const allowedKey = crypto.generateKeyPairSync('ed25519')
  const hiddenKey = crypto.generateKeyPairSync('ed25519')

  const sshAgent = new FilteredSshAgentProxy({
    keys: [
      { id: 'deploy-key', comment: 'chronolog-deploy', privateKey: allowedKey.privateKey, allowed: true },
      { id: 'root-key', comment: 'secret-hidden', privateKey: hiddenKey.privateKey, allowed: false },
    ],
    authorizeSign: ({ data }) => !data.toString('utf8').includes('FORBIDDEN'),
  })

  const vm = new TendrilMachine({ id: 'vsock-e2e', app, sshAgent })
  let forkChild = null

  try {
    const boot = await vm.start()
    assert.equal(boot.state, 'running')

    // 1. Structured `exec()` over AF_VSOCK + Prolly VFS write
    const r1 = await vm.exec({ cmd: 'echo "HELLO_VSOCK_VFS" > /mnt/vsock.txt && uname -m && cat /mnt/vsock.txt' })
    assert.equal(r1.ok, true)
    assert.equal(r1.exitCode, 0)
    assert.ok(r1.stdout.includes('riscv64'))
    assert.ok(r1.stdout.includes('HELLO_VSOCK_VFS'))

    // Verify file persisted to Chronolog Prolly VFS!
    const snap = await app.readView()
    try {
      const st = await snap.query('vfs', { query: 'stat', arguments: { path: '/vsock.txt' } })
      assert.ok(st && st.size === 16, 'vsock.txt must be persisted in Prolly VFS')
    } finally {
      snap.release()
    }

    // 2. Interactive Linux PTY + live `TIOCSWINSZ` resize (`40 120`)
    const pty = await vm.openPty({ cols: 90, rows: 25 })
    let ptyBuf = ''
    pty.on('data', chunk => { ptyBuf += chunk.toString('utf8') })
    pty.resize(120, 40)
    await new Promise(r => setTimeout(r, 100))
    pty.write('python3 -c "import os; s=os.get_terminal_size(); print(s.lines, s.columns)"; echo PTY_RESIZE_OK\n')
    const ptyDoneRe = /(?:^|[\r\n])PTY_RESIZE_OK[\r\n]/
    const deadlinePty = Date.now() + 15_000
    while (!ptyDoneRe.test(ptyBuf) && Date.now() < deadlinePty) {
      await new Promise(r => setTimeout(r, 40))
    }
    pty.close()
    assert.ok(ptyBuf.includes('40 120'), `expected TIOCSWINSZ "40 120" in PTY output, got: ${ptyBuf}`)

    // 3. Port Exposure: start real HTTP/1.1 server inside Linux (bind+listen before fork -> zero race!) -> host `fetch()` over AF_VSOCK!
    const srvStart = await vm.exec({
      argv: ['python3', '-c', [
        'import os, socket, sys',
        's = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)',
        's.bind(("127.0.0.1", 8000)); s.listen(8)',
        'pid = os.fork()',
        'if pid > 0:',
        '    print("READY", flush=True); os._exit(0)',
        'os.setsid()',
        'for fd in (0, 1, 2):',
        '    dn = os.open("/dev/null", os.O_RDWR); os.dup2(dn, fd); os.close(dn)',
        'while True:',
        '    c, _ = s.accept(); c.recv(4096)',
        '    body = b"SERVED_FROM_LINUX_RISCV64\\n"',
        '    c.sendall(b"HTTP/1.1 200 OK\\r\\nContent-Length: " + str(len(body)).encode() + b"\\r\\nConnection: close\\r\\n\\r\\n" + body)',
        '    c.close()',
      ].join('\n')],
    })
    assert.ok(srvStart.stdout.includes('READY'), `http server failed to bind: ${srvStart.stdout} ${srvStart.stderr}`)
    const exposed = await vm.exposePort(8000)
    const httpRes = await fetch(`${exposed.url}/index.html`)
    assert.equal(httpRes.status, 200)
    assert.equal((await httpRes.text()).trim(), 'SERVED_FROM_LINUX_RISCV64')

    // 4. Filtered `SSH_AUTH_SOCK` over AF_VSOCK (Host CID 2 port 2022)
    const agentPy = `
import json, os, socket, struct
def send_msg(s, payload):
    s.sendall(struct.pack("!I", len(payload)) + payload)
def recv_msg(s):
    hdr = b""
    while len(hdr) < 4:
        hdr += s.recv(4 - len(hdr))
    n = struct.unpack("!I", hdr)[0]
    body = b""
    while len(body) < n:
        body += s.recv(n - len(body))
    return body
def ssh_str(b):
    return struct.pack("!I", len(b)) + b
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(os.environ["SSH_AUTH_SOCK"])
send_msg(s, bytes([11]))
ans = recv_msg(s)
assert ans[0] == 12
nkeys = struct.unpack("!I", ans[1:5])[0]
klen = struct.unpack("!I", ans[5:9])[0]
kblob = ans[9:9+klen]
# Allowed sign request
send_msg(s, bytes([13]) + ssh_str(kblob) + ssh_str(b"git-push-main-ok") + struct.pack("!I", 0))
sig_ok = recv_msg(s)
# Denied sign request
send_msg(s, bytes([13]) + ssh_str(kblob) + ssh_str(b"FORBIDDEN-repo") + struct.pack("!I", 0))
sig_deny = recv_msg(s)
print(json.dumps({"nkeys": nkeys, "okType": sig_ok[0], "sigHex": sig_ok[1:].hex(), "denyType": sig_deny[0]}))
s.close()
`.trim()
    const agentRes = await vm.exec({ argv: ['python3', '-c', agentPy] })
    assert.equal(agentRes.exitCode, 0, agentRes.stderr)
    const agentJson = JSON.parse(agentRes.stdout.trim())
    assert.equal(agentJson.nkeys, 1, 'hidden key must NEVER be exposed to Linux guest')
    assert.equal(agentJson.okType, 14, 'allowed sign must return SSH_AGENT_SIGN_RESPONSE (14)')
    assert.equal(agentJson.denyType, 5, 'policy-denied sign must return SSH_AGENT_FAILURE (5)')
    // Cryptographically verify the Ed25519 signature returned over AF_VSOCK!
    const sigOuter = Buffer.from(agentJson.sigHex, 'hex')
    const outerLen = sigOuter.readUInt32BE(0)
    const inner = sigOuter.subarray(4, 4 + outerLen)
    const algLen = inner.readUInt32BE(0)
    const rawSigOff = 4 + algLen
    const rawSigLen = inner.readUInt32BE(rawSigOff)
    const rawSig = inner.subarray(rawSigOff + 4, rawSigOff + 4 + rawSigLen)
    assert.equal(crypto.verify(null, Buffer.from('git-push-main-ok'), allowedKey.publicKey, rawSig), true)

    // 5. MCP / LSP stdio bridge over AF_VSOCK
    const mcpCode = `
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":{"server":"chronolog-guest-mcp","echo":req["method"]}}) + "\\n")
    sys.stdout.flush()
`.trim()
    const { stream: mcpStream } = await vm.openStdioBridge({ argv: ['python3', '-u', '-c', mcpCode] })
    const mcpReplyPromise = new Promise((resolveReply, rejectReply) => {
      let buf = ''
      const timer = setTimeout(() => rejectReply(new Error(`MCP_TIMEOUT:${buf}`)), 10_000)
      mcpStream.on('data', d => {
        buf += d.toString('utf8')
        if (buf.includes('\n')) {
          clearTimeout(timer)
          resolveReply(buf.trim())
        }
      })
    })
    mcpStream.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
    const mcpLine = await mcpReplyPromise
    mcpStream.close()
    const mcpReply = JSON.parse(mcpLine)
    assert.equal(mcpReply.result.server, 'chronolog-guest-mcp')
    assert.equal(mcpReply.result.echo, 'tools/list')

    // 6. Capture checkpoint -> mutate RAM -> rewind! + Scale-to-Zero Hibernate & Auto-Wake + Live Fork!
    await vm.exec({ cmd: 'echo "BEFORE_MUTATION" > /tmp/ram-state.txt' })
    const cp = await vm.checkpoint({ label: 'before-mutation' })
    await vm.exec({ cmd: 'echo "CORRUPTED_STATE" > /tmp/ram-state.txt' })
    assert.equal((await vm.exec({ cmd: 'cat /tmp/ram-state.txt' })).stdout.trim(), 'CORRUPTED_STATE')

    // Time-travel rewind restores guest RAM (/tmp tmpfs)!
    await vm.rewind(cp.checkpointRoot)
    assert.equal((await vm.exec({ cmd: 'cat /tmp/ram-state.txt' })).stdout.trim(), 'BEFORE_MUTATION')

    // Scale-to-Zero Hibernation -> 0 RAM/CPU -> transparent auto-wake on next `exec()`!
    const hib = await vm.hibernate()
    assert.equal(hib.hibernated, true)
    assert.equal(vm.state, 'hibernated')
    assert.equal(vm.jet, null)
    const afterWake = await vm.exec({ cmd: 'cat /tmp/ram-state.txt' })
    assert.equal(vm.state, 'running')
    assert.equal(afterWake.stdout.trim(), 'BEFORE_MUTATION')

    // Instant Live Fork ("Git for Running Machines")
    const forked = await vm.fork({ id: 'vsock-fork-child', branchId: 'speculative-fix-1' })
    forkChild = forked.machine
    await forkChild.exec({ cmd: 'echo "FORK_BRANCH_ONLY" > /tmp/ram-state.txt' })
    assert.equal((await forkChild.exec({ cmd: 'cat /tmp/ram-state.txt' })).stdout.trim(), 'FORK_BRANCH_ONLY')
    assert.equal((await vm.exec({ cmd: 'cat /tmp/ram-state.txt' })).stdout.trim(), 'BEFORE_MUTATION')

    console.log(JSON.stringify({
      alpineBootMs: boot.bootMs,
      exposedUrl: exposed.url,
      forkMs: forked.forkMs,
      sshAgentAuditEntries: sshAgent.auditLog.length,
    }))
  } finally {
    await forkChild?.close()
    await vm.close()
    await app.close()
  }
})

test('Milestone B: HostEgressProxy enforces capability allowlist and injects chronolog-secret:// on the wire', async () => {
  let seenAuthHeader = null
  const upstream = http.createServer((req, res) => {
    seenAuthHeader = req.headers.authorization
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise(r => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port

  const proxy = new HostEgressProxy({
    allowDomains: ['127.0.0.1'],
    secrets: { 'github-token': 'ghp_REAL_HOST_SECRET_999' },
  })
  const { port: proxyPort } = await proxy.start()

  try {
    // Allowed domain with placeholder secret token -> host swaps real secret on wire!
    const allowedRes = await new Promise((resolveReq, rejectReq) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: `http://127.0.0.1:${upPort}/api/v1/test`,
        headers: { Authorization: 'Bearer chronolog-secret://github-token' },
      }, res => {
        let body = ''
        res.on('data', d => { body += d })
        res.on('end', () => resolveReq({ status: res.statusCode, body }))
      })
      req.on('error', rejectReq)
      req.end()
    })
    assert.equal(allowedRes.status, 200)
    assert.equal(seenAuthHeader, 'Bearer ghp_REAL_HOST_SECRET_999')

    // Unauthorized domain -> 403 EGRESS_DENIED
    const deniedRes = await new Promise((resolveReq, rejectReq) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: 'http://evil.example.com/exfil',
      }, res => {
        let body = ''
        res.on('data', d => { body += d })
        res.on('end', () => resolveReq({ status: res.statusCode, body }))
      })
      req.on('error', rejectReq)
      req.end()
    })
    assert.equal(deniedRes.status, 403)
    assert.ok(deniedRes.body.includes('EGRESS_DENIED'))
  } finally {
    await proxy.close()
    await new Promise(r => upstream.close(r))
  }
})
