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

## The operation program

The process is a CRDT through its representation. Replicas merge identified signed facts, obey the log’s order and authorization rules, and fold the same history through the pinned process. Individual guest instructions need no commutativity law. A late fact can invalidate a local prediction. Given the same accepted inputs and interpretation, replicas must agree even on a refusal. A browser save has a narrower guarantee. The shared object there is the guarded checkpoint history.

An **Operation** describes an attempt. The OS owns the contract (`chronolog/operation/v1`) and exports it at `@chronolog/wasm-os/operation`; Chronolog's page log does not plan operations. The Tendriller kit makes it available at `@tendriller/kit/helpers/operation`.

```js
const edit = operation({
  scope: session.applicationId,
  id: 'editor.save.17',
  basis: { document: 'sprite', checkpoint: 'v7' },
  intent: { command: 'paint', x: 7, y: 9, color: '#123456' },
  reads: { 'sprite/size': '32x32', 'sprite/7/9': null },
  writes: ['sprite/7/9'],
})
```

The example shows the contract a pixel adapter could expose. Desktop currently retains the entire proposed checkpoint of a GUI document. Keep the ID across uncertain retries. A revised proposal against a different basis gets its own ID. Only the authenticated session identifies the actual signed fact. Attach its author and fact ID when checking a receipt. A local plan cannot confer permission.

| Workstream | Current rule | Failure that must remain visible |
| --- | --- | --- |
| 1. User intent | A versioned operation records the action, basis and dependency versions. The signed fold decides its outcome. | A recorded conflict can be an accepted fact without applying the requested edit. |
| 2. Concurrent edits | Merge independent fields, coordinates and unambiguous text splices against a common ancestor. Keep the original in device storage until settlement. | Overlap, unknown structure or a missing ancestor preserves a separate proposal. |
| 3. Evidence | Separate reconstruction, observation, interpreted action and checked process transition. Retain the basis for merges. | A browser’s action label alone proves no transition. |
| 4. Future behavior | Compare disposable interpreters through a finite sequence of accepted and refused actions. | Keep the first divergent step and both observations. |
| 5. Provisional work | Plan dependencies before execution. Invalidate affected descendants. Inspect signed attempts after interruption. | Unknown delivery cannot justify a new submission ID or an external effect. |
| 6. Terminals | Guard an ordered batch against its prompt and simulate the exact final updates including staged file writes. | Discarding a rejected prefix must never execute its suffix. |
| 7. Services | Commit the watch cursor with its wake. Fence external dispatch and response by process incarnation and claim. | The provider may have acted even if the device lost its response. |
| 8. Builds | Reuse checked outputs, repair missing members and validate source and package in the installation transaction. | A stale publisher cannot install over a different package head. |

`planOperations` orders one dependency graph and rejects missing parents, cycles, duplicate effects and unordered accesses involving a writer. Each effect key names one intended effect. `invalidated` also works on partial graphs with previously settled parents. It returns the transitive dependents of changed reads and rejected IDs. Neither routine decides the log’s fold order. Use schema-specific validation at the accepting reducer even after a successful plan.

[Generic interactions](GENERIC_INTERACTIONS.md) describes the two reusable paths for portable Wasm and ordinary control-driven documents, including how to try both orders of two inputs and inspect the first disagreement.

## What runs today

The desktop now publishes app assets with the page. Shared GUI windows are replicated in the Tendriller Desktop template's `domain.mjs`. Its `shared-gui.mjs` stores checkpoint data on the shared VFS and advances a guarded window head. Signed-in writers can alternate and fork. In the two-browser fixture the peers played 9 and 1, then reopened the two-move fork. Two concurrent writers against the same head produced one accepted point and one rejection in the log test.

The window head serializes publications. A losing writer can propose a new point incorporating independently edited fields. Browser adapters still execute outside the deterministic process reducer. The WM checks the base and shape of a record. It cannot certify that an arbitrary browser submitted a legal move, a complete application heap, or a truthful action label. Each interpreter and observer defines a narrower claim. The [adapter boundaries](DESKTOP_APPS.md) matter.

For a concrete cost comparison, each of the two slides took **11 bytes** of command JSON. The displayed save was about **12.5 KiB**. The writer still sent a checkpoint and metadata. The smaller number describes the action only. An up-to-date, visible Fifteen replica can execute the command in place and compare its observed digest. A hidden replica can restore the retained surfaces directly because browsers can suspend its animation callbacks.

Three useful levels of verification are available today.

1. **Project bytes**. A field edit or splice applied to the correct predecessor reproduces an exact serialized project digest. This proves reconstruction of those bytes. It says nothing about hidden worker state.
2. **Observed outcome**. A second interpreter restores a predecessor, executes an action and compares a projection. Fifteen checks the saved game representation with presentation details excluded. An unobserved variable can still affect later behavior.
3. **Process transition**. For a deterministic process, compare the state and memory roots, output, reads, staged writes, charge and receipts. See [process reducers](PROCESS_REDUCERS.md) and [verification](VERIFICATION.md). A GUI match cannot stand in for these checks.

