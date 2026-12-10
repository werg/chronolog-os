# Native checkpoint pages in Chronolog CAS

[`kernel-checkpoint-cas.mjs`](../experiments/linux-reentry/kernel-checkpoint-cas.mjs)
stores an admitted native checkpoint as ordinary public Chronolog CAS nodes.
Guest memories, private continuation stacks, pending replacement stacks and
executable staging buffers use fixed 64 KiB pages. Equal pages are shared by hash,
including unchanged pages from an earlier checkpoint.

The codec has no acceptance journal, scheduler or effect authority. The ordinary
application checkpoint policy still decides which state is accepted and which CAS
root to retain. The codec returns a root only after writing its complete graph.
Failed writes can leave reusable, unreferenced pure CAS nodes; they cannot return
an accepted successor.

## The graph

The canonical root manifest binds the native machine identity, admission format,
page size, exact full-snapshot byte count and SHA-256 digest, aggregate image/page
counts, a layout descriptor, and the ordered binary-region descriptors.

Every region descriptor records its exact byte length and ordered page references.
Its CAS links retain every distinct page. The root links retain all region
descriptors and the layout descriptor. Repeated page references remain in their
ordered positions even though the CAS link set contains each hash once. A final
partial page has exactly the remaining byte count; it is not padded ambiguously.

The JSON layout keeps the original schema, property order, task IDs, executable
generations, memory IDs, globals, host frames, work ledgers and buffered metadata.
Its binary fields are empty placeholders with paths derived from the fixed native
schema. It is also paged, so large metadata does not require an oversized CAS node.
The codec accepts canonical snapshot strings produced by the automatic adapter;
its successful read returns the exact same full string, not merely an equivalent
JSON object. Noncanonical caller encodings are refused before persistence.

Content equality does not imply memory identity. Two distinct memory IDs can refer
to equal page descriptors and must still become distinct Wasm memories. Several
tasks referring to the same memory ID must still share one memory. Both
relationships remain in the layout unchanged. The separate `signals-exec/v1`
replacement generation is preserved through the same mechanism.

## Admission and hydration

`putNativeCheckpoint(cas, snapshot, admission)` runs the
[native state admission contract](WASM_NATIVE_ADMISSION.md) before writing any CAS
node. The trusted `admission` argument supplies the qualified format, binding,
compiler inventories, boot policy, execution policy and optional tighter limits.
Never obtain those expectations from a received checkpoint manifest.

`readNativeCheckpoint(cas, ref, admission)` captures that receiving policy before
its first asynchronous read. It checks the following before creating any Wasm
object:

1. The root is a bounded, canonical manifest in the public CAS partition and
   matches the expected machine/admission identity.
2. Its links match the complete descriptor inventory. Each descriptor has bounded
   page counts, exact links and a valid byte length. Aggregate counts are checked
   before any image page is hydrated.
3. The bounded layout identifies exactly the expected region paths and sizes.
   Guest memory, control-stack and staging totals obey their separate limits.
   Every path and size is checked before any image region is allocated.
4. Every page hashes to its CAS reference, has no child links and has the exact
   required full or partial size.
5. Reconstructing the canonical full snapshot reproduces its exact byte count and
   digest, and the complete native snapshot passes admission again.

The root manifest is limited to 256 KiB and each region descriptor to 128 KiB.
All image, task, frame and metadata bounds come from the same native admission
policy. Missing pages raise the existing `CasMissingNodeError`, allowing the
application's ordinary CAS recovery path to fetch them and retry. A missing,
private-only, malformed or corrupt graph does not construct an instance or change
the retained predecessor.

The native adapter can then construct a fresh candidate from the returned string:

```js
const saved = await putNativeCheckpoint(cas, machine.snapshot(), admission)
const received = await readNativeCheckpoint(cas, saved.ref, admission)
const candidate = createAutomaticUserMachine(configuration, received)
```

Here `admission` and `configuration` are already qualified against the application's
pinned machine definition. Storing or reading `saved.ref` supplies no independent
evidence that a transition is correct. The surrounding derivation path must still
verify the transition before adopting it.

## Performance boundary

Capture scans every image. The codec converts up to three pages (192 KiB
of raw image bytes) at a time and checks the store once per distinct page
during a capture. It recognizes repeated all-zero pages by byte comparison
and reuses the first digest. Reading checks the exact padded snapshot size
before fetching image pages and retains up to eight frequently repeated
pages within that read. Each occurrence must fit its own region.

`readNativeCheckpointWithStats` reports image page reads, bytes, cache hits
and peak raw chunk size. In the 64-page counter regression, the control
stack adds a 65th logical page. Three reads and 62 cache hits reproduce the
exact image. The source-built gate independently hashes each logical page
of the predecessor and successor and compares every ordered reference.

The chunk bound applies to conversion buffers. A full canonical snapshot,
metadata and guest memory still have separate costs. The capture counter
`imagePageHashBytes` measures page identification, excluding the complete
snapshot digest, node validation and internal CAS hashing. Direct-store
dirty tracking and demand faults remain open.

`putNativeCheckpoint` reports logical page counts, image bytes, new image pages
written and total new CAS nodes. A normal positive counter continuation in the
test suite changes one guest page and writes exactly one new image page. Its
unchanged control image is reused; metadata and descriptor changes still create
their own ordinary CAS nodes. Repeating an identical snapshot creates no new node.

## Tests

```sh
node --test tests/native-snapshot-admission.test.mjs tests/native-checkpoint-cas.test.mjs
```

