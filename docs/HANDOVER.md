# Handover: shared Linux machines as reducers, the Tendriller commons, and what comes next

Written 2026-12-10. It covers chronolog-os, Chronolog and Tendriller (the commons template). Read
it all before changing anything. The rules in section 1 come from the user and are not open to
negotiation.

## 1. Rules from the user

- **Linux never runs outside a reducer.** In Chronolog and chronolog-os there is exactly one way to
  run Linux: a derivation that a log fact asks for. The vm topic's `boot` makes an image, and `run`
  runs one command. Don't add workers that hold a VM, daemons, PTYs, SSH, desktop streaming or
  "live machines". Earlier sessions kept reintroducing these, so the user had them all deleted.
- **"Live machine" means the experience of one**: ephemeral reducer runs, either local (never
  published) or shared with others over the log-backed machine state. It never means a
  long-running VM.
- **No agent systems.** Nothing runs on anyone's behalf between operations: no always-on agent
  hosting VMs or shells, and no keystrokes forwarded to a server. The browser that submits a
  command runs it and attests it.
- **No parallel or bolt-on mechanisms.** Extend or refactor the real engine and API. Don't add a
  second one beside it. Breaking changes are welcome, because nothing is publicly launched. Don't
  write backward-compatibility code.
- **Git integration means reducer integration.** Git inside a run should work the way
  `chronolog sql` does there.
- **Do the work yourself.** Don't delegate to subagents unless asked.
- **Committing and pushing:**
  - chronolog-os and Chronolog (`/home/werg/chronolog`): commit on main and push without asking.
  - Tendriller: **pushing needs the user's approval.** Commit on a branch and merge into local main.
    Never `git reset` local main past merges, because other sessions' commits sit there too (it is
    ahead 47 and behind 19 of origin). The Tendriller session "d9" asked: don't push it yourself,
    don't rewrite the branch, commit on top and tell it.
- **Tooling pitfalls:**
  - Use `~/.cargo/bin` cargo for wasm builds (`PATH=$HOME/.cargo/bin:$PATH`), not `/usr/bin/cargo`.
  - Never run `pkill -f`. It matches too broadly and kills other sessions.
  - Some files under `artifacts/linux` are root-owned. The aarch64 initramfs is one.

## 2. Where things stand

| Repo | Head | State |
|---|---|---|
| chronolog-os (`/home/werg/chronolog-os`) | `c27d057` on main | pushed |
| Chronolog (`/home/werg/chronolog`) | `f82657fb` on main | pushed |
| Tendriller worktree (`/home/werg/tendriller-worktrees/linux-desktop-lobby`) | `7a98b692` on `feat/linux-commons` | not pushed |
| Tendriller (`/home/werg/tendriller`) | local main `d8168015` | not pushed |

chronolog-os vendors Chronolog `f82657fb` (`vendor/chronolog`, `scripts/chronolog-pin.mjs`).
Tendriller pins the same version (`npm run bump:chronolog -- --from-local /home/werg/chronolog --prune`).

Unpushed commons merges on Tendriller local main, which d9 needs to know about (d9 was not
reachable): `0bc0dd3f`, `856df1b8`, `ec90e45e`, `e4780c36` and `d8168015`.

The other active chronolog-os session is `chronolog-os-74`, reachable with SendMessage. It owns:
- the 9P answer offsets;
- the 4 KiB page format (`c27d057` / `f82657fb`, done);
- `chronolog nscd`, the user lookups (done, and needs the Dec 10 initramfs).

### Recent commits

- **Chronolog** (both pushed):
  - `b1371066`: `LogSubmission.attest`, so a submitter's claim travels in its own fact. It defaults
    to the session's `derive.attest`.
  - `48e3708f`: `chronolog:machine` `open({ boot })` boots a fresh machine from a boot bundle
    (`cm_boot`). `machine-bridge.ts` takes `bootRoot`. Combining `boot` with a snapshot or ramRoot
    throws `MACHINE_BOOT_WITH_STATE`.