Fifteen, the other puzzles, NetHack and control documents execute a few **successor actions** in disposable copies. One copy reaches the saved point by replaying the recorded command from its predecessor. The other opens the retained checkpoint. The journal compares each subsequent observation and checks that a rejected action leaves the observation unchanged. It shows the first discrepancy and keeps the independent checkpoint. The curated probes run only app controls inside the sandbox. Future document probes could try insert, delete and save. A terminal probe could submit the same input after a resize and compare output and effect requests.

## Choose a merge rule per object

| Surface | Meaningful unit | Recommended rule | Conflict worth preserving |
| --- | --- | --- | --- |
| Pixel editor | Stroke over stable layer and frame IDs, affected pixels and color | Merge disjoint writes. Concurrent assignments to the same pixel can use a multi-value register or an explicit deterministic winner with both versions retained. | Flood fill reads a connected region. A changed boundary can invalidate the whole operation even if the final write sets barely overlap. |
| Shared source and compiled models | File identity, anchored text sequence, compiler settings and imported file roots | A sequence CRDT for text, stable map keys for files. Compile once per chosen source root. | A merged file may be syntactically valid and geometrically wrong. Retain the last successful model and display its source revision. |
| Robot or device controls | Absolute joint target, units, constraint version | Replace intermediate drag samples. Merge different joints only if the resulting pose passes the constraints together. | Two individually safe changes may collide. Preserve both proposals and the last valid pose. |
| Fifteen and NetHack | A legal turn against a specific game state | Serialize and revalidate. Fork a stale but interesting move from its original parent. | A move may be legal in two states with different consequences. A native dungeon save carries more than the map. |
| Drawing and diagrams | Immutable shape ID, object fields, ordering and delete intent | Observed-remove set for shapes. Merge field updates at stable IDs. Undo targets the author's operation. | Define whether Clear removes only observed shapes. A concurrent new stroke should have a specified fate. |
| Terminal editor | Source buffer changes where the app exposes them | Merge document edits at the source layer. Use a single ordered input stream for an opaque terminal. | A pasted command, confirmation prompt, resize, signal and Enter are order-sensitive. |
| Daemon | Input event ID, base checkpoint, consumed cursor and produced work | Deduplicate inputs, fence the consumer and commit state plus outbox together. | Two branches may compute the same proposed effect. Only one authorized branch may release it. |

A conflict-free replicated data type (CRDT) is valuable when disconnected peers must edit the same logical object and independently merge their work. The room log supplies an order for connected writers. Desktop uses three-way reconciliation for independently addressable fields. Use a CRDT where offline edits or cross-branch reconciliation justify causal metadata and tombstone retention. Do not merge arbitrary Wasm pages, PNG bytes, serialized JSON offsets or terminal escape streams.

### How the generic checkpoint merger handles pixels

