# What should survive a shared interaction?

A user slides tile 9 left. A second person can immediately play the next move. After a reload, a third person should see the board, understand how it got there, and be able to branch before the slide. A fourth person investigating a dispute needs to know which operation won and what the app actually checked.

Those requirements give us four different records. They can share identifiers. They have very different lifetimes.

| Record | Example | Lifetime and authority |
| --- | --- | --- |
| Preview | Pointer trail, unsent stroke, terminal echo | Replaceable per author. Expire it on silence. It cannot authorize an effect. |
| Intent | Slide tile 9, set joint 1 to 21°, insert text at an anchor | A compact, app-versioned explanation of a change, with its causal basis. |
| Recovery point | Game save, sprite project, process checkpoint root | What a fresh replica needs to resume. Keep it independently addressable. |
| Receipt | Accepted revision, consumed input IDs, staged writes, external response digest | Durable evidence of the outcome, including refusals and uncertainty. |

**The key question for a merge is whether the next action will still mean the same thing.** Showing the same pixels today is a weak test. Two identical terminal prompts can have different working directories. Two identical robot poses can have different active constraints. Two identical dashboards can disagree about whether a notification already went out.

## What runs today

The desktop now publishes app assets with the page. Shared GUI windows are replicated in the Tendriller Desktop template's `domain.mjs`. Its `shared-gui.mjs` stores checkpoint data on the shared VFS and advances a guarded window head. Signed-in writers can alternate and fork. In the two-browser fixture the peers played 9 and 1, then reopened the two-move fork. Piskel's second browser observed the exact pixel drawn by the first. Two concurrent writers against the same head produced one accepted point and one rejection in the log test.

This is ordered checkpoint sharing. Browser adapters still execute outside the deterministic process reducer. The WM checks the base and shape of a record. It cannot certify that an arbitrary browser submitted a legal move, a complete application heap, or a truthful action label. Each interpreter and observer defines a narrower claim. The [adapter boundaries](DESKTOP_APPS.md) matter.

For a concrete cost comparison, each of the two slides took **11 bytes** of command JSON. The displayed save was about **12.5 KiB**. The writer still sent a checkpoint and metadata. The smaller number describes the action only. An up-to-date, visible Fifteen replica can execute the command in place and compare its observed digest. A hidden replica can restore the retained surfaces directly because browsers can suspend its animation callbacks.

Three useful levels of verification are available today.

1. **Project bytes**. A field edit or splice applied to the correct predecessor reproduces an exact serialized project digest. This proves reconstruction of those bytes. It says nothing about hidden worker state.
2. **Observed outcome**. A second interpreter restores a predecessor, executes an action and compares a projection. Fifteen checks the saved game representation with presentation details excluded. Qt checks its declared controls and collision status. An unobserved variable can still affect later behavior.
3. **Process transition**. For a deterministic process, compare the state and memory roots, output, reads, staged writes, charge and receipts. See [process reducers](PROCESS_REDUCERS.md) and [verification](VERIFICATION.md). A GUI match cannot stand in for these checks.

A useful fourth test would execute a few **successor actions** in disposable copies. For a puzzle, try an allowed move, undo and an illegal move. For a document, try insert, delete and save. For a terminal, inject the same input after a resize. Compare observations, outputs and effect requests at each step. Stop at the first discrepancy and retain the failing prefix. Never dispatch external work from a probe. Passing a finite probe offers additional evidence within that scope.

## Choose a merge rule per object

| Surface | Meaningful unit | Recommended rule | Conflict worth preserving |
| --- | --- | --- | --- |
| Piskel | Stroke over stable layer and frame IDs, affected pixels and color | Merge disjoint writes. Concurrent assignments to the same pixel can use a multi-value register or an explicit deterministic winner with both versions retained. | Flood fill reads a connected region. A changed boundary can invalidate the whole operation even if the final write sets barely overlap. |
| OpenSCAD and shared source | File identity, anchored text sequence, compiler settings and imported file roots | A sequence CRDT for text, stable map keys for files. Compile once per chosen source root. | A merged file may be syntactically valid and geometrically wrong. Retain the last successful model and display its source revision. |
| Qt Robot Arm | Absolute joint target, units, constraint version | Replace intermediate drag samples. Merge different joints only if the resulting pose passes the constraints together. | Two individually safe changes may collide. Preserve both proposals and the last valid pose. |
| Fifteen and NetHack | A legal turn against a specific game state | Serialize and revalidate. Fork a stale but interesting move from its original parent. | A move may be legal in two states with different consequences. A native dungeon save carries more than the map. |
| Drawing and diagrams | Immutable shape ID, object fields, ordering and delete intent | Observed-remove set for shapes. Merge field updates at stable IDs. Undo targets the author's operation. | Define whether Clear removes only observed shapes. A concurrent new stroke should have a specified fate. |
| Terminal editor | Source buffer changes where the app exposes them | Merge document edits at the source layer. Use a single ordered input stream for an opaque terminal. | A pasted command, confirmation prompt, resize, signal and Enter are order-sensitive. |
| Daemon | Input event ID, base checkpoint, consumed cursor and produced work | Deduplicate inputs, fence the consumer and commit state plus outbox together. | Two branches may compute the same proposed effect. Only one authorized branch may release it. |

