# Bounded OS model checks

Run `npm ci --ignore-scripts` and `npm run test:models` on Node 24. The pinned
`tla-ts` checker explores the finite state space of each model with one worker
and a fixed seed. Each terminal state has an explicit `Done` self-loop.
Deadlocks elsewhere fail the check.

| Model | Scope | Implementation evidence |
| --- | --- | --- |
| NativeReentry | An approved chain of two or three edges, interruption, restore, cancellation and a competing worker. Each accepted edge costs one logical unit. | [Signed reentry tests](../../tests/native-reentry-reducer.test.mjs) |
| ReceiptDelivery | One proposed completion, settlement or cancellation, repeated release requests, transactional commit, lost replies and reopening. | [Receipt and retry tests](../../tests/native-reentry-reducer.test.mjs) |
| MachineFact | Two session advances, a competing command, one external edit and an atomic update of the machine, drive and SQL topic. | [Drive read-set checks](../../tests/machine-drive-reads.test.mjs) and [SQL tests](../../tests/sql-db.test.mjs) |
| SignedOsServices | One staged mail, sudo request, or process operation; signed current, stale and VFS sources; guest, writer and administrator actors. A sudo request takes ballots from three accounts with a quorum of two while the clock passes the voting deadline and the execution window, and at most one root run by its requester with the voted argv. The binding's voter policy (members, signed-in or anyone) decides whether the requester and each voter, an anonymous guest, a signed-in guest or a member, may take part; only `anyone` counts anonymous ballots. | [Signed topic hardening tests](../../tests/os-hardening.test.mjs) and [root by consensus tests](../../tests/sudo-consensus.test.mjs) |
| DesktopModeration | The Desktop's moderation over Tendriller's window manager (`docs/tutorial/templates/desktop/domain.mjs`) and the page log's authority: the page's creator and administrator, a member who owns a shared app window and an anonymous guest; opening windows in a room of two with a guest cap of one, saving and taking the window's seat, watch-only for guests, ban and unban, kick, and undo of the guest's saves since a time the clock passes once, over three facts. Only administrators moderate and only the window's owner or an administrator sets watch-only; the creator is never banned or kicked; a banned guest writes nothing and a guest nothing in a watch-only window; a kick clears the subject's windows and seat; a guest's window closes only its own windows; undo removes exactly the guest's saves after the time and the saves built on them, and lists those others' saves. Refused facts change nothing and are not modelled; live signals are not facts. | Tendriller `scripts/test/desktop-moderation.test.mjs` (window manager and undo guards with mutations, trusting and executing replicas) |
| ProcessWakeup | Scheduling decisions across six statuses, two steps, inbox and HTTP flags and four deadline cases. | Direct comparison with [listDueProcs](../../packages/wasm-os/src/proc-tree.mjs) for 192 inputs |
| ServiceRendezvous | Two cursor advances, competing virtual HTTP claimants, interrupted dispatch, receipt retention, and cancellation before completion. | [Driver and restart tests](../../tests/env-proc-driver.test.mjs) and [Pi guest](../../tests/interactive-apps.test.mjs) |
| ReceiptProjection | Release eligibility for three statuses, four sequence numbers and ten payload or context variants. | Direct comparison with [the receipt projection](../../experiments/linux-reentry/kernel-reentry-receipt.mjs) for 120 inputs |

The protocol models check their rules under explicit assumptions.
Checkpoint identity, correct guest execution and durable storage are assumed.
Exactly-once application requires a transactional sink that commits a receipt
with the effect. Lost requests may repeat indefinitely. The checks establish
bounded safety and do not establish eventual completion. The process scheduler’s
state space is unchanged: staged signed inputs use the same inbox and interrupt
transitions, with authorization and source selection checked separately.
A foreground job adds no model state either. `os/<name> exec` stages one spawn
that the process tree applies from the same fact under the staged-source check
SignedOsServices models, and the spawned process then takes the existing spawn,
input-wait, signal and fork transitions. Its new guards (a job build exists,
the spawn applies in the same fact) are covered by
[the foreground job tests](../../tests/foreground-jobs.test.mjs) and their
mutations. A job that takes Ctrl-C through its own `raise` adds none: the
signal is the same queued inbox entry, taken by the guest inside the input-wait
transition that resumes it, so only the guest's output differs.
An OS image upgrade (`upgradeOs`) adds no model state either. It is an
authority `bind` of `os/<name>` (and of the process tree, to grant the new job
builds), which Chronolog authorizes and folds before the facts that follow; no
OS or process-tree transition changes. A process keeps the descriptor it was
spawned with, which stays granted, and its next input takes the existing
input-wait transition. The rules that are the OS's own (old job builds stay
granted, an OS already on the image is not bound again, a device without the
bind right is refused) are covered by [the upgrade test](../../tests/os-upgrade.test.mjs)
and its mutations.

For the two direct comparisons, [observations.mjs](observations.mjs) supplies
the TLC configuration with the actual result for every input tuple. The model
computes the expected result independently. A missing observation fails the run.

## Changing a model

1. Update the paired `.tla` and `.cfg` files. Include each new invariant in the
   config and exercise each action from a reachable state.
2. Add a transition mutation for each invariant in the
   [runner](../../scripts/verify-models.mjs). The fragment must match once and
   trigger the named invariant after at least one transition. A parser error,
   another failed invariant or budget exhaustion fails the control.
3. Review changes in the reachable state count before updating the expected
   count. Check the corresponding implementation tests and observations when
   changing a bound or accepting a new transition.