The [checkpoint merger](https://github.com/werg/tendriller/blob/main/docs/tutorial/shared/helpers/gui-reconcile.mjs) compares the ancestor, proposed and current values at each changed pixel of a fixed-size PNG in a saved document. It accepts a change when the current pixel equals the ancestor, coalesces identical values and keeps a separate version when they differ. Desktop stages the exact proposed checkpoint in IndexedDB before the shared submit. A losing writer can reopen it from the **Recent** list in the Apps drawer, or use **Merge into shared** once overlapping work is resolved. The merge covers one image with unchanged dimensions.

A pixel editor needs more than this to merge well. Assign durable frame and layer IDs when a project enters the room. Keep those IDs through reorder and undo. On pen release, compare only touched tiles against the predecessor and produce runs of changed pixels. Keep exact before-values for conditional undo. A brush drag can send replaceable preview points. Seal one author operation on release. Pin the canvas size and coordinate system. Treat resizing, layer deletion and compositing changes as dependencies. Keep tool selection and brush colors out of the shared project so one collaborator's brush does not displace another's.

For a disconnected implementation, attach an author counter and causal context to changes. Keep concurrent values until a later edit observes and resolves them. Use a stable byte ordering for display tie-breaks. Test duplicate, reordered and partitioned delivery, causal undo, concurrent deletion, stale reconnect after compaction and import of an old project with missing IDs. Compare logical document roots after convergence. Compare pixels separately on a fixed renderer.

## Routing live work

A shared window is a signal group. While a window is open in a tab, the device joins that window's group (`joinWindowGroup` in the Tendriller kit's [`window-group.mjs`](https://github.com/werg/tendriller/blob/main/docs/tutorial/shared/helpers/window-group.mjs)), and the page's presence lists it among the window's viewers. Chronolog's peer mesh links the viewers to each other. The page's log service relays a frame to a viewer that no link reaches. Hiding or closing the window leaves the group. There is no Join button.

Process windows send cursors and provisional input to the group only. Group signals are disposable: a frame can be lost or arrive out of order. Send state, such as the latest draft or cursor, never a step another viewer must not miss. Durable work always goes through the log. For a protocol that must not miss a step, `createOrderedLane` numbers each sender's packets, resends them until every device heard on the lane acknowledges them, and delivers them once and in order.

Group signals reach only the devices that have the window open, but the log service that relays them is one more peer. Unrelated readers can still see durable membership, presence, saves and the resulting log updates.

## Provisional input and cascades

Tendriller separates live previews, prepared attempts, signed operations and settlement. A preview is disposable. The process outbox records the exact submission before handing it to the session. After the session stores it, a reference suffices. On reopening the same tab it checks the original operation before deciding whether delivery can resume. A missing receipt is uncertainty. A known rejection blocks unsent descendants. Signed descendants are observed independently.

`operationStatus` reports unknown, pending, provisional, accepted, rejected, conflicted or excluded. Stored and retained are independent facts. A paused subscription must observe intervening settlement when it resumes, even if nobody else types. Chronolog uses the same cancellation-safe observer for log, native and attached sessions. The planning functions live in the OS ([operation.ts](../packages/wasm-os/src/operation.ts), tested by [operation-plan](../tests/operation-plan.test.ts)).

## Terminals

The terminal screen is an observation. Process identity also includes the incarnation, step, checkpoint and state roots. Pi groups an editable prompt through Enter. Ctrl+C discards a pending prompt, or interrupts the process when there is no draft. Raw programs receive ordered bursts. An explicit submission ID, session-dated write, `expects` guards and `from` simulation provenance follow the exact batch from simulation through commit. If the guest stages files, the second simulation includes the drive update in the same fact. Pi's file-writing test compares state, RAM, fuel and its HTTP receipt on executing and trusting replicas.

This does not infer a shell language from ANSI escape sequences. Unsigned keystrokes remain local. An outbox in tab storage cannot recover a lost device. A process topic assumption can cause a conservative refusal after unrelated process activity.

## Services and effects

The [driver](../packages/wasm-os/src/proc-tree.ts) samples the watched query and compares its digest with the cursor retained by the [process reducer](../packages/wasm-os/src/proc-tree-topic.ts). A matching cursor is idle. Two drivers racing the same previous sequence can advance it only once. The accepted update queues the wake atomically. A cursor tracks changes visible in that query. Changes between samples can coalesce. An audit stream needs an append-only event source.

The [HTTP gateway](../packages/wasm-os/src/http.ts) releases a guest's request only from the requesting owner's device, after that person's approval. A durable journal marks the dispatch before the network call, the continuation fence admits one delivery, and an interrupted write completes as `uncertain` instead of being sent again. Shared Pi uses a claim keyed to its live request, process and incarnation. A settled claim precedes inference. The dispatching browser journals an observed response before delivering it with the same claim. A lost delivery can reuse that response. Another browser cannot complete the claim and a fork cannot inherit dispatch authority. Replay consumes the logged result. A crash during an external call can leave the outcome unknown. Keep it visible and require explicit recovery unless the provider guarantees idempotence.

## Builds and environments

The kit's room build (`wasm-builder.mjs`) hashes the recipe including the source, compiler and validator references. WAT and conservative single-file C builds can reuse a retained compiler receipt after rereading the raw bytes, comparing the digest and checking the executable ABI. C with possible external preprocessing dependencies takes the compiler path. A changed or missing derived file is repaired independently. The final sandbox command hashes the current source and the ordered package chunks. The window manager checks those results, tool references, artifact and package predecessor together. An obsolete install can leave reusable staged files. It cannot change the launcher.

Multi-file build systems still need a complete dependency capture before sharing intermediate compilation results.

`mergeLocks` reconciles whole package records by mount. Policy, migrations, daemon grants and other settings move as a unit. Resolve every conflict before calling `applyEnv`. The returned diff names one guarded operation across OS, drive, database and process updates. `applyEnv` acts on the local fold without waiting for finality. Retrying an interrupted session starts with the original operation ID.

## Further verification

[Verification evidence](DESKTOP_APPS_VERIFICATION.md#operation-planning-reconciliation-and-settlement) covers the downstream fixtures and upstream controls. When upgrading an existing deployment, provision the OS process reducer and window manager together in the same domain. Refreshing the page alone leaves the previous reducer bound to the existing log. Keep old histories with their pinned interpreter for replay.


Keep measuring input-to-paint and settlement separately, along with transferred bytes including checkpoints, cold restore time, conflict frequency and work reused. Extend the pixel adapter only when stable layer and frame identities survive reordering. Broader probes require effect-free adapters and explicit observations of outputs, reads, writes, effects, fuel and receipts. A passing prefix is evidence about that prefix alone.

## Architectural review and migration

The Desktop spans three repositories. Chronolog owns signed history, admission, operation planning and settlement. The OS owns process scheduling, execution and effects. The Tendriller kit owns live transport and app-independent input and replay. The Desktop template chooses apps, hosts windows and maps published assets into isolated runtimes. Upstream code and adapter-specific assumptions stay with the adapter.

| Earlier shortcut | Change | Test of the boundary |
| --- | --- | --- |
| Separate process and window submissions | One signed operation for launch, fork or promotion in the OS domain | A denied fork leaves no child process and no new window. |
| Visitor-side HTTP catalog | Statically declared, integrity-checked page assets | A new browser needs only the published page. |
| Local saves as the only authority | Shared storage with a conditional head and independent private storage | Two writers race and a cold reader sees the winner. |
| A puzzle-specific rule in the WM | Validate generic record bounds and a declared app catalog. Keep tile limits in the puzzle adapter. | A new app needs no new reducer command. |
| Timer per UI sending ordinary step messages | A live topic: inputs over direct links, ticks run ahead and again where an input came late, and each stretch of them in the log | Two peers reproduce the same state from one input trace, independent of render speed. |
| Every subscriber paying for high-rate signals | A signal group per shared window, reaching only the devices that have it open | An unrelated reader sees no game input packets. |
| One notion of activity | Separate five-minute presence, membership and short control expiry | Dropping a tab releases movement long before the tab disappears from presence. |

The Desktop uses `gui-runtime.ts` for GUI commands and live processes for games. An app adapter supplies its assets, input schema, initialization, step, rendering and state comparison. The process scheduler uses `dispatchLatest` to coalesce wakeups. These boundaries let an application choose what may be superseded and what must replay in order. Desktop runs the owner egress gateway for `await_http` (`pip`, notebooks, `chronolog fetch`): a process waiting on `await_http` stays pending until its owner approves and their browser delivers the signed receipt. For builds, see [native jets and publication authority](NIX_DERIVATION_ARCHITECTURE.md).

## One shared world, independent players

Freedoom and Game of Life are processes of the OS that run live ([live topics](https://github.com/werg/chronolog/blob/main/docs/LIVE_TOPICS.md)). Each game is a process in a tree of its own, and the tree is a topic with its own reducer. There is one program and one state: everybody who plays or watches runs the process on their own device, tick by tick, and the log runs the same ticks again. Freedoom goes at 35 ticks a second with a delay of 2, Life at 12 with a delay of 1.

1. **Seats.** `openLive { pid, seats }` gives a process its seats, and `seat { slot?, leave? }` takes or leaves one. Whoever owns the process frees somebody's seat with `of: <key>`, and nobody else loses theirs by it. A seat belongs to one device. Of two that ask for the same one the log gives it to the first. The seat of a device that did nothing for ten minutes is free to take.
2. **Live inputs.** Each player's device sends its input for a tick to the others over a direct link, unsigned, and draws at once. An input that has not come yet is taken to be the last one (Freedoom's held keys) or none (Life's actions). If it turns out otherwise, the device goes back to a save and runs the ticks since again, without showing them. One seat keeps the record of what each tick ran with; if it falls silent the next one does.
3. **Stretches in the log.** `live { from, runs, digest }` puts a stretch in the log: the inputs of its ticks and what they come to, one signed command for 15 seconds of Freedoom or 20 of Life, or earlier when somebody leaves, looks back or closes. The reducer runs the ticks again and refuses the command if they come to another game. A stretch in which nobody did anything waits. The process's checkpoint is then what every later device starts from.
4. **Looking back.** A replay runs the stretches again from the checkpoint before each. **Take over from here** starts a process from such a moment in a new window, and the first game goes on without it.

The limits are real. The log checks that the inputs lead to that state, not who pressed what: the seat that keeps the record signs for all of them. What was played since the last stretch is gone if every device closes before it is in the log. Without a direct link players do not see each other's inputs.

The merge boundary matters. Movement, collisions and use actions depend on the exact tick, so two games are never merged: a device that went on without the others follows the log again. Applying a last-writer-wins register to player positions, or unioning two worlds, would give a game that nobody played.

### Sharing one character

The current profile assigns one input vector to each character. For shared steering, separate the number of controllers from the number of simulated actors. Add a versioned mapping at the sampling boundary. For example, take the union of active buttons and clamp the sum of opposing axes to the legal range. Release each contributor independently. Include the mapping in the build fingerprint and record the resolved actor vectors. This would also support shared robot controls or a training simulator. It is a design option. The current demo gives each seat its own character.
