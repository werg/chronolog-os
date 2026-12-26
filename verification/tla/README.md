# Bounded OS model checks

Run `npm ci --ignore-scripts` and `npm run test:models` on Node 24. The pinned
`tla-ts` checker explores the finite state space of each model with one worker
and a fixed seed. Each terminal state has an explicit `Done` self-loop.
Deadlocks elsewhere fail the check.

| Model | Scope | Implementation evidence |
| --- | --- | --- |
| MachineFact | Two session advances, a competing command, one external edit and an atomic update of the machine, drive and SQL topic. | [Drive read-set checks](../../tests/machine-drive-reads.test.mjs) and [SQL tests](../../tests/sql-db.test.ts) |
| SignedOsServices | One staged mail, sudo request, or process operation; signed current, stale and VFS sources; guest, writer and administrator actors. A sudo request takes ballots from three accounts with a quorum of two while the clock passes the voting deadline and the execution window, and at most one root run by its requester with the voted argv. The binding's voter policy (members, signed-in or anyone) decides whether the requester and each voter, an anonymous guest, a signed-in guest or a member, may take part; only `anyone` counts anonymous ballots. | [Signed topic hardening tests](../../tests/os-hardening.test.ts) and [root by consensus tests](../../tests/sudo-consensus.test.ts) |
| DesktopModeration | The Desktop's moderation over Tendriller's window manager (`docs/tutorial/templates/desktop/domain.mjs`) and the page log's authority: the page's creator and administrator, a member who owns a shared app window and an anonymous guest; opening windows in a room of two with a guest cap of one, saving and taking the window's seat, watch-only for guests, ban and unban, kick, and undo of the guest's saves since a time the clock passes once, over three facts. Only administrators moderate and only the window's owner or an administrator sets watch-only; the creator is never banned or kicked; a banned guest writes nothing and a guest nothing in a watch-only window; a kick clears the subject's windows and seat; a guest's window closes only its own windows; undo removes exactly the guest's saves after the time and the saves built on them, and lists those others' saves. Refused facts change nothing and are not modelled; live signals are not facts. | Tendriller `scripts/test/desktop-moderation.test.mjs` (window manager and undo guards, trusting and executing replicas) |
| ProcessWakeup | Scheduling decisions across six statuses, two steps, inbox and HTTP flags and four deadline cases. | Direct comparison with [listDueProcs](../../packages/wasm-os/src/proc-tree.ts) for 192 inputs |
| ServiceRendezvous | Two cursor advances, competing virtual HTTP claimants, interrupted dispatch, receipt retention, and cancellation before completion. | [Driver and restart tests](../../tests/env-proc-driver.test.ts) and [Pi guest](../../tests/interactive-apps.test.ts) |
| QuantumDispute | Bounded 4-step O(log N) quantum-bisection dispute (`lo = 0, hi = 4`) with a single corruption point `faultStep \in 1..4` by either defender or challenger, midpoint postings, left/right bisection narrowing, leaf adjudication, and per-turn timeouts. Checks window validity, inductive fault bracketing (`lo < faultStep <= hi`), logarithmic round bound (`rounds <= 2`), and that the honest party never loses at leaf resolution. | [Quantum dispute tests](../../tests/verifiable-dispute.test.ts) and [dispute state machine](../../packages/wasm-os/src/verifiable-dispute.ts) |
| AgentAxioms | Live On-Log Agent Axiom enforcement and live governance upgrades over three actions, small and co-approved (`ML-DSA-65` / `zk-seat`) spends, a live tightening upgrade from v1 (`maxSpend = 4, coApproveAbove = 2`) to v2 (`maxSpend = 2, coApproveAbove = 1`), and governance halt. Checks epoch spend bounds (including zero further spend under v2 once v1 exceeds the tightened cap), no committed violations, and monotonic version-to-policy binding. | [Verifiable agent axiom tests](../../tests/verifiable-agents.test.ts) and [agent axiom engine](../../packages/wasm-os/src/verifiable-agents.ts) |
| VerifiedUi | Bounded lifecycle of Verified On-Log UI Builds & Publications (`draft` -> `audited` -> `attested` -> `activated` or `rejected`), covering strict CSP / CAS / SRI / `envRoot` audits, ML-DSA-65 builder quorum / TEE / ZK assurance tiers, optional reducer property verdicts (`passed-bounded` vs `refuted`), live double-entry ledger anchor checks, and pre-activation `RevokeOrTamper` events. Checks that activation requires CSP, CAS integrity, trusted `envRoot`, verified assurance, passing reducer property check (when bound), and valid ledger anchor (when bound), and that refuted or revoked/tampered builds never activate. | [Verifiable UI tests](../../tests/verifiable-ui.test.ts) and [verified UI publication contract](../../packages/wasm-os/src/verifiable-ui.ts) |

The protocol models check their rules under explicit assumptions.
Checkpoint identity, correct guest execution and durable storage are assumed.
The checks establish
bounded safety and do not establish eventual completion. The process scheduler’s
state space is unchanged: staged signed inputs use the same inbox and interrupt
transitions, with authorization and source selection checked separately.
A foreground job adds no model state either. `os/<name> exec` stages one spawn
that the process tree applies from the same fact under the staged-source check
SignedOsServices models, and the spawned process then takes the existing spawn,
input-wait, signal and fork transitions. Its new guards (a job build exists,
the spawn applies in the same fact) are covered by
[the foreground job tests](../../tests/foreground-jobs.test.ts). A job that takes Ctrl-C through its own `raise` adds none: the
signal is the same queued inbox entry, taken by the guest inside the input-wait
transition that resumes it, so only the guest's output differs.
An OS image upgrade (`upgradeOs`) adds no model state either. It is an
authority `bind` of `os/<name>` (and of the process tree, to grant the new job
builds), which Chronolog authorizes and folds before the facts that follow; no
OS or process-tree transition changes. A process keeps the descriptor it was
spawned with, which stays granted, and its next input takes the existing
input-wait transition. The rules that are the OS's own (old job builds stay
granted, an OS already on the image is not bound again, a device without the
bind right is refused) are covered by [the upgrade test](../../tests/os-upgrade.test.ts).

For the direct comparison, [observations.ts](observations.ts) supplies
the TLC configuration with the actual result for every input tuple. The model
computes the expected result independently. A missing observation fails the run.

## Changing a model

Update the paired `.tla` and `.cfg` files. Include each new invariant in the config and exercise
each action from a reachable state; [the runner](../../scripts/verify-models.ts) fails on an
unreachable one. Check the corresponding implementation tests and observations when changing a
bound or accepting a new transition.