- **chronolog-os:**
  - `dffd764`: images come from a derivation. See `machines.mjs` (`linuxBootBundle`,
    `putBootBundle`, `createMachine`, `bootMachine`), `machine-host/run.mjs` (`bootMachine`:
    steps until `CHRONOLOG_ALPINE_READY`, then pings execd) and `machine-host/entry.mjs`
    (`bootImage`). The `vm-topic.mjs` `boot` command is admin-only, and `riscv-core/ts/boot.mjs`
    packs the bundle.
  - `bccd32b`: deletes every non-reducer runner:
    - packages: sandbox, virtio-9p, web-desktop;
    - os-runtime `index.mjs` and `policy.mjs`;
    - riscv-core `ts/index.mjs`, `ram-merkle.mjs` and the native `main.rs` binary;
    - vm `services.mjs` and `ipc.mjs`;
    - the control files a run could only refuse;
    - the guest CLI's live-only commands;
    - the desktop image variant;
    - 40 tests.

    The README, GUIDE and ARCHITECTURE were rewritten for the reducer-only model.
  - `c27d057` (by chronolog-os-74): RAM and device snapshots are 4 KiB page files. This is
    breaking, so existing images must be booted again.
- **Tendriller:**
  - `6528e594`: the commons drops the live machine. `setup.mjs` uses `createMachine` (the reducer
    boot). `COMMONS.md` was rewritten.
  - `7a98b692`: pins Chronolog `f82657fb`.

### Tests

- chronolog-os:
  - `node --test tests/*.test.mjs` passes: 39 unit tests, plus `vm-derive` and
    `machine-host-sandbox` (both need `artifacts/linux`).
    - `vm-derive`: boot in a derivation takes about 11 s, an attested run about 1.5 s.
    - `machine-host-sandbox`: boots through the derivation, then runs twice. It also runs with
      every RAM page faulted in on demand, and that run's output, reads and usage are identical.
  - Cargo check of `packages/riscv-core` is clean.
  - The riscv64 initramfs was rebuilt on Dec 10 (`npm run build:alpine:riscv64`). Older ones lack
    nscd, and `ls -l /home` then shows uids.
- Tendriller: `scripts/test/log-page.test.mjs` passes 29 of 31. The two Home-template failures
  happen because the worktree has no `@tendriller/kit` copy, which is environmental and predates
  this work. For browser testing, see the memory note `tendriller-local-browser-testing.md`.

## 3. How a shared machine works (as built)

- **State.** `vm/<name>` is a topic in the drive's domain (`os`, drive `vfs`). Its state holds:
  - the image, a `chronolog-machine/v1` checkpoint: device snapshot, RAM page tree, 9P fids,
    orphans and locks, next vsock port;
  - sessions;
  - `accounts` (principal → `{user, uid}`, uids from 1001 in log order);
  - the last 32 results.
- **Commands.** The commands are:
  - `boot` (admin only): `{bundle, ramSize, profile}`;
  - `run`: `{cmd|argv, stdin, cwd, env, session, writes, requires, maxCycles}`;
  - `account`: claim a user;
  - `promote` and `image`: admin only;
  - ending a session: owner only, `vm:not_your_session`.
- **A run is one fact.** The `run` part asks `chronolog:derive` for the output. The descriptor is
  the canonical emulator reactor plus the device-host package, and the derivation runs against
  the drive as the fold finds it. `vfs` (and each declared `db` topic) `applyFrom` parts apply the
  staged writes in the same fact, all or none.
- **Trust.** The submitter executes and attests in the fact (`authorCommand({attest:true})`). In
  Tendriller, `pageDerive('submitters')` is `trust`, any signer, threshold 1, `attest: true`.
  Others take the claim while its read set holds, or run the command themselves. A stale read means
  a re-run, never a failure.
- **Inside the guest.** `/mnt` is the drive. `/chronolog/log/query` and `/chronolog/db/{query,sql,exec}`
  are answered inside the derivation (`machine-host/log-port.mjs`): reads are recorded in the
  claim, writes are staged, and only declared topics may be written (`vm:undeclared_write`,
  `vm:read_after_write`). There are no other control files.
- **Users.** A run sees only its own user in `/etc/passwd` (`USERS_SCRIPT`). Other users come from
  `chronolog nscd` through `/chronolog/users/{name,uid}/<key>`, which is recorded as reads. Homes
  are `/mnt/home/<user>`, and the 9P server reports each home as its user's.
- **Identity.** `signerPrincipal(tx) = guestPrincipal(tx.account ?? tx.author)` (`vm-topic.mjs`).
  The topic's `accounts` table is the only identity table.

## 4. Outstanding work, in priority order

### 4.1 Refactor Chronolog's ephemeral and branch API (proposed; waiting on the user's go-ahead)