A conflict-free replicated data type (CRDT) is valuable when disconnected peers must edit the same logical object and independently merge their work. The current log already supplies an order for connected writers. Start with a simpler three-way merge for independently addressable fields. Use a CRDT where offline edits or cross-branch reconciliation justify causal metadata and tombstone retention. Do not merge arbitrary Wasm pages, PNG bytes, serialized JSON offsets or terminal escape streams.

### A first vertical slice for Piskel

The current [adapter](../scripts/desktop-apps/art-checkpoint.mjs) serializes layers through the native project writer and includes tool selection and brush colors. That makes a faithful private recovery point. It also lets a collaborator's brush selection displace yours. Split the state into shared project data, local editing preferences and ephemeral peer cursors.

Assign durable frame and layer IDs when a project enters the room. Keep those IDs through reorder and undo. On pen release, compare only touched tiles against the predecessor and produce runs of changed pixels. Keep exact before-values for conditional undo. A brush drag can send replaceable preview points. Seal one author operation on release. Pin the canvas size and coordinate system. Treat resizing, layer deletion and compositing changes as dependencies.

For a first merge implementation, compare base, proposed and current values at each touched pixel. Accept when current equals base, coalesce when proposed equals current, and retain a conflict otherwise. A stale writer should get **Keep my version as a fork** with the original bytes intact. Today the stale save is rejected and uncommitted changes can be lost. That recovery UI is the first change I would ship.

For a disconnected implementation, attach an author counter and causal context to changes. Keep concurrent values until a later edit observes and resolves them. Use a stable byte ordering for display tie-breaks. Test duplicate, reordered and partitioned delivery, causal undo, concurrent deletion, stale reconnect after compaction and import of an old project with missing IDs. Compare logical document roots after convergence. Compare pixels separately on a fixed renderer.

## Routing live work

The shared kit offers two layers in `topic-affinity.mjs`. `joinTopicAffinity` manages a link per device on one topic. A caller with a known roster supplies `targets` and an admission predicate. It addresses discovery to the roster and rejects inbound devices outside it. With an open group, people discover other joiners through a small announcement on the session. After the initial announcement and at most two retries 20 seconds apart the listener waits passively for arrivals. Leaving closes the channels.

`liveTopicSignals` multiplexes declared subtopics on those links. Canvas Paint sends cursor updates and provisional batches on a single connection for the process. Terminal and structured-view adapters use the same path for provisional input. Each subscription has a bounded queue. Unsent drafts can disappear on backpressure, late join or disconnect. A future adapter that needs every message must handle gaps as the simulation clock does. The shared log is always the recovery path. Preview traffic never falls back to broadcast.

On public logs the Node and Worker WebSocket services filter full device addresses on both catch-up and push, before writing frames. The check narrows delivery only. The log still authorizes each reader. Digest addresses, sealed envelopes and HTTP polling can still deliver setup to other readers. Unrelated readers can also see durable membership, ordinary presence, saves and resulting log updates. No direct input packets traverse this service. The relay optimization requires an updated service deployment.

## Provisional input and cascades

Tendriller's `docs/tutorial/shared/helpers/provisional-proc.mjs` compacts pending process input, sends replaceable signals, previews through `local-sandbox.mjs` and promotes a batch to a durable operation. The GUI checkpoint adapter has its own settle-and-save path. It does not yet broadcast each in-progress gesture through that controller.

