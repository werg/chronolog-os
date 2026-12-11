# Chronolog OS verification

A replay must produce the same result, machine state, reads and charges regardless of the engine that ran it or the point where execution resumed. A cancelled operation must never commit a late result. A retry may return a settled receipt again, but must never apply its effects twice.

## Verification refresh

Work is ordered by difficulty, with the least specified execution and recovery properties first.

- [ ] Compare independent execution engines and require real native/portable replay evidence.
- [ ] Check checkpoint restoration, interrupted execution and cold replay with bounded models and implementation tests.
- [ ] Verify cancellation, retries, atomic effects and one settled receipt per operation.
- [ ] Exercise VFS convergence across partitions, lost replies, duplicate submissions and restarts.
- [ ] Inject implementation and model faults and require the intended assertion to catch each one.
- [ ] Check OS compatibility against both vendored Chronolog and the verified upstream revision.
- [ ] Diagnose non-reproducible WASI output and the Linux probe timeout, keeping strict build and replay checks.
- [ ] Make verification variants discoverable and enforce test inventory, skip policy and evidence in CI and agent guidance.