The user wants the "live" experience: ephemeral runs, local or shared, over log-backed state. They
also said "our api may need to be refactored to make it good" and "let's not introduce parallel /
bolt-on stuff". Chronolog has overlapping mechanisms today:

1. **`LogSession.fork(options)`** (`packages/peer-session/src/session-forks.ts`,
   `log-session.ts:10481`; `ForkScope`, `ForkLifetime = 'in-memory'|'local'|'ephemeral'|'persistent'`,
   `ForkBaseCut`, `following`). It clones the real `DomainFoldEngine` with the log's bindings, has
   cherry-picking, and can make child logs others join. **This is the one to keep.**
2. **`LogApplicationSession.simulate()`** (`log-application.ts:1057`, which calls
   `LogSession.simulateCommand`, about `log-session.ts:9118`). It clones the engine and folds one
   submission, keeping nothing.
3. **The bolt-on:**
   - `EphemeralTopicEngine` (`packages/kernel/src/ephemeral.ts`);
   - `createLiveRuntime` / `session.live()` (`packages/peer-session/src/live-runtime.ts`);
   - `FramedChannel` (PTY, pipe, framebuffer and gpu-surface kinds);
   - `PersistenceTier = 'persistent'|'ephemeral-shared'|'ephemeral-local'` (`kernel/src/contracts.ts:25`).

   It is a second fold engine with hand-written JS `DomainProgram`s and a home-made authority
   oracle. Its context has no derivations (no `derive` or `query`, and `foldHeads` is
   `UNKNOWN_FOLD_HEADS`). Nothing uses it outside Chronolog's tests. Tendriller has it only inside
   an untracked build bundle (`server/public/_tendril/home-bundle`).
4. **`forkSql` / `LogSqlBranch`** (`log-application.ts:1089`, `log-sql-branch.ts`): a SQL-only
   branch type.

The proposal shown to the user:
- Delete (3).
- Make the fork the one primitive, surfaced as `app.branch({ domain, shared? })` with the app's
  own API (`submit`, `query`, `subscribe`, `simulate`).
  - It follows the log, rebasing as the log moves.
  - It uses the real bindings, derivations and claim policy.
  - Local means an in-memory fork. Shared means a fork child log that the participants join.
  - Moving work back onto the log is the existing cherry-pick, which keeps the claim.
- Rebuild `simulate()` as a one-shot in-memory branch, and `forkSql` as a branch of a SQL topic.

An ephemeral machine run then becomes
`branch.submit({updates:[{topic:'vm/commons', command:'run', input}]})`, with the drive and SQL
writes staying in the branch.

Check before you build:
- Does `following` actually rebase, and what happens on conflict?
- Is a child log cheap enough for a short shared session, or does "shared" need a lighter fork
  lifetime?
- Do derivations (`chronolog:derive`, `applyFrom`) work unchanged in a forked engine?
- Is a forked engine's derive policy the session's, so the submitter executes and attests?

Then build the commons terminal on top. Each line typed is a `run` on a local branch, or on a
shared branch in your session. It should feel live at about 1 to 2 s per command. Update
`COMMONS.md`'s "The live experience" section: it still says the mechanism is "still to find".

### 4.2 Git reducer integration (the user's main goal for code that runs in VM reducers)

The plan, also in Tendriller `docs/design/COMMONS.md` § Git:

1. **Chronolog: `chronolog/source` `applyFrom`.** `packages/materializer/src/std/programs/source.mjs`
   is a Git repository on the log, with exact commit objects, refs and per-branch `$publications`
   policies; branches can be personal. Add an `applyFrom` part that applies staged source writes
   (objects and ref updates) from another topic's state in the same fact, the way `chronolog/sql`'s
   `applyFrom` works (Chronolog `7fe531db`). Check the ref compare-and-swap and branch-policy rules
   inside it.
2. **chronolog-os: source control files in the machine host.** Add `/chronolog/source/*` alongside
   `db/*` in `packages/vm/src/machine-host/log-port.mjs`, with `CONTROL_FILES` and the server
   synthetic files in `server.mjs`.
   - Listing refs and fetching objects are reads of `chronolog/source` as the fact sees it,
     recorded with digests the way `#ask` records them.
   - A push stages writes under `writes: ['source']`, which `vm-topic.mjs` keeps in `staged` for
     the fact. `runOnMachine({writes})` already passes declared topics through.
   - Object bytes go to CAS. Find out how a derivation can put CAS nodes; the output already
     carries content.
