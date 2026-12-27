# Guide (`chronolog-os`)

A shared machine is a Linux computer on a log, used by every member as their own Linux user. It
runs only inside derivations: `boot` makes its image, and each `run` is one command in one fact.
See [ARCHITECTURE](ARCHITECTURE.md) for how that fact is folded, attested and checked.

## 1. Make a machine

```js
import { createMachine, linuxBootBundle, runOnMachine } from './packages/vm/src/machines.mjs'

await createMachine(app, { name: 'build' })                                   // riscv64 Alpine from artifacts/linux
await createMachine(app, { name: 'arm', boot: linuxBootBundle({ arch: 'arm64' }) })
```

`createMachine` binds the `vm/<name>` topic in the drive's domain (`os`), then submits `boot`. The
boot bundle is one CAS page file holding the firmware, kernel, initramfs and boot arguments. It boots
in a derivation until `chronolog-execd` answers, and that checkpoint becomes the image. `bootMachine`
remakes the image later and ends every session. Both are an administrator's.

## 2. Run commands

```js
const r = await runOnMachine(app, { name: 'build', cmd: 'grep -r TODO /mnt/src' })
// { operationId, result: { exitCode, stdout, stderr, user } }
await runOnMachine(app, { name: 'build', cmd: 'make -j4', session: 'ci' })    // continues the session's memory
await runOnMachine(app, { name: 'build', argv: ['python3', '-c', 'print(1)'], cwd: '/mnt', env: { K: 'v' } })
```

A command runs on the image by default, not on what earlier commands left in memory. Everything
lasting lives on the drive (`/mnt`, the `vfs` topic), where a command depends only on what it read.
Two commands that read different files never conflict.

A command that continues a computation names a `session`. Its machine after the command stays in the
session, so only commands in the same session depend on each other's memory. A session belongs to
the user who started it (`vm:not_your_session`).

`promote` makes a session's machine the image (after installing packages, say), and `image`
replaces it. Both are an administrator's. A command past its cycle budget (`maxCycles`) is rejected
and changes nothing.

## 3. Users and homes

A shared machine is one computer with many users. Each person is one Linux user on every device.
The user belongs to their account, which a member's devices and a signed-in guest share. The topic
numbers users in log order, so `alice` is uid 1001 in every run, session and replica.

```js
import { claimMachineAccount } from './packages/vm/src/machines.mjs'

await createMachine(app, { name: 'commons', claimedAccounts: true })
await claimMachineAccount(app, { name: 'commons', user: 'ada' })   // { user: 'ada', uid: 1001 }; refused if taken
```

Without `claimedAccounts`, a signer's first command takes a user named after `accountName`; when
`ada` is taken, it gets `ada2`. With `claimedAccounts`, only `claimMachineAccount` makes users.
`owners: [{ account } | { key }]` limits who may use the machine at all; `key` is a key's id (`identity.id`).

A command's machine has its own user in `/etc/passwd`. Every other user is answered one lookup at a
time by `chronolog nscd`, which musl asks for users it does not find. So a command depends only on
the users it looked up (`ls -l` of a home, `id bob`), and a new user never sends unrelated commands
to be run again.

Caches go to `/tmp/.cache-<user>`, never to the drive. This covers `XDG_CACHE_HOME`,
`PIP_CACHE_DIR`, `npm_config_cache`, `YARN_CACHE_FOLDER`, `GOCACHE` and `PYTHONPYCACHEPREFIX`. Pass
`env` to override them.

Homes live on the drive: `/home/<user>` in the guest is `/mnt/home/<user>`. Files there outlive the
run, and every user sees every home. The drive reports each home as its user's (directories `0755`),
so Linux refuses a write into someone else's home. Elsewhere the log's writer role decides, so every
user may read and write every other file.

## 4. The log from inside a command

`chronolog query TOPIC JSON` and `chronolog sql` read the log as the command's own fact sees it.
What a command read is part of its attestation. Another member's insert into a table the command
never read leaves the attestation valid. An insert into a table it read makes replicas run the
command again.

```sh
chronolog query vfs '{"query":"stat","arguments":{"path":"/"}}'
chronolog sql 'SELECT id, title FROM tasks WHERE done = ?' 0
chronolog sql --json 'SELECT * FROM tasks' | jq -r '.[].title'   # also --jsonl --csv --tsv --line
chronolog sql .tables                                            # and .schema [TABLE]
```

A command that declares a SQL topic writes it in the same fact as everything else it did:

```js
await runOnMachine(app, { name: 'build', cmd: 'make report && chronolog sql "INSERT INTO runs VALUES (?, ?)" "$(git rev-parse HEAD)" ok', writes: ['db'] })
```

A write to a topic the command did not declare fails in the guest (`vm:undeclared_write`). A read
of a topic after the command wrote it is refused (`vm:read_after_write`), because the writes apply
only when the command does. `-d NAME` uses the log's `db/NAME` database. In Python, `import
chronolog` reads and writes the same way (`chronolog.sql`, `chronolog.execute`).

SQL can read the rest of the log:

- `chronolog_topic('vfs')` is a topic's state as JSON.
- `chronolog_topic_query('vfs', '{"query":"stat","arguments":{"path":"/"}}')` runs a topic's query.
- The `chronolog_topics` table lists every topic.

A command has no other way out: no signing, effects, network or other machines. Its output depends
only on the image, the command, its time and what it read.

## 5. From the host

Host code reaches the same SQL topics:

```js
import { sqlExec, sqlQuery } from './packages/vm/src/db.mjs'

await sqlExec(app, { statements: [{ sql: 'INSERT INTO tasks (id, title) VALUES (?, ?)', params: ['h1', 'from the host'] }] })
const { columns, rows } = await sqlQuery(app, { sql: 'SELECT * FROM tasks' })
```

A device's derive policy (`LogApplicationSession.open({ derive })`) says whose runs it believes:
`execute`, `trust` or `claims-only`. `attest` says whose runs it
also claims, so that others need not run them: `'own'`, or `'all'` that it executes.
