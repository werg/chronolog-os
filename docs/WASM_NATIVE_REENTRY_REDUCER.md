# Signed resumption of native Linux checkpoints

The [source-built gate](../experiments/linux-reentry/kernel-reentry-reducer.mjs)
connects two [Linux reentry fixtures](WASM_NATIVE_REENTRY.md) to Chronolog's
`wasm-continuation-v1` profile. Each fixture exercises one signed resumption
from a specific local checkpoint. The [older Linux reducer](WASM_LINUX_REDUCER.md)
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
The retained machine also produces the expected successor independently.

This boot replay establishes the test's trust anchor. It does not change the
normal log checkpoint policy. The [adapter](../experiments/linux-reentry/kernel-reentry-adapter.mjs)
requires an already accepted digest from local policy. A new process incarnation
starts with sequence zero at this cut. The public seed links the checkpoint
pages and the authority record. Each local runner checks the exact registered
descriptor and the whole request before reading pages. An alternate seed
containing the same machine bytes but different authority fails this check.

## One signed step

A writer submits `resume({ predecessor: seedRef })`. The
[topic](../experiments/linux-reentry/kernel-reentry-topic.mjs) refuses stale
predecessors, extra fields, and a second resumption. It gets the descriptor and
request from its binding. The runner reconstructs the guest from validated CAS
pages and calls the real adapter with a soft allowance of 3,072 and a hard
limit of one billion fuel units. The nominal scheduler interval starts at the
fixture's logical epoch. The kernel clock still follows the saved deterministic
read counter and virtual waits. The transition publishes no external effects.

The [proof](../experiments/linux-reentry/kernel-reentry-proof.mjs) compares the
new page root to the separately computed successor. A new `ContinuationChain`
starts with the same accepted seed but no output cache. Its executed result
and read-set roots must match the writer's signed claim. A further log replica
starts with an empty CAS and a policy that trusts the signer. That replica must
still execute the locally installed runner once to reproduce the same output.
All three stores must contain the identical continuation step and its links.

The gate covers a single signed step at each difficult cut. It does not imply
that arbitrary executable images, an interactive input stream, autonomous
progress, or a production clock policy are supported. The guest remains
runnable after the step. A new signed command cannot extend this one-shot
topic past the authorized interval.

## Reproduction

Run the fast regression with `node --test tests/native-reentry-reducer.test.mjs`.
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
implementation digests, machine digests and signed roots. A new log identity
changes log-bound references between runs. Compare the predecessor and
successor image digests across runs and the signed and replayed roots within
each run.

Run the three stages in order with the same Node version and a separate
working directory per fixture. Each stage publishes its result by atomic
rename. Restarting a stage clears its result and any later results for that
fixture, so a failed rerun cannot leave an earlier success in their place.