A provisional revision needs the author, batch ID, revision, process incarnation, branch, predecessor checkpoint and operation schema. A newer revision supersedes an older one in the same batch. A terminal message must dominate delayed previews. The revised controller remembers completed batches for a bounded signal lifetime, rechecks the full preview signature before painting, and drains a deadline that expired during another commit. This is bounded duplicate suppression. A reconnect still needs a durable head.

A cascade should preserve dependencies. For example, an edit can produce a source revision, which starts a render, which can publish a model, which may trigger an external notification. Render in a disposable worker immediately. Publish only if the source revision and settings still match. Retire superseded workers. Give the notification its own settled outbox entry. A failed render should leave the source edit intact and the previous model visibly labeled.

Two more places to tighten the controller are worth measuring.

- The conflict helper probes individual operations with a step after each. The surviving operations can be submitted with a step only at the end. Intermediate reads, output, fuel and wakeups can differ. Simulate the exact final batch with the same predecessor and operation identity before accepting partial recovery. Require explicit permission from the app to split a group.
- An acknowledged refusal can allow a new rebase. A timeout can hide a successful commit. Persist the original operation ID, payload digest and author time until settlement, query for the original receipt on reconnect, and let the user inspect uncertainty. The controller now stops automatic rebasing on ambiguous shared failures. A durable pending-operation journal remains future work.

## Terminals

A raw terminal has three different streams. Local echo is speculative. Process input is ordered. The screen is derived from bytes, dimensions, terminal modes and parser state. A screen diff can help the UI seek. Replaying a screen cannot restore an editor, open file or pending prompt.

For a shared shell, let everyone draft locally and submit complete commands against a prompt identity. Bind the execution to process incarnation, cwd, environment revision, input roots and a request ID. For a full-screen editor, send bracketed paste, IME composition and escape sequences as indivisible groups. Offer explicit control handoff, with a visible holder and expiry. Distinguish the shared PTY geometry from local viewport scale. Keep passive viewers from generating resize traffic.

The revised controller prevents partial recovery from running a suffix after terminal input was refused. It still needs app-specific grouping for complex sequences. Never log masked input as a convenience for history. A command summary can retain the executable, exit code, changed paths and duration while omitting private arguments and input. Prefer a structured application event over guessing from ANSI output.

## Services and effects

The [driver](../packages/wasm-os/src/proc-tree.mjs) already selects runnable processes, waits for deadlines, skips HTTP waits and uses continuation fences. Its watch digests are in memory. A refused enqueue now leaves a change due on the next scan. A restart can still establish a fresh baseline and miss offline changes. A lost reply still needs reconciliation. A directory listing may also omit the content changes a subscriber cares about.

For an indexer watching a shared folder, store a durable cursor over the relevant tree root. On wake, compare the last consumed root to the current root and derive changed files. Derive a stable event identity from the watch ID, previous cursor and next version. Advance the cursor in the same accepted operation as the index writes. On duplicate delivery return the prior receipt. A directory refresh can coalesce to the latest root. An audit stream must retain every event. Keep idle services asleep.

The [HTTP gateway](../packages/wasm-os/src/http.mjs) provides a useful pattern. Only the requesting owner's device releases a request, after its own approval. A durable journal marks the dispatch before the network call, the continuation fence admits one delivery, and an interrupted write completes as `uncertain` instead of being sent again. The desktop's virtual LLM path in `process-views.mjs` has a per-tab set of handled request IDs. Two interacting tabs can still each run inference. A local materialization can precede final settlement.

Move shared virtual inference to an outbox keyed by branch, incarnation, input operation and effect index. Record the request digest, model revision, parameters, authorization, result bytes or content reference and receipt. During replay, consume the prior result. For a fresh experiment, fork and request new inference explicitly. Cancelled or stale workers must be unable to publish results or authorize follow-on effects. For a remote sink without transactional deduplication, surface **outcome unknown** after a lost reply. No local algorithm can guarantee exactly one external effect in that case.

## Shipping order and measurements

1. Preserve a losing GUI edit as a fork candidate. Add a visible pending, settled, refused or unknown outcome to each interaction. Exercise offline reload and a concurrent writer.
2. Separate Piskel document state from local controls. Demonstrate two simultaneous disjoint strokes, a same-pixel conflict and author-scoped undo. Compare against the current whole-project save.
3. Fence shared inference before dispatch. Fault-inject a disconnect immediately before and after the provider call. Verify a historical replay performs zero calls.
4. Implement prompt-scoped input, durable watch cursors and exact-batch simulation. Compare retained and restored processes, warm and cold reads, and trusting and executing replicas.