The tests compare exact snapshots and successors through a fresh CAS instance and
the actual automatic Wasm adapter, including the pristine preboot state before
any guest transition. They cover a larger positive memory image, a 1,024-page
descriptor beyond the default 64 KiB JSON limit, partial metadata pages,
complete DAG reachability, one-page image changes,
unchanged-page reuse, memory aliases, bounds before hydration, missing/corrupt
graphs, public-partition isolation and caller policy changes during an asynchronous
read. Ordinary format validation is separate from the source-built Linux signal
and exec qualification gates; no saved-kernel memory fault control is used.

## Reproduce a source-built Linux measurement

Run the [reentry fixture and continuation gate](WASM_NATIVE_REENTRY.md) first.
Use its own work directory and its clean, frozen upstream compiler checkout. The
[matrix workflow](../.github/workflows/linux-wasm-reentry.yml) selects the signal
fixture's `nestedSignals` checkpoint or the exec fixture's `installedImage`
checkpoint. For example, after generating the signal checkpoint:

```sh
node --max-old-space-size=3072 --expose-gc experiments/linux-reentry/kernel-checkpoint-pages.mjs \
  --fixture signal --work "$REENTRY_WORK" \
  --binaryen "$CHRONOLOG_SOURCE/node_modules/binaryen/index.js" \
  --compiler "$CHRONOLOG_SOURCE/tools/prototypes/compile-native-wasm-continuation.ts" \
  --chronolog "$CHRONOLOG_SOURCE" \
  --checkpoint "$REENTRY_WORK/signal-reentry-nestedSignals-checkpoint.json"
```

For exec, use `--fixture exec` and the corresponding
`exec-reentry-installedImage-checkpoint.json`. The harness checks for two live
nested handlers in the first case. In the second, it checks that one task holds
two distinct executable generations, two distinct memory IDs, and the two
separately pinned prepared programs. Both checks inspect genuine source-built
checkpoints after the qualified adapter has independently checked the machine
binding.

The harness saves the predecessor, writes it again to check reuse, reopens the
store through a fresh CAS, and compares the complete snapshot string. It advances
the retained machine by a 3,072-unit soft quantum under the 1,000,000,000-unit
hard cap, saves that successor, and destroys the instance. A fresh executor must
produce the same outcome and complete successor digest from the rehydrated
predecessor. A cold read of the saved successor checks its bytes a second time.
The evidence includes source, work-meter, prepared-manifest, package-lock and
vendor-pin hashes; the qualified profiles remain bound to their exact compiler,
kernel, application and boot inputs. The generated JSON reports CAS identifiers,
not a publicly hosted copy of the underlying checkpoint data.

### Observed storage and transition results

The [generated nested-signal observation](../experiments/linux-reentry/signal-reentry-checkpoint-pages-observed-result.json)
records 26 tasks, two memories and two live nested signal handlers. Its exact
68,222,436-byte snapshot contains 43,384,832 binary image bytes across memories
and control stacks. The 821 logical pages include the paged layout. The initial
write adds 202 distinct image pages and 393 CAS
nodes in total, including metadata. The 3,072-unit successor adds five image
pages and 12 total nodes. Writing the predecessor again adds zero nodes. The
complete two-root graph has 405 reachable nodes and 24,201,036 raw payload bytes.
The cold successor matches the retained successor's complete SHA-256 digest.

The [generated exec observation](../experiments/linux-reentry/exec-reentry-checkpoint-pages-observed-result.json)
records 27 tasks, four memories and two live nested handlers. Task 26 still
holds executable generation 2 in `user:2` while replacement generation 3 in
`user:3` is installed. These generations use different prepared programs.
The 71,063,462-byte snapshot contains 45,481,984 binary image bytes. Its 854
logical pages add 209 distinct image pages and 406 total CAS nodes. The repeated
write adds zero nodes. The 3,072-unit successor adds five image pages and 12
total nodes; its full cold digest again matches. Both roots together retain
418 reachable nodes with 24,688,206 raw payload bytes.

These measurements count logical 64 KiB page occurrences, including layout pages,
separately from unique new image pages and new graph nodes. Retained payload bytes
sum each reachable node's data once. They exclude link envelopes, database and
compression overhead, and do not measure transfer time or execution speed.

The measured Linux runs use Node 24.22.3 and native compiler revision
`4010cb80952972a1b02feabf90fd71a01c7b8d2c`. The CAS packages are from the clean
Chronolog vendor pin `65440d2e4a51b7a9b41810802d48d7d9e46d2ab6`. Exact source
SHA-256 identities for the implementation in these observations:

| Input | SHA-256 |
| --- | --- |
| Adapter | `b7abcb36d076399fc176eaf9283301a15e4bb287434d607abd31e5cf28a7df19` |
| Snapshot admission | `6bcc4d1b754fe48a16a8022739baa5b8c9cea98c2190d16d7e26c7a04fdbd84e` |
| Page codec | `bd30717ee275adf46107cd66256a137f921045af45e59a2d137ab7a59c489825` |
| Positive page gate | `bf93be191dab0665293a5504b014ce4c1c8bbe4b39f43bf534c7c6005f8e035c` |
| Nested signal machine binding | `a40879ed8751bdbec6438fb9bb808f292786e966d268b9f2e2333ad4869046a8` |
| Nested signal observation | `52f6cb5d111384ff0d1c1c7e63ea7db9168165ee2641c11aff45d5d53cb94cec` |
| Installed exec machine binding | `6ef8562c533508573bf8dbb2f51f20c306826b58babf9d553aa333b591d43501` |
| Installed exec observation | `e4ed68e2c19ac290ead710c26ad5e44903d6e1e261dabe583acd721337ee9aef` |
