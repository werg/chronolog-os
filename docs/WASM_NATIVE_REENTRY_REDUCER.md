# Signed resumption of native Linux checkpoints

The [source-built gate](../experiments/linux-reentry/kernel-reentry-reducer.mjs)
connects two [Linux reentry fixtures](WASM_NATIVE_REENTRY.md) to Chronolog's
`wasm-continuation-v1` profile. Each Linux fixture requires two consecutive
transitions in one signed command from a specific local checkpoint. The [older Linux reducer](WASM_LINUX_REDUCER.md)
keeps its own descriptor, ABI, compiler, and three-step boot replay.

| Fixture | Where execution resumes | What must survive |
| --- | --- | --- |
| Signal | First recorded frontier with SIGALRM and SIGUSR1 active | Both live signal callbacks and the interrupted user loop |
| Exec | Immediately after the replacement executable is installed | The old generation's active frames and the new generation's image and control stack |

## Choosing the predecessor

The qualification driver boots a separate Linux instance using the audited
programs and work meter. It repeats the original paid-poll schedule without
loading any saved image. For exec it continues past the nested signals to the
first installed replacement. The complete snapshot digest at that point must
match the saved checkpoint and the [page test](WASM_NATIVE_CHECKPOINT_PAGES.md).
The retained machine computes both expected successors independently.

This boot replay establishes the test's trust anchor. It does not change the
normal log checkpoint policy. The [adapter](../experiments/linux-reentry/kernel-reentry-adapter.mjs)
requires an already accepted digest from local policy. A new process incarnation
starts with sequence zero at this cut. The public seed links the checkpoint
pages and the authority record. Each local runner checks the exact registered
descriptor and the whole request before reading pages. An alternate seed
containing the same machine bytes but different authority fails this check.

## A bounded signed prefix

The binding owner calls `installReentry` with one accepted checkpoint and a
transition limit from 1 to 8. The default is one. The descriptor commits the
log, topic, anchor, interval, limit and completion policy. For a longer run,
`planReentry(installed, table, signal)` executes the first N−1 steps through
`ContinuationChain` to discover the exact requests. Planning stops at guest termination. It authors no facts. A
failed or cancelled plan returns no binding. A caller can repeat the work in
a fresh process from the same accepted seed.

A writer submits `resume({ predecessor, through })`. The optional `through`
is an absolute sequence number. Omitting it requests one step. The
[topic](../experiments/linux-reentry/kernel-reentry-topic.mjs) checks the
current cut and rejects stale, skipped and out-of-range requests. The client
cannot supply an image, input tape, work allowance or clock. A signed
`cancel({ predecessor })` at the current cut prevents later adoption on this
binding and preserves the previous machine state. It produces no completion.

Every replica executes each requested edge through its own derivation table.
Only the first edge may use the installed seed. A later edge requires a step
the table executed under this definition. The runner excludes alternate
seeds even at a matching nonzero sequence. It restores admitted pages and
stores a complete successor after each interval. A guest trap interrupts
execution. A terminated machine cannot advance again. The source-built lanes
use a soft allowance of 3,072 and a hard limit of one billion fuel units per
step. The guest clock uses its saved read counter and virtual waits.

A log checkpoint can fall between signed commands. Set the local
`derive.maxContinuationReplaySteps` to the number of predecessors the
reader may have to reconstruct, at most seven for this adapter. Its default
is zero. Recovery checks each missing step back to the admitted seed or an
already executed step. A reader can trust the application checkpoint while
independently checking guest execution.

The [proof](../experiments/linux-reentry/kernel-reentry-proof.mjs) compares
each stored image digest against the retained machine. A fresh chain must
match every signed output and read-set root, including interior edges. A
further reader starts from empty storage with a policy that trusts the signer.
It must execute every edge and store the identical linked step records.
The [shared image fixture](../tests/native-lifetimes.test.mjs) signs seven
transitions, including two replacements and the last task's exit. Its small
Asyncify programs exercise the host ABI separately from the Linux builds.

## Optional completion receipt

With `notifyCompletion: true`, adopting the last authorized step creates
one intention for that prefix. Completion means reaching the authorized work
limit or terminating earlier. At the limit the guest may still be runnable. The intention identifies the log,
definition, predecessor, sequence and state root. Partial runs, stale
commands and cancellation create no intention. The guest never releases
anything directly.

After binding the planned topic, call
`bindReentryReceipts(app, binding, { domain, destinations })` to configure
the read-only [receipt projection](../experiments/linux-reentry/kernel-reentry-receipt.mjs)
and Chronolog's sealed effects program. The projection reads the adopted
state without invoking the guest. It refuses a receipt copied from another
log. An administrator must request release to an allowed destination and
wait for finality. The regression uses a transactional test sink. A lost
reply followed by a device restart recovers the stored receipt without
committing a second result. External services need their own durable
deduplication or reconciliation contract.

This profile covers fixed schedules. Live network input, arbitrary loaders,
durable discovery of runnable tasks and a production clock policy remain open.

## Reproduction

Run the fast regressions with `npm run test:native-checkpoints`.
It exercises the same signed code path with a small Asyncify module. For actual
Linux, run both preceding source and page qualification steps in the
[reentry workflow](../.github/workflows/linux-wasm-reentry.yml). Keep their
work directory and the frozen compiler checkout, then use the following command
for the signal lane. For exec set `FIXTURE=exec` and `CUT=installedImage`.

```sh
FIXTURE=signal
CUT=nestedSignals
node --max-old-space-size=3072 --expose-gc experiments/linux-reentry/kernel-reentry-reducer.mjs \
  --fixture "$FIXTURE" --work "$REENTRY_WORK" \
  --binaryen "$CHRONOLOG_SOURCE/node_modules/binaryen/index.js" \
  --compiler "$CHRONOLOG_SOURCE/tools/prototypes/compile-native-wasm-continuation.ts" \
  --chronolog "$CHRONOLOG_SOURCE" \
  --checkpoint "$REENTRY_WORK/${FIXTURE}-reentry-${CUT}-checkpoint.json"
```

Each successful run writes `<fixture>-reentry-reducer-result.json` with the
implementation digests, retained digests and signed roots for every step. A new log identity
changes log-bound references between runs. Compare the predecessor and
successor image digests across runs and the signed and replayed roots within
each run.

Run the three stages in order with the same Node version and a separate
working directory per fixture. Each stage publishes its result by atomic
rename. Restarting a stage clears its result and any later results for that
fixture, so a failed rerun cannot leave an earlier success in their place.
