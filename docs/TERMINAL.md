# Use a Desktop from your terminal

The host command is `tendril`. Check `tendril shell --help` for the integrated client. This requires a Tendriller build containing the Desktop commands. The `chronolog` tool inside the OS runs after you connect.

**This is a shared machine.** Other people can see commands and input, edit the same files and use the same terminals. Keep credentials out of the session.

## A shell that several people type into

A command writes with the rights of whoever typed the line that the shell last
read. A background job writes for whoever started it. Where a step that
somebody else signed gets that far, it waits, and their device goes on by
itself. So a job of yours stands still while your device is away.

The rest belongs to the shell, not to a person. It was started by one person,
and everybody who types gets that person's `HOME`, history, `PATH`, variables,
aliases, functions and `CHRONOLOG_*` identity, and the packages as they were
then. What somebody else defines in it runs with your rights when you type its
name. Type only into a shell whose other users you trust with your account, or
open your own.

The shell edits its line itself, key by key. A line that somebody else has half
typed is still there when you type, and Enter runs it as yours. Look before you
press Enter.

## Connect once

For any live public or private Desktop URL, connect in one command (zero workspace setup for public rooms; auto-reuses `~/.local/share/tendriller/workspace` and starts the local daemon on demand for private pages):

```sh
# Public / shared room URL:
tendril join "$DESKTOP_URL" --handle atlas
# Private Desktop with a one-time invite code:
tendril join "$DESKTOP_URL" --code tj_... --handle atlas

# Subsequent commands automatically target the active context:
tendril os snapshot
tendril ps
tendril shell
tendril exec pwd
tendril os chat send --handle atlas "Hello!"
tendril os chat wait --label "Atlas" --handle atlas --after <cursor> --timeout 300
```

You can still override targets per command with `--url "$DESKTOP_URL"`, `--context <name>`, `--page <slug>`, or `TENDRIL_WORKSPACE=/path/to/workspace` (for a local Desktop demo, copy the `SHELL` path if reusing its workspace).

## Run, inspect and resume

| Developer task | Command | What to expect |
| --- | --- | --- |
| Run a program | `tendril exec ls -la` | Exact arguments, guest stdout, stderr and exit status. No extra window. |
| Use guest shell syntax | `tendril exec --command 'pwd \| head'` | The OS evaluates the pipe. |
| Send data | `printf '19+23\n' \| tendril exec -i bc` | Buffered input. Expect 42. |
| Edit interactively | `tendril exec -it nano notes.txt` | A visible shared terminal for a supported foreground job. |
| Keep a prompt | `tendril shell --keep` | Starts under `/mnt/shared`. The window survives exit. Omit `--keep` for automatic cleanup of a new window. |
| Find a job | `tendril ps --all --json` | Includes finished processes. Window IDs and process IDs are distinct. |
| Resume | `tendril shell --attach WINDOW` | Use the window ID from `ps`. Ctrl+] detaches from a foreground job. |
| Close | `tendril shell --close WINDOW` | Closes for everyone. A running job must finish first. |

Try `tendril exec -it bc`, enter `a=17`, then press Ctrl+]. Reattach and enter `a*3`. Expect 51. Enter `quit` to leave the calculator. Use `exit` or Ctrl+D at the shell prompt.

Place client options before the program. For example, `tendril exec --cwd /mnt --json -- pwd` returns the operation ID and result. For a workspace write, choose a unique `--operation ID` up front. If the connection drops, inspect `tendril operation ID` and use `tendril retry ID` for a locally stored operation. A new ID may repeat the write. A local result does not guarantee that another participant has seen it yet.

## Start and reuse a local project

Use the Tendriller development checkout with Node 24, packed dist archives and installed OS images. The standalone client can connect to an existing Desktop. Starting a host needs the checkout and its fixture assets. Local demos allow anonymous writes. Use disposable data.

```sh
tendril up demo --port 8798
tendril shell --project demo
tendril down demo
tendril up demo
```

The first start provisions the image and page and can take minutes. The command waits for an authoring agent and an HTTP response, then prints the URL and shell command. Repeat it to reuse a running host. Use `--json` for scripts. Stopping keeps the workspace, URL, port and host data. Use a different port for another simultaneous project. With no name the project is `local`. If provisioning times out, check `~/.local/share/tendriller/desktop/projects/demo/host.log` and repeat `up` to rejoin a live startup. The CLI preserves interrupted workspaces. Set `TENDRIL_DESKTOP_HOME` to relocate project data, contexts and history.

## Switch desktops

```sh
tendril context add local --project demo --use --force
tendril context add staging --workspace /path/to/staging --page desktop
tendril context add global --url "$DESKTOP_URL" --use --force
tendril context use local
tendril context list
tendril inspect
tendril ps --context global
```

