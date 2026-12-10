# Hands-On Cookbook & Workflows (`chronolog-os`)

This guide walks through every major developer, AI-agent, and multiplayer workflow supported by **Linux-on-Chronolog** (`chronolog-os`) and the integrated **Tendriller Sandbox CLI (`tendril sandbox`)**.

---

## Table of Contents

1. [Stock OpenSSH, `ProxyCommand`, `sftp`, and `ssh -L`](#1-stock-openssh-proxycommand-sftp-and-ssh--l)
2. [Zero-VM Fast Paths: Local IDE Mount & Git Tree Export](#2-zero-vm-fast-paths-local-ide-mount--git-tree-export)
3. [Port Exposure, Preview Servers & MCP/LSP Bridges](#3-port-exposure-preview-servers--mcplsp-bridges)
4. [Git for Running Machines: Live `fork()`, `checkpoint()`, `rewind()`](#4-git-for-running-machines-live-fork-checkpoint-rewind)
5. [AI Coding-Agent Workflows via MCP (`tendril mcp`)](#5-ai-coding-agent-workflows-via-mcp-tendril-mcp)
6. [Zero-Docker OCI Images & `devcontainer.json`](#6-zero-docker-oci-images--devcontainerjson)
7. [Zero-Secret Security Model (Signing, `SSH_AUTH_SOCK`, Egress Proxy)](#7-zero-secret-security-model-signing-ssh_auth_sock-egress-proxy)
8. [Scale-to-Zero Hibernation & Auto-Wake](#8-scale-to-zero-hibernation--auto-wake)
9. [Multiplayer Live Handoff (`LockstepWindowSession`)](#9-multiplayer-live-handoff-lockstepwindowsession)
10. [A Replicated SQL Database Inside Linux (`chronolog sql`)](#10-a-replicated-sql-database-inside-linux-chronolog-sql)
11. [Machines the Log Shares: Shared and Local (`packages/vm`)](#11-machines-the-log-shares-shared-and-local-packagesvm)

---

## 1. Stock OpenSSH, `ProxyCommand`, `sftp`, and `ssh -L`

`TendrilSshServer` (`packages/sandbox/src/ssh-server.mjs`) is a pure-Node, zero-native-dependency OpenSSH-compatible SSHv2 server (`curve25519-sha256`, `ssh-ed25519`, `aes256-gcm@openssh.com`). Because SSH terminates at the host boundary and bridges into the guest over `AF_VSOCK` (`chronolog-execd`), you never need to run `sshd` or store host private keys inside Linux.

### Configure `~/.ssh/config` Once

```bash
# Emit the Host *.tendril stanza backed by `tendril sandbox ssh-proxy`
tendril sandbox ssh-config >> ~/.ssh/config
```

That writes a standard OpenSSH `ProxyCommand` entry so any running or hibernated sandbox can be reached by name:

```sshconfig
Host *.tendril
  User root
  ProxyCommand tendril sandbox ssh-proxy %h
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
```

### Everyday OpenSSH Commands

```bash
# 1. Start a sandbox (boots Alpine 3.21 + python3, git, sqlite3, bash, jq, curl)
tendril sandbox start dev --ssh-key ~/.ssh/id_ed25519.pub

# 2. Interactive bash PTY (full TIOCSWINSZ / SIGWINCH resize support)
ssh dev.tendril

# 3. Non-interactive remote exec
ssh dev.tendril "uname -a && python3 --version && git --version"

# 4. Forward a guest HTTP dev server to your laptop's localhost:3000
ssh -L 3000:127.0.0.1:8080 dev.tendril

# 5. Zero-VM SFTP directly onto Chronolog Prolly VFS (/mnt)
#    Works EVEN WHILE THE VM IS HIBERNATED (0% CPU, zero boot wait!)
sftp dev.tendril
```

### Programmatic SSH + Ephemeral Channel Transport

You can also attach `TendrilSshServer` over a raw TCP socket OR over any Chronolog ephemeral P2P/relay transport (`attachSshServerToEphemeralChannel` in `packages/sandbox/src/ssh-proxy.mjs`):

```js
import { TendrilMachine, TendrilSshServer } from './packages/sandbox/src/index.mjs'

const vm = new TendrilMachine({ id: 'dev', app })
await vm.boot()

const ssh = new TendrilSshServer({
  machine: vm,
  authorizedKeys: [myEd25519AuthorizedKeyLine],
})
const { host, port } = await ssh.listen({ host: '127.0.0.1', port: 0 })
console.log(`Connect with: ssh -p ${port} root@${host}`)
```

---

## 2. Zero-VM Fast Paths: Local IDE Mount & Git Tree Export

Linux mounts `/mnt` via standard VirtIO-9P (`9P2000.L`) straight onto Chronolog's Prolly VFS (`chronolog/vfs`). That means your host tools can read and edit the exact same filesystem **at native disk speed**, even when Linux isn't booted.

### Bidirectional Local Directory Mount (VS Code / `rg` / `git`)

```js
import { mountVfsDirectory } from './packages/sandbox/src/index.mjs'

// Materializes Prolly VFS into ./workspace-mount and keeps host <-> Linux 9P in sync
const mount = await mountVfsDirectory({
  app,
  vfsTopic: 'vfs',
  mountDir: './workspace-mount',
  watchLocal: true,
})

// Edit ./workspace-mount/app.py in VS Code or Zed -> committed atomically to chronolog/vfs
// Inside Linux: `cat /mnt/app.py` immediately sees your edit over 9P!

// Clean unmount when done
await mount.close()
```

### Zero-VM Git Tree SHA-1 Snapshot

```js
import { exportVfsGitSnapshot } from './packages/sandbox/src/index.mjs'

// Computes the exact Git tree SHA-1 directly from CAS without booting Linux
const { treeSha, objectCount, treeRoot } = await exportVfsGitSnapshot({ app, vfsTopic: 'vfs' })
console.log({ treeSha, objectCount, treeRoot })
```

---

## 3. Port Exposure, Preview Servers & MCP/LSP Bridges

### Expose Guest TCP Ports on `localhost`

`vm.exposePort()` opens a host TCP listener on `127.0.0.1:<hostPort>` and tunnels each incoming connection over `AF_VSOCK` (CID 3:2000 `tcp-connect`) directly to `127.0.0.1:<guestPort>` inside Alpine:

```bash
# Expose guest port 8000 on host port 8080 at startup
tendril sandbox start web --port 8080:8000

# Or expose a port dynamically on a running sandbox
tendril sandbox ports web expose 8080:8000
tendril sandbox ports web
```

```js
// JavaScript API
await vm.exec('python3 -m http.server 8000 -d /mnt &')
const binding = await vm.exposePort({ guestPort: 8000, hostPort: 8080 })
// Now curl http://127.0.0.1:8080/ reaches the server inside Alpine!
```

### Expose Guest MCP & LSP Servers over `AF_VSOCK`

Run language servers (`pyright-langserver`, `typescript-language-server`, `rust-analyzer`) or guest MCP tools inside the deterministic sandbox and attach their `stdin`/`stdout` directly to host editors or agent harnesses:

```js
const bridge = await vm.openStdioBridge({
  argv: ['python3', '/mnt/my-mcp-server.py'],
  cwd: '/mnt',
})

bridge.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n')
bridge.on('data', chunk => process.stdout.write(chunk))
```

---

## 4. Git for Running Machines: Live `fork()`, `checkpoint()`, `rewind()`

Because CPU state, VirtIO device rings, open 9P file descriptors (`#fids` & `#readSet`), and dirty 64 KiB RAM pages are all serialized into a `1,424 B` `CRVSNP05` descriptor backed by `MerklePageFile` CAS pages:

- **`checkpoint()`** takes an incremental snapshot in milliseconds without copying untouched RAM.
- **`fork()`** clones the **live running VM** in **`~895 ms`** while automatically deriving a fresh 16-byte `vmgenid` (via `deriveForkActivation`) so the child kernel reseeds `/dev/urandom` and TLS nonces diverge cleanly.
- **`rewind()`** restores both guest RAM and VFS state back to an earlier checkpoint root.

```bash
# 1. Checkpoint before a risky schema migration
tendril sandbox checkpoint dev --label before-migrate
# -> { "checkpointRoot": "7b9a..." }

# 2. Fork a live speculative branch (cloned RAM + open FDs + VFS)
tendril sandbox fork dev dev-experiment

# 3. Run destructive test in dev; if it breaks, rewind both RAM & disk
tendril sandbox exec dev "python3 /mnt/migrate.py"
tendril sandbox rewind dev 7b9a...
```

---

## 5. AI Coding-Agent Workflows via MCP (`tendril mcp`)

Tendriller's stdio MCP server (`tools/cli/lib/mcp-stdio.mjs`) registers 6 first-class sandbox tools so any MCP-compatible agent can treat Linux sandboxes like lightweight Git branches:

| MCP Tool | Purpose |
| :--- | :--- |
| `sandbox_list` | List all known sandboxes, their status (`running` / `hibernated`), SSH port, and exposed ports. |
| `sandbox_exec` | Run a structured command over `AF_VSOCK` with `cmd`, `cwd`, and `timeoutMs` — returns `{ exitCode, stdout, stderr }`. |
| `sandbox_fork` | Clone a live running sandbox (RAM + open FDs + VFS + rotated `vmgenid`) into parallel speculative branches. |
| `sandbox_rewind` | Roll a sandbox's memory and VFS back to a prior `checkpointRoot`. |
| `sandbox_ports` | List or dynamically expose guest TCP ports to host `127.0.0.1`. |
| `sandbox_lifecycle` | Perform `checkpoint`, `hibernate`, `wake`, `status`, or `stop`. |

### Recommended Speculative Agent Pattern

1. `sandbox_lifecycle` (`action: "checkpoint"`) right after installing dependencies / passing baseline tests.
2. `sandbox_fork` into 2–4 parallel branches (`fix-a`, `fix-b`, `fix-c`) from the warm VM.
3. Run competing patches + test suites in parallel via `sandbox_exec`.
4. Keep the winning branch (or rewind the main sandbox with `sandbox_rewind` if all attempts failed) and `hibernate` idle sandboxes to zero CPU/RAM.

---

## 6. Zero-Docker OCI Images & `devcontainer.json`

Pull standard `linux/riscv64` multi-layer OCI images directly from Docker Hub or GHCR into Chronolog's content-addressed `MicroNixLayerRegistry` — **no Docker daemon, no root privileges, automatic cross-tendril deduplication**:

```bash
# Pull an upstream linux/riscv64 OCI image directly into CAS layers
tendril sandbox image pull alpine:3.21 --arch riscv64

# Start a sandbox with an OCI image or a repo's .devcontainer/devcontainer.json
tendril sandbox start pydev --image python:3.12-alpine
tendril sandbox start repo --devcontainer ./my-project
```

```js
import { pullOciImage, loadDevContainerConfig } from './packages/sandbox/src/index.mjs'
import { MicroNixLayerRegistry } from './packages/virtio-9p/src/micro-nix.mjs'

const layers = new MicroNixLayerRegistry()
const dc = loadDevContainerConfig('./my-project') // reads image, forwardPorts, remoteEnv, postCreateCommand

const pulled = await pullOciImage({
  imageRef: dc.image ?? 'alpine:3.21',
  cas: app.cas,
  layers,
  arch: 'riscv64',
})
// OCI whiteout markers (.wh.<name> and opaque .wh..wh..opq) are applied automatically!
```

---

## 7. Zero-Secret Security Model (Signing, `SSH_AUTH_SOCK`, Egress Proxy)

Never put private keys or API tokens inside a rewindable VM. Linux-on-Chronolog gives guests three narrow host-mediated escape hatches:

### A. Plan 9 `/chronolog` Control Tree (Zero Custom Kernel Drivers)

Inside Linux, `/mnt/chronolog` exposes synthetic host-enforced control files over 9P:

- **`/chronolog/utc`** (read-only) — Trusted external UTC wall clock (`<epochSec> <iso>\n`) for TLS cert validation and `date`.
- **`/chronolog/intent`** (read-only) — Current `{ logId, intentId, stateRoot }`.
- **`/chronolog/secrets/sign`** (write/read RPC) — Requests a host ML-DSA-65 signature over a payload, enforced by `$admission`. The private key never enters guest RAM.
- **`/chronolog/effects/submit`** (write/read RPC) — Asks for an outside effect: `{ "destination": …, "payload": …, "requestId"?: … }`. The `fx` topic records the intention, and the device running the machine releases it, as a member holding the effects capability (`administrator` by default), through Chronolog's sealed `effects` program once it is final, answering `{ ok, kind: "released", effectId, releaseId }`. Destinations are fixed when effects are bound (`bindGuestEffects(app, { destinations })` in `packages/os-runtime/src/effects.mjs`); any other is refused (`fx:release_refused`). The same request (same `requestId`, or same bytes) is one effect, released once. A machine without bound effects answers `EFFECTS_NOT_BOUND`.
- **`/chronolog/proc/spawn`** (write/read RPC) — Requests spawning a child Chronolog topic/process.
- **`/chronolog/log/query`** (write/read RPC) — Runs a read-only query against any topic of the machine's log (`{ "topic": "vfs", "query": … }`). Staged file writes are flushed first, so the guest reads its own writes.
- **`/chronolog/db/query`**, **`/chronolog/db/exec`**, **`/chronolog/db/sql`** (write/read RPC) — The log's SQL database; see [section 10](#10-a-replicated-sql-database-inside-linux-chronolog-sql).
- **`/chronolog/ipc/push`**, **`take`**, **`done`** (write/read RPC) — The log's queues (`{ "queue": "work", "data": … }`); see [section 11](#11-machines-the-log-shares-shared-and-local-packagesvm).
- **`/chronolog/ipc/send`**, **`/chronolog/ipc/recv`** (write/read RPC) — Live channels (`{ "channel": "ops", "data": …, "to"?: deviceKey }`); `recv` answers what arrived since the last `recv` and never waits.
- **`/chronolog/vm/request`**, **`/chronolog/vm/result`** (write/read RPC) — Ask a shared machine to run a command (`{ "name": "build", "argv": [...] }` → `{ operationId }`), then poll for `{ status: "done", exitCode, stdout, stderr }`.

Each RPC file is a conversation per open file: write one JSON request (the kernel may split it into several 9P writes), then read the answer, which starts wherever your first read starts — offset 0 after a seek, or right after the request for a shell's `exec 3<>file`. A request that is written and closed unread still runs. Errors answer `{ "ok": false, "code": …, "error": … }`.

Inside the Alpine image, the preinstalled `chronolog` command (a static binary, ~90 ms a call even emulated) and `chronolog` Python module wrap these paths:

```bash
# Inside Linux guest:
chronolog utc
chronolog sign "release-v1.0.0"
chronolog query vfs '{"query":"stat","arguments":{"path":"/"}}'
chronolog who
chronolog vm build make test          # on the shared machine `build`, as you
chronolog queue push work '{"file":"a.txt"}'; chronolog queue take work
chronolog send ops '{"deploy":"done"}'; chronolog recv ops --follow
```

### B. Filtered `SSH_AUTH_SOCK` Over `AF_VSOCK`

`chronolog-execd` listens on `/run/chronolog-ssh-agent.sock` (exported automatically as `SSH_AUTH_SOCK`) and relays OpenSSH agent requests over `AF_VSOCK` to Host CID 2 port `2022` (`FilteredSshAgentProxy`):

```js
import { FilteredSshAgentProxy, TendrilMachine } from './packages/sandbox/src/index.mjs'

const sshAgent = new FilteredSshAgentProxy({
  keys: [{ comment: 'deploy-key', publicKey: pubBytes, sign: signFn }],
  authorizeSign: ({ fingerprint, comment }) => comment === 'deploy-key',
})

const vm = new TendrilMachine({ id: 'ci-box', app, sshAgent })
```

Now `git push` inside Alpine signs commits/handshakes using host keys subject to your policy, while private keys never touch guest memory.

### C. Capability-Gated `HostEgressProxy` (Wire-Level Secret Injection)

```js
import { HostEgressProxy } from './packages/sandbox/src/index.mjs'

const proxy = new HostEgressProxy({
  allowDomains: ['api.github.com', '*.pypi.org'],
  secrets: { github_pat: process.env.GITHUB_TOKEN },
  authorizeEgress: ({ host, method }) => host !== 'api.github.com' || method === 'GET',
})
const { port } = await proxy.start()
```

Inside the guest, send a placeholder header:

```bash
HTTP_PROXY=http://127.0.0.1:$PORT \
  curl -H "Authorization: Bearer chronolog-secret://github_pat" http://api.github.com/user
```

`HostEgressProxy` enforces the domain/method policy and substitutes the real token **on the wire outside the VM**.

---

## 8. Scale-to-Zero Hibernation & Auto-Wake

Idle sandboxes don't have to burn CPU or memory:

- While idle at the shell prompt, `TendrilMachine` parks on RISC-V `WFI` at **0% host CPU**.
- Calling `vm.hibernate()` (or setting `--idle-hibernate <ms>`) flushes any staged 9P writes, commits a `CRVSNP05` + `MerklePageFile` CAS checkpoint, and terminates the runner process (**0% CPU, 0 bytes VM RAM**).
- The next `vm.exec()`, `ssh`, `exposePort` HTTP request, or Chronolog `$hooks`/`$schedules` wake signal transparently restores the checkpoint in **`~615 ms`** and serves the request.
- Meanwhile, **Zero-VM SFTP** and **`mountVfsDirectory`** continue working directly against Prolly VFS without even waking Linux!

---

## 9. Multiplayer Live Handoff (`LockstepWindowSession`)

`packages/web-desktop/src/lockstep-session.mjs` supports two ephemeral tiers:

- **`tier: 'ephemeral-local'`** — Private local shell/window that never leaves your device.
- **`tier: 'ephemeral-shared'`** — Shared P2P/relayed session in either `mode: 'lockstep-compute'` (default: **257 bytes** total wire traffic across peers running the exact same `183 KiB` deterministic WASM kernel locally, verified by periodic `ramDigest`/`ramRoot` lockstep checks) or `mode: 'framebuffer'` (lightweight damage-rect scanout for thin spectators).

### Live Handoff API

```js
// Human watching an AI agent in shared lockstep mode:
// 1. Take interactive control (enforced by $admission authorizeTakeOver hook)
await session.takeOver({ actor: 'did:chronolog:alice' })

// 2. Or split off your own private local copy without affecting the shared session
const privateCopy = session.forkToPrivate({ actor: 'did:chronolog:alice' })
```

In Tendriller, the prepackaged page bundle (`chronologOsPage` in `packages/web-desktop/src/tendriller-page.mjs`) wires this together with the IndexedDB-backed Web Worker (`wasm-worker.mjs`), ANSI terminal, WebGPU/2D scanout canvas, Prolly VFS sidebar, and live Git tree SHA-1 inspector — running cleanly with `crossOriginIsolated: false` (no COOP/COEP headers required).

---

## 10. A Replicated SQL Database Inside Linux (`chronolog sql`)

Every sandbox log carries a `db` topic next to `vfs`: SQLite (Chronolog's `chronolog/sql` module, Merkle-paged `chronolog-db`) where **each committed transaction is a signed Chronolog operation**. Inside Linux it is one command away, and because it lives in the log it is versioned, replicated to peers, forked with `fork()` and rewound with `rewind()` together with the machine.

### From the shell

```bash
chronolog sql 'CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, done INT DEFAULT 0)'
chronolog sql 'INSERT INTO tasks (id, title) VALUES (?, ?)' t1 'boot linux'
chronolog sql 'SELECT id, title, done FROM tasks WHERE done = ?' 0
# id  title       done
# --  ----------  ----
# t1  boot linux     0

chronolog sql --json 'SELECT * FROM tasks' | jq -r '.[].title'   # also --jsonl --csv --tsv --line
chronolog sql < migration.sql        # a script on stdin commits as ONE transaction
chronolog sql -n 'DELETE FROM tasks' # --dry-run: check a write without committing it
chronolog sql .tables                # and .schema [TABLE]
chronolog sql                        # interactive shell: statements end with ';', .help, history
```

- Reads (`SELECT`, `WITH`, `VALUES`, `EXPLAIN`) print rows; anything else commits. `?` placeholders take the arguments after the SQL; numbers are sent as numbers (except ones with leading zeros such as `007`).
- A write that would fail (a constraint, a missing table, a syntax error) is **dry-run first**, so it exits 1 with SQLite's message and code (`Error: UNIQUE constraint failed: tasks.id [sql:constraint_unique]`) and leaves nothing in the log.
- `-d NAME` uses another database of the log, `db/NAME`, when the log binds one.
- SQL can read the rest of the log: `chronolog_topic('vfs')` is a topic's state as JSON, `chronolog_topic_query('vfs', '{"query":"stat","arguments":{"path":"/"}}')` runs a topic's query, and the `chronolog_topics` table lists every topic (`topic`, `last_op_id`, `state_json`). Inside a write they read the log as of that operation, on every replica.
- A read costs about 90 ms from a guest shell and a write about 200 ms (half of it the host signing and settling the operation), so a loop of single-row writes is better as one script on stdin: one transaction, one operation.

### From Python

`import chronolog` works for every user, with no dependencies:

```python
import chronolog

chronolog.execute("INSERT INTO tasks (id, title) VALUES (?, ?)", "t2", "write python")
for task in chronolog.sql("SELECT id, title FROM tasks WHERE done = ?", 0):   # rows as dicts
    print(task["id"], task["title"])
open_count = chronolog.sql_value("SELECT COUNT(*) FROM tasks")
task = chronolog.sql_one("SELECT * FROM tasks WHERE id = ?", "t1")             # dict or None

# Several statements, one signed operation, guarded against concurrent changes:
with chronolog.transaction() as tx:
    tx.require("SELECT done = 0 FROM tasks WHERE id = ?", "t1", code="already_done")  # checked first
    tx.execute("UPDATE tasks SET done = 1 WHERE id = ?", "t1")
    tx.execute("INSERT INTO events (task, what) VALUES (?, 'done')", "t1")
    tx.ensure("SELECT COUNT(*) <= 100 FROM tasks WHERE done = 0", code="too_many_open")  # checked after

try:
    chronolog.execute("INSERT INTO tasks (id, title) VALUES ('t1', 'dup')")
except chronolog.ChronologError as e:
    print(e.code, e.message)   # sql:constraint_unique UNIQUE constraint failed: tasks.id
```

Guards (`require` / `ensure`) run inside the transaction on every replica, so a write based on a state another peer changed in the meantime is rejected everywhere with your `code`, not applied twice.

### From the host

The same database is available to host code, and both sides see each other's writes immediately:

```js
import { sqlExec, sqlQuery, sqlRun } from './packages/os-runtime/src/db.mjs'

await sqlExec(app, { statements: [{ sql: 'INSERT INTO tasks (id, title) VALUES (?, ?)', params: ['h1', 'from the host'] }] })
const { columns, rows } = await sqlQuery(app, { sql: 'SELECT * FROM tasks' })
```

`TendrilMachine` (and the 9P bridge) take `db: { topic: 'db', access: 'readwrite' | 'readonly' | 'off' }` to limit what the guest may do. Writes are signed by the sandbox's identity whichever guest user makes them. Sandboxes created before SQL topics existed get their `db` topic bound the next time `openDurableOsSession` opens them.

---

## 11. Machines the Log Shares: Shared and Local (`packages/vm`)

Every machine of a log mounts the same drive (the `vfs` topic at `/mnt`), the same SQL database, the same queues, channels and services, and gives each member their own account (named after them, keyed by their account id, so one account across their devices). What differs is where the machine lives:

| | Shared machine | Local machine |
|---|---|---|
| Where it lives | `vm/<name>` topic: its image and sessions are on the log | One device |
| Runs | Only for a command; every replica folds it | Whenever its device runs it |
| Who uses it | Every member, as their own account, in log order | Its device's user (others via SSH/desktops) |
| Checked by | Anyone who runs a command instead of taking its attestation | Nobody |

### Shared machines

```js
import { createMachine, runOnMachine } from './packages/vm/src/machines.mjs'

const base = await machine.checkpoint()                                   // any booted machine's checkpoint
await createMachine(app, { name: 'build', checkpointRoot: base.checkpointRoot })

const r = await runOnMachine(app, { name: 'build', cmd: 'grep -r TODO /mnt/src' })   // { operationId, result: { exitCode, stdout, stderr, user } }
await runOnMachine(app, { name: 'build', cmd: 'make -j4', session: 'ci' })           // continues the session's memory
```

Inside a command the log is there too: `chronolog query TOPIC JSON` and `chronolog sql 'SELECT ...'` read it as the command's own fact sees it, and a command that declares a SQL topic writes it in the same fact as everything else it did:

```js
await runOnMachine(app, { name: 'build', cmd: 'make report && chronolog sql "INSERT INTO runs VALUES (?, ?)" "$(git rev-parse HEAD)" ok', writes: ['db'] })
```

(From a shell in a live machine: `chronolog vm build --write db make report ...`.) A write to a topic the command did not declare fails in the guest (`vm:undeclared_write`), and a read of a topic after the command wrote it is refused (it would not see the write yet: the writes apply when the command does). What a command read is part of its attestation, so another member's insert into a table the command never read leaves it valid, and one into a table it read means replicas run it again. Signing, effects, live channels and other machines stay a live machine's: a shared machine's command answers them with `chronolog:not_in_a_run`.

A shared machine is a durable reducer. A command is one fact: the `run` operation, the drive writes it made, and the submitter's attestation of the run. Every replica folds the command. A replica that trusts the submitter takes the attested output while the files the run read are unchanged. Otherwise it runs the command itself against the state as ordered, so a stale attestation costs a recomputation and never fails the command. By default a command runs on the machine's image, not on what earlier commands left in memory, so commands that read different files never conflict. A command that continues a computation names a `session`. A device's derive policy (`LogApplicationSession.open({ derive })`) says whom it believes. It is `execute`, `trust` or `claims-only`; with `attest: true` it also publishes attestations of what it runs for others. Inside any machine: `chronolog vm build make test`. See [ARCHITECTURE](ARCHITECTURE.md#shared-machines-as-reducers-chronologderive-packagesvmsrcmachine-host).

### Queues and channels

```js
import { ChannelInbox, queueDone, queuePush, queueTake } from './packages/vm/src/ipc.mjs'

await queuePush(app, 'work', { file: 'a.txt' })
const item = await queueTake(app, 'work')     // { seq, data, author } or null; exactly one taker gets it
await queueDone(app, 'work', item.seq)         // untaken items return after their lease (5 min)

const inbox = new ChannelInbox(app)
inbox.listen('ops'); await inbox.send('ops', { deploy: 'done' }); inbox.read('ops').messages
```

Queues are `queue/<name>` topics on the log; channels are `ipc/<name>` live signals, never stored. A machine's channel messages wait on its device until the guest reads them, so `chronolog recv` never blocks the machine.

### Services

A port a live machine serves can be offered to the log's members by name, and reached from any of their devices and machines:

```sh
# in alice's machine
python3 -m http.server 8000 &
chronolog serve web 8000 "alice's notebook"
# in any machine of the log
chronolog services                       # web  8000  alice  alice's notebook
chronolog connect web 3000 &             # 127.0.0.1:3000 reaches it
printf 'GET / HTTP/1.0\r\n\r\n' | chronolog connect web -
```

```js
import { connectService, listServices, offerService } from './packages/vm/src/services.mjs'

await offerService(app, { name: 'web', port: 8000, machine })            // a guest port of a live machine
const { port } = await connectService(app, { name: 'web' })              // a loopback port on this device
```

The listing is on the log (the `services` topic); the bytes are not. They travel as the log's live signals, relayed by its service, sealed on a private log, addressed to the one device at the other end, with numbered chunks (a missing one resets the connection) and a window of 16 unacknowledged 12 KiB chunks per connection. Expect tens of KiB/s through the relay: services suit APIs, notebooks, dashboards and terminals, not bulk transfer (use the drive). A shared machine has no services: it runs only while a command does.

### The drive and accounts

A shared machine is one computer with many users. Each person is one Linux user on every device: the user belongs to their account (a member's devices and a signed-in guest share it), and the topic numbers users in log order, so `alice` is uid 1001 in every run, session and replica.

```js
import { claimMachineAccount, createMachine } from './packages/vm/src/machines.mjs'

await createMachine(app, { name: 'commons', checkpointRoot, owners: null, claimedAccounts: true })
await claimMachineAccount(app, { name: 'commons', user: 'ada' })   // { user: 'ada', uid: 1001 }; refused if taken
```

A command's machine has its own user in `/etc/passwd`; everyone else is answered one lookup at a time (`chronolog nscd`, which musl asks for users it does not find), so a command depends only on the users it looked up (`ls -l` of a home, `id bob`): someone taking a new user never sends unrelated commands to be run again. Caches go to `/tmp/.cache-<user>` (`XDG_CACHE_HOME`, `PIP_CACHE_DIR`, `npm_config_cache`, `YARN_CACHE_FOLDER`, `GOCACHE`, `PYTHONPYCACHEPREFIX`), never to the drive: a cache in a home would be copied to every replica, and make a command depend on what another left there. Pass `env` to override.

Without `claimedAccounts`, a signer's first command takes a user named after `command.name` (`runOnMachine({ accountName })`; `ada2` when `ada` is taken). With it, only `claimMachineAccount` makes one. `owners: [{ account } | { key }]` limits who may use the machine at all.

Homes live on the drive: `/home/<user>` in the guest is `/mnt/home/<user>`, so files there outlive the run and every user sees every home. The shared machine's drive reports each home as its user's (directories `0755`, files as stored), so Linux refuses a write into someone else's home. `/home` and the rest of the drive are root's. Outside the homes the log's writer role decides who may write, so every user may read and write every file: the drive reports write permission to all (directories `0777`, files `0666`; executable bits and read-only layers are kept).

