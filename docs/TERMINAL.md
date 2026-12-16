# Use a Desktop from your terminal

The host command is `tendril`. Check `tendril shell --help` for the integrated client. This requires a Tendriller build containing the Desktop commands. The `chronolog` tool inside the OS runs after you connect.

**This is a shared machine.** Other people can see commands and input, edit the same files and use the same terminals. Keep credentials out of the session.

## Connect once

For the local Desktop demo, copy the line after `SHELL` in the host output. The host already runs an agent. To reuse that workspace across commands, set the path in your current host shell.

```sh
export TENDRIL_WORKSPACE=/path/from/the/host/application
tendril page list
tendril ps
tendril shell
```

In an existing project, run `tendril agent run` from the workspace in a separate terminal if needed. The CLI discovers the workspace from a subdirectory. With multiple pages, select one explicitly, for example `tendril --page desktop shell`.

For a public page, set `DESKTOP_URL` to the full HTTPS page root and run the following as a guest. Permissions depend on the page. A trusted certificate is required. Use the workspace route for the self-signed local demo or an enrolled identity.

```sh
tendril ps --url "$DESKTOP_URL"
tendril shell --url "$DESKTOP_URL"
tendril exec --url "$DESKTOP_URL" pwd
```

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
tendril context add local --project demo
tendril context add staging --workspace /path/to/staging --page desktop
tendril context add global --url "$DESKTOP_URL"
tendril context use local
tendril context list
tendril inspect
tendril ps --context global
```

Explicit targets win. Otherwise the CLI uses `TENDRIL_CONTEXT`, then `TENDRIL_WORKSPACE`, then the selected context. Use `tendril context clear` to drop the default. Use `tendril context remove staging` to forget an inactive target. URL contexts open a fresh guest each time. Use an enrolled workspace to retain identity and recover operations.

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

Pending means the writer still sees a provisional operation. A reader can already see that result. Unconfirmed means inspection provided no publication evidence. Page logs issue no peer retention receipts, so Desktop exec rejects `--wait retained` before submitting. Signer acceptance and finality depend on the page settlement window and can take minutes. Their default timeout is 360 seconds. For the self-signed loopback fixture use `--local` with observation through an explicit workspace. Managed projects select this automatically.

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
launch and ordered `interact` updates in one signed operation. Each delivery
runs the guest under normal metering. The reducer checks the starting process,
fresh output fields, requested wait or exit state and declared write. A write
requires the matching drive's `applyFrom` immediately afterward. A different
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

The budget checks the nineteenth reader on each operation. Inspect `lastMs` for the twentieth. These clocks start at submission (Enter on the save filename for CLI Nano). `promptMs` measures local Ctrl+X feedback separately. Inspect `readerTrace` for first socket activity, pulls and first observed change. Socket activity can include unrelated changes. Add `readerTraffic.socketBytes` to `responseBytes` when comparing inbound payload volume. The counters exclude transport framing and include background work.

### Process-tree concurrency proposal

The desktop currently binds one `procs` reducer containing a map keyed by PID. The kernel can overlap eligible facts on distinct topics. Splitting the map alone would leave derivation execution and multi-topic saves ordered.

A useful boundary is a root process and its descendants. Assign the topic once at root creation from the stable root operation ID. Keep the topic in the terminal binding so reopening, attaching, resizing and sending input use the same address. Keep child creation, wait, signal order, process incarnations and pipes inside that tree. Use a shared directory only for lookup and lifecycle changes. A keystroke must not update a global directory.

Keep the topics in the same OS domain. Cross-tree messages and writes into the VFS need ordered, atomic updates. The VFS must verify the source binding, operation ID and staged output before applying effects. A caller-selected topic name alone conveys no authority. The executable step can run ahead only when its input snapshot, read dependencies, evidence and effects are isolated. Validate the PID incarnation, input predecessor, process root, permissions, directory lookups and file versions at commitment. Discard invalid work and run against the current prefix. Preserve explicit prompt and file conflicts.

Before switching bindings, compare concurrent terminals against ordered replay on independent files, conflicting saves, parent exit, cross-tree signals, shared pipes, cancellation, crash recovery and late delivery. Compare state and RAM roots, outputs, reads, writes, fuel and receipts. Measure both reader latency and discarded work.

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
