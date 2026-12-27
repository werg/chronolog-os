# Spec: Bun, large programs, the terminal in browsers, Go and Podman, evidence

Status: 2026-12-27, a plan. Nothing here is built unless the text says so. When a part is built, its description moves into the
document of its subject and leaves this one.

**The aim.** The programs that people and agents use on Linux run in Chronolog OS unmodified and at a bearable speed, and what they
did can be checked by somebody who wasn't there.

| | Part | Comes after | Done when |
|---|---|---|---|
| 1 | [Bun in the image](#1-bun-in-the-image) | Bun's known faults are fixed | Current Claude Code and opencode start from `npm i -g` in the published image |
| 2 | [Large programs](#2-large-programs) | Chronolog 0.11.0 on main | Installing Pi takes less than a minute |
| 3 | [Terminal and network in browsers](#3-terminal-and-network-in-browsers) | an OS release for the Desktop | Every feature has passed in three browsers, with two people |
| 4 | [Go, and the C parts of Podman](#4-go-and-the-c-parts-of-podman) | the kernel calls of 4.2 | An unmodified Go server and `os/exec` run; crun runs a container |
| 5 | [Disputes, agents, evidence](#5-disputes-agents-evidence) | origins and job steps on main | One wrong step in a long job costs its author the bond |

**Beside this plan:** [programs are built for Linux](LINUX_TARGET.md), 64-bit programs included. It begins once Bun's known faults are fixed, and part 4 builds on it.

Parts 1 and 2 decide whether agent programs are usable, so they go first. Part 3 needs a browser more than it needs code and can run
beside them. Part 4 is the largest. The three pieces of part 5 don't depend on each other.

**Rules for all parts**

- A fix goes into the lowest layer that several programs share. A patch to one program is for what only that program does.
- Every replica gets the same result, output and fuel: warm or cold, retained or restored, in one step or in many. A cache may
  save time and never changes an answer or a charge.
- What we don't support is refused with an error that says so. It is never ignored.
- There is one OS image. No part becomes an optional download.
- For each behaviour there is a test of a success and one of the nearest refusal or interruption ([VERIFICATION.md](VERIFICATION.md)).
- Numbers marked *target* are what we aim for. They are not measurements or promises.

---

## 1. Bun in the image

### Where it stands

- Bun 1.5.0 builds with Nix, and GitHub builds it on each change. `bun.wasm` has 127.7 MB.
- In a sample of 390 of Bun's own test files, 9,547 tests passed, 881 failed and 672 were skipped. The sample is older than several fixes.
- Three faults are known: a zstd file that nothing decompresses (cause found, a 32-bit mistake in our port; the fix is being tested),
  and two crashes in `bun build`, with macros and with plugins in JavaScript.
- The first `console.log(1)` took 34.5 s, 30.7 s of it converting the program. The second start in the same host took 59 ms.
  So Bun needs its converted form in the image.
- Weight in the image's compression, measured before the program shrank from 146 to 127.7 MB: program 33.7 MB, form for
  single commands 81.8 MB, form for jobs 50.6 MB. That is 166 MB beside an image of 270.6 MB.

### 1.1 One form instead of two

The form for single commands is the largest piece, and Bun shouldn't need it: a job can do what Bun does. The one difference known is that
`/nix` is only there for single commands, which has to be put right for jobs.

1. `bun` always runs as a job, as `node script.js` does now.
2. By proportion, program and job form then weigh about 74 MB.
3. Find out what still uses Node's form for single commands. If it is only what `js` could serve, that form goes too.

A command that ends within its first step must cost no more log entries as a job than as a single command. Measure that first: if it
does, fix it for all programs before Bun joins.

### 1.2 A smaller program

By part, in MB of linked code: JavaScriptCore 20.6, `bun_sema` 10.3, `bun_runtime` 5.7, `bun_aot` 4.9, lint about 9.5, `bun_format`
3.2; data 19 to 20. In this order, measuring after each:

1. `bun_aot` makes machine code, which can't run here. Leave out what isn't reachable without it.
2. Compile the rarely used parts (lint, format, the React compiler) for size, the interpreter and parser for speed.
3. Rust panics without message formatting, if a crash still names its place well enough to be found.
4. Leave ICU, SQLite and BoringSSL out of the pass that shows the collector the stack (about 1.5 MB). Only code that can never hold a
   JavaScript value may be exempt, so each library needs that reason written down, and the stress test must pass.

*Target:* Bun adds at most 70 MB, and speed in `bun test` and `bun build` drops by no more than 5 %.

### 1.3 Programs compiled with Bun

Claude Code after 2.1.112, opencode, Copilot, Cline and Amp are Linux executables for x86-64 or ARM that carry their JavaScript in a
section of the file. Our Bun can run that JavaScript itself.

- **Linux has a table for this** (`binfmt_misc`): a file's first bytes name the program that starts it. From Chronolog 0.11.0 on
  the kernel starts `#!` scripts itself, and it gets such a table from the OS image. It has one row at first: Linux executables go to a small launcher.
- **The launcher** looks for Bun's section. If it is there, it starts our `bun` with that file, its arguments and environment. If not, it
  starts the WebAssembly build of the same program from the OS's catalogue if there is one (ripgrep, fd, esbuild), at the version it
  has, and says so once. Without one it ends with 126 and says which processor the file is for.
- The table belongs to the image, so all replicas agree on it. A process can't change it.
- Compiled bytecode in the file is ignored, and the source beside it is used. A file with bytecode only is refused by name.
- Native addons and helper programs inside the file are Linux binaries. For each of the five programs, list what it carries and what
  happens without it. ripgrep is in the OS already.

### 1.4 Done when

- The published image has Bun, built by Nix on GitHub, and a second build gives the same bytes.
- These pass in a whole OS: `bun run`, `bun test`, `bun install` of a project with 200 packages or more, `bun build` with a plugin and
  with a macro, `Bun.serve` with a client in the same job, `Bun.spawn` with live output, `bun:sqlite`.
- Claude Code and opencode at their current versions show their first screen after `npm i -g`, take input and run a shell command.
- *Target:* the first `bun -e 1` in a newly opened OS takes at most twice as long as the first `node -e 1`; later ones less than 100 ms.
- The rerun sample has no failure without a named cause. Out by design: `bun:ffi`, machine code, `bun:internal-for-testing`, HTTP/3.
- Refused cases: a Linux program without Bun's section; a truncated section; a compiled program that loads a Linux addon.

---

## 2. Large programs

### Where it stands

Installing `pi-coding-agent` in a whole OS hadn't finished after 600 s. It had used 21 billion operations by then, which is about 14 s of
computing at 1.5 billion a second. **So more than nine tenths of the time isn't the program.** Faster JavaScript won't solve this.

| Measured on 2026-12-27, on an ARM server | |
|---|---|
| `npm init`, `npm i rollup lightningcss`, `npx rollup --version` in one job | 21.2 G operations, 46 steps |
| One step of 1 G operations in it | 1 to 9 s |
| `npm i` of a local package, warm | 4.2 s (was 10.9) |
| Gemini CLI's start, first / with compiled files kept | 24 G / 5.2 G operations |
| Opening an OS whose host stores the image itself | 23 s, of it 3.7 s signatures over whole bodies and 3 s copying |

### 2.1 Say where the time goes

One command runs an install or a start in a whole OS and splits its time into: computing, waiting for the network, reading nodes, writing
nodes, comparing and compressing memory, hashing, signing, converting programs, restarts. The parts must add up to the wall time within
5 %. It extends `npm run bench:os`, uses local copies of the packages, and prints operations, steps, restarts and bytes beside the times.

The work below is ordered by what we know now. The first run of this command may change the order.

### 2.2 The known causes

1. **Lists made again in every run.** Links by path and package listings are worked out anew for each step although the drive's tree is the
   same. Keep them by the hash of the tree they came from, across runs.
2. **Memory saved after every step.** A step that ends only because its share is used up shouldn't compare, compress and store all pages it
   touched. The device that goes on from its own memory needs none of it at once. The log still gets a state that others can go on from,
   at the points where a checkpoint is due. What must stay the same is written in [PROCESS_REDUCERS.md](PROCESS_REDUCERS.md).
3. **Reads one at a time.** The install stopped about 1,600 times for a page and started over 44 times for content that wasn't there. Read
   ahead by directory and by program, and make a missing node a wait and not a new start.
4. **Work on the step's thread.** Hashing, compressing and storing move to workers where the host has them. The order in which results count
   doesn't depend on which worker is ready first.
5. **Thousands of small files.** An install writes each file through several calls and node updates. Collect the writes of a step and build
   each directory once, at its end.
6. **Signatures over whole bodies.** Sign the hash of the content, which the host checks anyway. This changes a message, so it is made in
   Chronolog, with its other hosts.
7. **Compiled files for every program.** `npm i -g` compiles what a start of the program reads, for all packages and not for npm alone.
   A changed file is compiled again, and a file of the cache that doesn't fit its source is ignored.

2, 3 and 6 are changes in Chronolog. They need its tests, its process model where a state changes, and a release.

### 2.3 Done when

| *Target*, on one named machine, with the packages held locally | |
|---|---|
| `npm i -g` of Pi | less than 60 s |
| `npm i -g` of Gemini CLI, Claude Code, opencode | less than 60 s each |
| Second start until the first screen, all four | less than 3 s |
| Wall time against computing time, for an install | at most 3 to 1 |
| Opening an OS whose host stores the image itself | less than 10 s |

The same install on a second replica, and one interrupted halfway and restored, give the same tree, output and fuel. Trust checks and
existing caches stay as they are: no target is reached by dropping one.

---

## 3. Terminal and network in browsers

### Where it stands

The code is in Tendriller's Desktop and passes its tests in Node. **It has never run in a real browser.**

- *Terminal:* mouse and wheel with a key to select text, bracketed paste, focus reports, titles, hyperlinks, the clipboard, notifications,
  whole-frame redraws, Unicode 11 widths, the kitty keyboard.
- *Network:* programs' own requests with a question for each site, and keys that stay on the device, for which a program sees a
  placeholder. This is committed on Tendriller's local main and not deployed. It needs OS 0.18.0 or later.

### 3.1 What is still to be connected

1. The Desktop tells the OS which commands exist when it asks how to run one, so that installed programs run as jobs.
2. The Desktop's process loop lets steps grow with the device's speed, and Ctrl-C ends the running step at once.
3. The terminal runs its shell as a real job, so that `fg`, `bg` and Ctrl-Z do what they do on Linux.
4. Text from an input method (Chinese, Japanese, accents) goes in once, when it is complete.

### 3.2 The run in browsers

A local service with a Desktop page, driven by a script, in Chrome, Firefox and WebKit. Two people are on the page. A real program causes
each feature, not a printed escape sequence. Screenshots of each step are kept with the run.

| Feature | Works | Refused, or left alone |
|---|---|---|
| Mouse, wheel | `htop`-like program and Gemini CLI react; Shift (Option on a Mac) selects | Without mouse mode the page scrolls |
| Paste | A text of 200 lines is one event in Claude Code | A paste that contains the end mark doesn't end early |
| Focus | The program hears of it | The second person's focus isn't sent |
| Title | The window shows it | Control characters and overlong titles are cleaned |
| Hyperlink | Opens after a click; the host is named where the text differs | `javascript:` and lookalike hosts |
| Clipboard | A write after the person allows it | A read, always; a write in the second person's browser |
| Notification | Appears once | A flood is merged; a replay shows none |
| Redraw | Pi redraws without flicker | An unfinished frame doesn't freeze the window |
| Characters | Emoji and wide characters align; input method; 24-bit color | |
| Scrollback | The conversation stays above the input line after a full-screen program | |
| Keyboard | Shift+Enter in a program that asks for the kitty protocol | Browser shortcuts still work |
| Network | "Once" and "always" for a site; an answer arrives in pieces | "No" gives the program an error at once; a redirect to another site asks again |
| Keys | A key reaches only its own site | The value is nowhere in the log, the drive, or the second browser |
| Owner leaves | The request ends as "uncertain", and the program sees a broken connection | Nobody repeats a request that may have changed something |

The search for the key's value covers the whole log and store, also in encoded forms (base64, URL, JSON). It is the most important test
of this part.

### 3.3 A conversation with a model

First against a recorded server for each agent program: a streamed answer, a tool call that changes a file, a second round, Ctrl-C during an
answer. Then once with a real key, which the owner of that key enters. WebSocket isn't supported; if one of the programs needs it, it
gets its own design.

### 3.4 Done when

The table passes in all three browsers, on a phone's screen for typing, scrolling and the questions, and the script runs with Tendriller's other
browser tests. Pushing Tendriller's main deploys it, so that is a separate decision.

---

## 4. Go, and the C parts of Podman

### Where it stands

Only investigated. **Everything in this part is compiled to WebAssembly from its source.** Today's Go programs (`wasip1`) run here with the same
output as elsewhere, but can't start processes, and their network is a pretence. What we found:

- **Pointers of 4 bytes come with Go 1.28** (`wasip1/wasm32`; its first release candidate is out). Go had 8-byte pointers on WebAssembly before, which
  didn't fit C compiled to WebAssembly. What is still missing for Go programs with C parts is the connection between the two (4.5).
- A real port needs threads. With one, `cmd.Output()` hangs as soon as the child fills a pipe.
- Of the 160 Linux calls that Go's library can reach, 56 are there, 21 partly, 19 planned and 64 missing. Go manages without many of those. Counted in
  Go 1.27.5; count again in 1.28.
- Widely used packages such as `x/sys/unix` have one file for each processor and none for `linux` on WebAssembly. The toolchain has to bring them.

### 4.1 First: what does Podman need?

Podman's own build says that it "does not work" without cgo "except in some very specific cases", and only its remote client is built that way. It uses C
for SQLite, among others. List every package in it that needs C, and which of them its build can leave out. That is reading only, and it gives the order
for 4.5. *The result goes into this section.*

### 4.2 Kernel calls

For programs without a C library: `eventfd`, `signalfd`, `epoll`, `O_PATH`, and a `/proc` made from the kernel's own state. The parts are written in Rust
and compared with Linux in random plays, but not connected to the kernel yet. Two additions for Go:

- Waiting on a futex takes the expected value. Otherwise a wake-up between the comparison and the wait is lost and the program hangs.
- A connection that breaks says so (`ECONNRESET`), and doesn't look like a normal end.

They come in one round with Chronolog's kernel changes. Bun's own `epoll` is deleted then. Each call is tested against Linux with the same program, across
a stop and restore, and on a second replica.

### 4.3 The Go port: `GOOS=linux GOARCH=wasm32`

- **Processor:** Go 1.28's `wasm32`, as it is. We add the system, not the processor.
- **Calls:** one table from Linux's call numbers to our kernel. Structures are laid out as in our own C headers, so that Go and C parts agree on them.
- **Threads:** real kernel threads, `GOMAXPROCS=1`. A loop without calls can't be interrupted, as in all of Go's WebAssembly; document it.
- **Processes:** `posix_spawn` where Go's request allows it, `fork` for the rest.
- **HTTP to other hosts** goes through `/dev/http` at Go's transport, so the person is asked as for any program. Loopback stays sockets.
- Size, estimated from the sources of 1.27.5: about 1,500 lines in Go, 1,500 to 2,500 for the table, and 8,000 copied ones. Threads and signals carry the risk.

*Done when,* unmodified:

1. A program that uses `os/exec` with 10 MB of output, a timeout that kills the child, and a missing program.
2. An HTTP server and client over loopback in one job, 100 requests at once, and a refused connection.
3. `gh`, `esbuild` and TypeScript 7 build from source and do real work.
4. Go's own tests of `runtime`, `os`, `os/exec`, `net`, `net/http` and `syscall`, each failure with its cause.

### 4.4 `go build` in the OS

The Go compiler and linker run as programs of the OS, with the build cache on the drive and modules from the proxy, checked against Go's checksum database. *Done
when* `go build` of `gh` in the sandbox gives the same bytes as the same toolchain outside.

### 4.5 Go programs with C parts (cgo)

Go 1.28 has no cgo for WebAssembly. Its linker writes only finished programs and can't take in C objects. We don't have to change that, because the OS can
already load libraries into a running program, as Node.js does with addons and Python with extensions:

- The C parts of a Go program become one library, built with the sandbox's clang and sharing the Go program's memory and function table.
- `cgo` writes the glue for it. A call into C is a call of an imported function, on a C stack of its own. A callback goes through the function table.
- Memory has one owner. Go's heap and the C library's `malloc` both ask it for more.
- A callback from C into Go must not pause the goroutine in the middle of C code, since Go unwinds its stack to pause. It runs on the thread that called, as on Linux.

Three trials, in this order, before anything larger: a call with a structure, a callback, and `go-sqlite3` with its own tests. *Done when* `go-sqlite3` passes them,
and an unmodified program that uses it builds with `CGO_ENABLED=1`.

**No emulator.** Programs with source are compiled: Codex and other Rust tools too. What was compiled with Bun runs in our Bun (1.3). A program that
exists only as a finished Linux executable doesn't run, and says so.

### 4.6 The C parts

In this order, each built from its unpatched source first: SQLite, glib, json-c, libcap, conmon, crun. The number of source patches each one needs is part of the
result, since it shows how close the OS is to Linux.

What a process sees of the files (binds, read-only, private `/tmp`, a new root) is enforced by the runtime, not the C library. That table is written and waits for its
calls. Bubblewrap is the first user, since it needs the least and Codex and Claude Code use it for their own sandboxes.

*Done when:*

- `bwrap` with a read-only bind and a private `/tmp` runs a program that reads the file, can't write it, and can't see anything else, also by raw calls.
- `crun create`, `state`, `start`, `kill`, `delete` work on a bundle, with the same result on a second replica.
- `podman --version` and `podman info` run, or 4.1 names exactly what stands in the way.

**Not part of this:** seccomp filters (refused, since there are no Linux calls to filter), cgroup limits, several users, bridges and port maps, container images
made for other processors, a service that imitates Podman's.

---

## 5. Disputes, agents, evidence

This continues [VERIFIABLE_COMPUTING.md](VERIFIABLE_COMPUTING.md), §4 to §6. Origins of files and records of single job steps are written and tested. They go onto main with Chronolog
0.11.0, and 5.1 builds on them.

### 5.1 A contract for disputes over long jobs

Somebody ran a job of many steps for somebody else and says what came of it. Nobody runs it again unless they doubt it, and then one step settles it.

**What can be claimed.** A *closed job*: its first step is known to whoever ordered it, and nothing comes in from outside afterwards. Each step starts from the
state and drive that the step before left, and all else in its record equals the first step's. Without this rule a cheater could hand one step another file, and each step
would still be right by itself. Jobs that take input from a log come later.

**The contract**, in chronolog-ledger on the proved base `dispute`:

| | Who | What |
|---|---|---|
| Post | the one who ran it | `{start, count, steps, outcome}` and a bond. `steps` is the root over all steps' records, `outcome` the last one's |
| Ask | anybody, for a fee | names one step, within `askMs` |
| Answer | the checkers named in the contract | run that step and note whether it is right, within `answerMs` |
| Strike | anybody | a step was found wrong, or nobody answered: the claim falls, the bond goes to the one who asked, less the checkers' fee |
| Stand | anybody | the time is over and no question is open: payments may rely on it |

- A checker notes "right" only if the step's record is right, it follows from the step before by the rule above, the first step is `start`, and the last one ended the job with
  `outcome`.
- **Withheld data.** Whoever doubts needs the records. They may ask for the list of all steps (64 bytes each), which the poster must show. The content of one step goes to the
  checkers, who note nothing if they didn't get it. Then the claim falls.
- **No machine has to stay on.** Checkers are members' devices. `answerMs` has to be long enough for them to come by, and a payment that can't wait that long shouldn't use this.
- Needed from Chronolog: the function "this drive after these writes", taken from the drive's own reducer, so that both sides compute the same.

*Done when* a job of 10,000 steps with one wrong step in the middle is found by comparing, asked about, struck, and its bond paid out, with one step run by the checkers. Refused: a question
after its time, a note by somebody who isn't named, a step with a changed input, a second question about the same step. The contract's laws are proved over its source, as for the other
contracts: no money is made or lost, and a claim with an open question never stands.

### 5.2 Limits for agents

An agent acts under an account of its own. Its owner sets what the account may do, and **every device refuses what goes beyond it before it counts**. A promise by the agent's machine isn't
part of it.

There today: accounts, permissions of a process (paths, topics, fuel), a policy for the whole OS, and the ledger's rights with limits per day. Missing is one place where the owner says all of it for one
account. That row holds:

| Limit | |
|---|---|
| Files | paths it may write; paths its runs may read |
| Topics and commands | which it may write to, which programs it may start or install |
| Computing | fuel for a run and for a period |
| Network | sites and methods, number and size of requests in a period |
| Money | only named here; the ledger's right enforces it |
| Time | when it ends |
| Passing on | whether it may give a helper a part of its limits, never more than it has |

- The reducer checks it in the same place as today's permissions, and a refusal names the limit. An OS policy, a process permission and this row can each only narrow the others.
- **Beyond the limit** the agent leaves a request, and a person approves that one action with their own key. This uses the requests that programs have for payments.
- **Stopping:** the owner's change counts from its place in the log. Running processes of the account end at their next step.
- **Two devices at once:** both may stay below the limit alone and exceed it together. The log's order decides, and the later action is refused everywhere.
- **Periods** use the ledger's rule for time, since a device can set its own clock. There is no second rule.
- **What it can't do:** a member's device can read what the page's log shows it, and can use its own network. Limits on reading and on sites bind the runs that count, not the
  machine. Whoever must not see something mustn't be a member of that log. The Desktop says so where the limits are set.

*Done when* each limit has an accepted action just below it and a refused one just above, on two replicas; a helper can't get more than its giver; a stop ends a running job; and the Desktop has one
window for an agent's limits, its use of them, and the stop button.

### 5.3 Evidence from outside

**One rule for all kinds:** evidence is checked by a program in the OS, and that check is a run with a record. The program holds the manufacturer's or signer's root keys, so its hash says whom
it trusts. Others can run the check again, and the ledger's checkers can note its result. There is no new format for signed statements, and the old signature methods stay out of the ledger.

The Desktop names what the evidence rests on and never shows one kind as another: *run again*, *proved*, *signed by the source*, *hardware*, *fetched by a member*.

**Secure hardware**

1. A verifier for AWS Nitro first, since I expect its document to be the simplest (to be confirmed from AWS's documentation), then Intel TDX and AMD SEV-SNP, whose manufacturers also publish
   lists of outdated versions. Those lists are inputs of the run, with their date.
2. A quote only says which image ran. So the image has to be one that anybody can build: our program runner as a Nix output, whose measurement is computed from the build.
3. The quote binds the program, the hash of its input, the hash of its output, and a value chosen by whoever ordered the run.

Refused: a changed output, another image, a debug enclave, an outdated version, a certificate that had expired at the log's time, an old quote used again.

**Web servers.** An HTTPS session proves to the one who fetched it what the server said, and to nobody else. So, in this order:

1. **Answers the source signs itself:** npm's and PyPI's package signatures, the Nix cache, signed Git tags, signed e-mail. The strongest kind, and it needs only a verifier.
2. **Fetched inside secure hardware:** the connection ends in the measured image, and the quote binds address, time and answer. This follows from the above.
3. **A second member takes part in the session** (as TLSNotary does it), so that neither can invent an answer alone. First an evaluation: whether it works between two browsers, its cost for each kilobyte,
   and what the two could do together.

An answer that only a member's device fetched stays what it is today: a receipt that says who fetched it.

*Done when* the OS checks npm's signature of an installed package and a real Nitro quote made for a run of our image, and refuses each case above, with the same result on a second replica.

---

## Open decisions

| | When | Recommendation |
|---|---|---|
| Renting a machine with secure hardware for 5.3 | when the verifier passes with published samples | ask then, with the price |
| Deploying Tendriller with the network questions (3) | when 3.2 has passed | deploy |
| Go before or after 5 | after part 2 | 5.1 and 5.2 first, since they are smaller and their base is written |

## What could prove this plan wrong

- **Bun as a job only** costs more than a single command in log entries. Then the form for single commands has to shrink instead.
- **The nine tenths in part 2** were taken from one unfinished install. 2.1 has to confirm them before anything is rebuilt.
- **Compiled programs** may carry only bytecode, or need an addon that exists for Linux alone. Then 1.3 helps fewer of the five than expected.
- **Go 1.28's `wasm32` is new.** Its release may bring changes, and nobody has run it with threads. 4.3's first test program shows early whether that holds.
- **Callbacks in cgo** are the least certain point of part 4. The second trial in 4.5 decides it.