Report median and p95 input-to-paint, peer preview latency, durable acknowledgement latency, cold reopen time, bytes per accepted interaction including checkpoints, stale edit rate, rollback count and duplicate external dispatches. Benchmark two active writers under delayed, reordered and missing signals. Keep a fixed build and input trace. A fast local echo can otherwise hide a slow commit or an incorrect replay.

## Architectural review and migration

The Desktop spans two repositories. The OS owns process scheduling, execution and effects. The Tendriller kit owns live transport and app-independent input and replay. The Desktop template chooses apps, hosts windows and maps published assets into isolated runtimes. Upstream code and adapter-specific assumptions stay with the adapter.

| Earlier shortcut | Change | Test of the boundary |
| --- | --- | --- |
| Visitor-side HTTP catalog | Statically declared, integrity-checked page assets | A new browser needs only the published page. |
| Local saves as the only authority | Shared storage with a conditional head and independent private storage | Two writers race and a cold reader sees the winner. |
| A puzzle-specific rule in the WM | Validate generic record bounds and a declared app catalog. Keep tile limits in the puzzle adapter. | A new app needs no new reducer command. |
| Timer per UI sending ordinary step messages | A fixed-step runtime with one clock owner, leased control state and ordered input history | Two peers reproduce the same state from one input trace, independent of render speed. |
| Every subscriber paying for high-rate signals | Opt-in direct channels scoped by room, window and cohort | An unrelated reader sees no game input packets. |
| One notion of activity | Separate five-minute presence, membership and short control expiry | Dropping a tab releases movement long before the tab disappears from presence. |

The Desktop uses `gui-runtime.mjs` for GUI commands and `simulation-runtime.mjs` for deterministic play. An app adapter supplies its assets, input schema, initialization, step, rendering and state comparison. The process scheduler uses `dispatchLatest` to coalesce wakeups. Durable external work passes through `effect-runtime.mjs`. These boundaries let an application choose what may be superseded, what must replay in order and what requires a durable result. For builds, see [native jets and publication authority](NIX_DERIVATION_ARCHITECTURE.md).

## One shared world, two independent players

The first consumer of the fixed-step runtime is Freedoom. A single shared window identifies the match. Four pieces cooperate.

1. The WM serializes claims against an expected membership epoch. A slot identifies one signing device and one tab. Changing the roster advances the epoch. Only the first player in that epoch can publish a recording against the current head. An abandoned slot persists until released or reclaimed. The owner or an administrator can release another player through the WM.
2. The kit's `topic-affinity.mjs` scopes a connection to a page session, window and epoch. Admission compares both the authenticated device and the tab with the accepted roster. Browser membership can differ from public edit access. The relay carries setup messages and can expose them to other readers. The ordered WebRTC data channel carries gameplay only between consenting peers. The current network path requires directly reachable host candidates.
3. The kit's `fixed-input.mjs` validates absolute input vectors. Remote held input expires after eight ticks at 35 Hz. A newer sequence supersedes older packets. Blur releases local keys. The clock in `fixed-session.mjs` samples both inputs, records consecutive identical vectors as a run, and orders the next step. Followers report progress during play. A two-second silence stops the running match. A fresh worker reconstructs a saved prefix from the pinned build and input runs. Rendering can skip intermediate frames. Simulation steps cannot be skipped.
4. The Desktop's simulation worker invokes the engine. Each player renders a different view. The peers compare a simulation fingerprint once per second. Saved points include the final fingerprint, tick and full run list. Periodic saves currently repeat the prefix. Immutable chunks plus a manifest would bound write amplification for longer sessions. A failed clock can lose all play since the last successful save. There is no automatic clock election or cheat prevention.

The merge boundary matters. Players can issue simultaneous commands. Movement, collisions and use actions may depend on the precise tick. The clock resolves that order once. Shared history retains a conditional head and supports independent branches. Applying a last-writer-wins register to player positions or unioning two independently simulated worlds would invalidate the replay. The live world runs in browser workers outside the OS reducer.

### Sharing one character

The current profile assigns one input vector to each character. For shared steering, separate the number of controllers from the number of simulated actors. Add a versioned mapping at the sampling boundary. For example, take the union of active buttons and clamp the sum of opposing axes to the legal range. Release each contributor independently. Include the mapping in the build fingerprint and record the resolved actor vectors. This would also support shared robot controls or a training simulator. It is a design option. The current demo uses two characters.