3. **Guest:** add a `git-remote-chronolog` helper in the image. Prefer Rust in
   `packages/linux-image/chronolog-cli`: the static musl binary has about 90 ms start-up, against
   1 to 5 s for Python. It speaks the remote-helper protocol (`list`, `fetch`, `push`) over those
   files. Add it to `build-alpine-rootfs.sh` and rebuild the initramfs.
4. **Per-user branches:** when a home is claimed (`vfs claimHome` with `vm account` in one fact),
   also create a personal branch `<user>` (`branch-policy --kind personal --owner-account`).
   Pushing to your branch rebuilds your published view of the page's UI
   (`docs/design/SOURCE_REMOTE_AND_BRANCH_VIEWS.md`, `git-remote-tendril` in
   `tools/cli/lib/source-git.mjs`). An administrator merges into the default branch.
5. **`run` names a branch to check out:** for example, a run input `{ source: { branch } }` that
   makes the tree available.
6. **Tests:** write them in the style of `tests/vm-derive.test.mjs`. Clone, commit and push in a
   run, then check that the source topic's refs moved in the same fact, that a replica taking the
   claim agrees, and that a concurrent ref change forces a re-run.

### 4.3 Commons end to end in a browser (Tendriller)

Not yet run in a browser since the reducer-boot rewrite.
- `templates/commons/setup.mjs` needs a chronolog-os checkout (`TENDRIL_SANDBOX_ROOT`) with built
  `artifacts/linux` and the reactor (`npm run build:riscv`). Boot takes about 10 to 25 s at page
  creation.
- Check that a tab's first `run` restores the image by faulting pages from the log's content
  store, and measure it.
- Next step: a published, prebuilt boot bundle that page creation imports, so hosted creation needs
  no chronolog-os checkout. This replaces the paused "prebuilt machine pack".
- The commons page keeps:
  - the "my session" mode (`run {session: <your user>}`);
  - hooks (`/system/hooks/<event>`: `home-claimed` runs in the claim's fact, and `wall-post`
    is a follow-up write `hook-<post id>`);
  - claiming a home;
  - recognizing owners from `h.owner`.

### 4.4 Smaller items

- `artifacts/linux` still has outputs for deleted code. Ask before removing them:
  - `.golden-cache` (the old sandbox's golden snapshots);
  - `alpine-riscv64-desktop-initramfs.cpio`.
- The aarch64 initramfs is old and root-owned. Rebuild it with `npm run build:alpine:arm64` and
  check `linuxBootBundle({arch:'arm64'})` through the boot derivation. No test covers arm64 boot
  in a derivation yet.
- `riscv-core`'s Rust crate still has the native JIT feature (`jit`, cranelift). Nothing outside
  `cargo test` uses it now that the native binary is gone. Consider removing it, or keep it only if
  the crate's tests need it.
- `docs/WASM_*.md` are design notes for native Wasm jobs (`packages/wasm-jobs`, no Linux). Only
  their stale links were fixed.
- `packages/linux-image/src/chronolog.py` (`import chronolog`) may still reference removed control
  files (signing, effects, queues). Trim it to `sql`/`query`, like the CLI.
- `chronolog-execd.py` still sets up an SSH-agent socket proxy over vsock, which nothing serves
  now. Trim it.
- `vm-topic.mjs` `RESULTS_KEPT = 32` is the shared transcript. Session ownership and admin rules
  are covered by `tests/vm-topic-access.test.mjs`.

## 5. Pointers

- chronolog-os docs: `README.md`, `docs/GUIDE.md`, `docs/ARCHITECTURE.md` §4 (shared machines as
  reducers).
- Tendriller: `docs/design/COMMONS.md`, `docs/tutorial/templates/commons/*`, and
  `session/log-page.mjs` (`pageDerive`).
- Chronolog machine code:
  - `packages/materializer/src/machine-bridge.ts` (reactor host, `cm_boot`, resumable faults);
  - `quickjs-sandbox.ts` (`machineOpen`);
  - `machine-derivation.ts` (the `riscv-linux-v1` profile).
- Memory notes for this project live in `/home/werg/.claude/projects/-home-werg-chronolog-os/memory/`:
  `reducer-only-linux.md`, `no-agent-systems.md`, `machine-reducers-work.md`,
  `chronolog-os-artifacts.md`, `tendriller-local-browser-testing.md` and `guest-cli-perf.md`.