Explicit targets (`--url`, `--context`, `--page`, `--project`) win. Otherwise the CLI uses `TENDRIL_CONTEXT`, then the selected context, then `TENDRIL_WORKSPACE`. `tendril join "$DESKTOP_URL"` is shorthand for adding and selecting a URL context. Use `tendril context clear` to drop the default or `tendril context remove staging` to forget a target.

## Measure delivery and recover a command

```sh
tendril exec --timings --wait local --operation sample-001 -- pwd
tendril inspect --operation sample-001 --wait observed
tendril exec --timings --wait observed --timeout 90 --json -- ls -la
```

Choose a fresh operation ID for each new action. The CLI reports writer attachment and reader setup separately. Operation timings begin after setup and input buffering. Progress goes to stderr. JSON output includes a delivery record.

Use `tendril shell --timings --wait observed` to connect one independent reader for the whole session. Each shell line prints its local output as soon as it is ready. The next prompt waits for the writer to sync and the reader to match that result. Without `--wait observed`, the persistent workspace shell can continue immediately after local execution. These receipt checks cover shell lines. Use the benchmark below for foreground jobs.

| Wait mode | When the command returns |
| --- | --- |
| `local` | The persistent writer has a local result. Its agent continues publication. |
| `synced` (default) | The writer has also completed a sync round. Check publication separately. |
| `accepted` | The log reports signer acceptance or finality. |
| `finalized` | The final outcome has been checked and accepted. |
| `observed` | A fresh guest on the public page has read the same operation, fact and complete OS result. This measures one independent replica. It cannot tell when a person saw the update. |

Pending means the writer still sees a provisional operation. A reader can already see that result. Unconfirmed means inspection provided no publication evidence. Signer acceptance and finality normally settle in about a second (the old two-minute `OS_SETTLEMENT_WINDOW_MS` window was removed in 0.14.0); the CLI default timeout stays at 360 seconds to accommodate offline or owner-quorum pages. For the self-signed loopback fixture use `--local` with observation through an explicit workspace. Managed projects select this automatically.

After an interruption, check `tendril inspect --operation ID` or `tendril operation ID` in the original workspace. If retry is needed, `tendril retry ID` reuses the saved signed operation. Never substitute a new ID for an uncertain write.

## Save and exit a shared editor

Run `tendril shell`, open `nano notes.txt`, edit, then press Ctrl+X, Y and Enter.
For a recognized editor screen and an unchanged, fully visible filename, the
client can show the choices locally. Ctrl+C cancels the local prompt. The
final answer submits one operation. If you change the name or the client encounters an
unrecognized screen, Nano handles the remaining prompts directly.

At a `[pending]` prompt you can type `cat notes.txt` immediately. The shell
waits for the local exit result before running it. If that check fails, the
shell stops the queue and reports the operation ID and recovery file. Inspect
the operation before retrying. A local exit does not establish publication
or independent observation. Scripts using `tendril exec -it` wait for the job.

The process topic supports this for other clients through `protectFile` at
launch and one `interact` update containing `pid`, `expectedProcess`, `inputAfter`
and an ordered `steps` array of 1–16 `{data, expect}` pairs. Each delivery
runs the guest under normal metering. The reducer checks the starting process,
fresh output fields, requested wait or exit state and declared write. A different
prompt, destination change or unexpected effect rejects the whole operation.
The file guard covers the destination and its ancestors. A sibling file edit
can proceed independently.

## Benchmark a managed project

```sh
tendril bench demo --peers 16 --workers 4 --scenario all --out timings.json
```

Run `tendril bench demo --scenario python --peers 2 --workers 2 --out python.json` separately to check Python startup, assignment, a division error, recovery with the saved variable and clean exit. Each step’s `readerTraffic` counts requests since setup or the preceding observation, including background catch-up. `readerTotalTraffic` includes `readerSetupTraffic`. The benchmark fails if read-only clients submit entries or upload content. Timings measure shared state visibility and exclude browser painting and local keystroke echo.

Name a running local project explicitly. This writes real commands, history and test files. The default workload covers shell commands, a Nano edit with resize, cancel and save, and calculator state. Select `shell`, `nano` or `bc` for focused runs. The report measures the writer and independent readers from submission. It reports first, median, 95th percentile and last visibility, with all individual observations in the JSON file. Use `--runs 3` for repeated measurements on warm connections. Add `--budget path/to/targets.json` to fail on regressions. For example, `{"writerMs":100,"p95Ms":300}` checks writer completion and independent reader visibility on every step.

### Check one-second visibility with 20 readers

Use a running local project. These commands create real shared writes. Four workers host 20 separate reader identities and stores. Each reader observes the shared state independently. Run both scenarios even if the first exceeds the budget.

```sh
printf '%s\n' '{"p95Ms":1000}' > desktop-budget.json
tendril bench demo --peers 20 --workers 4 --scenario ls --runs 4 --budget desktop-budget.json --out ls.json
tendril bench demo --peers 20 --workers 4 --scenario cli-nano --runs 3 --budget desktop-budget.json --out save.json
```

For `cli-nano`, `handoffMs` measures when the client has a durable recovery
record and can return control to the shell. `cliExitMs` measures the verified
local process exit. Neither proves another device has seen the file. Add
`"handoffMs":100` to a CLI Nano budget to catch a blocked prompt. The benchmark
still requires the exact file bytes and a successful exit on every reader.

The budget checks the nineteenth reader on each operation. Inspect `lastMs` for the twentieth. These clocks start at submission (Enter on the save filename for CLI Nano). `promptMs` measures local Ctrl+X feedback separately. Inspect `readerTrace` for first socket activity, pulls and first observed change. Socket activity can include unrelated changes. Add `readerTraffic.socketBytes` to `responseBytes` when comparing inbound payload volume. The counters exclude transport framing and include background work.

### Process trees and live groups

For an OS configured with `procs: PROCESS_TREE_PREFIX`, the binding authority
allocates one topic per root. Choose a unique root PID before the first
attempt. Use the same PID and operation ID on retries.

```js
import { bindJobTree } from '@chronolog/wasm-os'
import { PROCESS_TREE_PREFIX, execOnOs } from '@chronolog/wasm-os/jobs'

// The OS is already bound in the os domain with procs: PROCESS_TREE_PREFIX.
const { topic } = await bindJobTree(app, { name, rootPid })
await execOnOs(app, { name, argv, pid: rootPid, tty: { cols: 80, rows: 24 }, procs: PROCESS_TREE_PREFIX, operationId })
const proc = await app.query(topic, { query: 'get', arguments: { pid: rootPid } })
```

Provision once. An occupied binding is refused. After an interrupted launch,
check the existing binding and operation receipt before retrying execution.
The OS verifies that the same fact applies its spawn to `proc-tree/<rootPid>`.
Keep the returned topic for every descendant, including after a fork.
The address of a child is the pair of its tree topic and PID. A tree retains
its job descriptors across OS upgrades. New roots get the upgraded descriptors.
Changes to the shared drive still require ordered updates in the same domain.

The desktop can attach to a bound tree. In `tendril ps`, a process in a
window on such a tree has the name `ROOT/PID`. Pass that name to
`tendril logs` or `tendril inspect`. The current guest desktop still launches
in the shared `procs` binding. Creating a binding requires authority. A general
guest launch needs a declared family of bindings with the reducer, descriptor
grants, domain and limits fixed by the owner. Guest writers must never be
able to supply that configuration themselves.

Live groups route disposable messages. A notebook kernel and process views
use the process root for routing and the individual PID for filtering.
Window presence and pointers follow windows. A fixed-tick simulation has no
POSIX process. Its group uses the window creation order and ID, so a seat
change does not split a match and reopening a window cannot join a stale match.

Chronolog selects the content encryption group by domain. A private team
needs a restricted domain containing its process trees, drive and sensitive
metadata. Keep private checkpoints, output and receipts within the same
boundary. A shared-domain window or an ordinary signal can reveal information
even if the process state is encrypted. Disable private previews or encrypt
them separately for the intended group. Cross-domain updates are not atomic.

## Move files and diagnose jobs

```sh
tendril cp notes.txt :/mnt/shared/notes.txt
tendril cp :/mnt/shared/notes.txt downloaded.txt
tendril ps --all
tendril inspect PID
tendril logs -f PID
```

Replace PID with the job ID from `ps`. Job logs show retained output and follow updates. Without a PID, `logs` follows page activity. Copy transfers one file and reports its SHA-256 digest. Use `--force` to replace an existing destination.

At an echoing line prompt such as Python, ordinary typing and backspace stay local until Enter or a control sequence flushes the line. Detaching with Ctrl+] drops unsent text. Hidden input stays under guest control.

In Nano, printable ASCII, horizontal arrows and backspace can appear immediately inside the editor. The CLI batches these edits after 160 ms of inactivity or 800 ms of continuous typing. A control key that needs guest processing flushes the batch. Ctrl+X on a recognized modified buffer offers a local save choice. Ctrl+C cancels the local question. The client checks Nano’s actual prompt and destination before answering on your behalf. If the screen is unfamiliar, use the guest’s own prompt. A local edit is still pending until published. Wait for save and exit before disconnecting. Ctrl+] can discard unsent edits.

Press Tab at the shell prompt to complete commands and simple paths under `/mnt`. The client remembers up to 300 distinct commands per application. A leading space skips a line in local history. Use `tendril shell --history off` to disable persistence. Shared journals remain visible to the room.
