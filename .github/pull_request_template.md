## Behavior and invariants

Describe the change, the operation that demonstrates it, and what must remain identical during replay.

## Verification evidence

Give the command or CI run and the result for each affected row. Explain any row outside the change. Record blocked or pending work separately.

| Variant | Evidence |
| --- | --- |
| Inventory, package integrity and portable tests | |
| Bounded models, changed bounds and negative controls | |
| Source mutations and their expected assertion failures | |
| Reentry, stale workers, cancellation and receipt retries | |
| Atomic SQL and drive updates, VFS chaos seeds and restart outcomes | |
| Rust, ARM64 differential, RISC-V native, WASI and Linux | |
| Python, native WASI engines and independent WASI builds | |
| Vendored and upstream Chronolog revisions | |

## Remaining verification

List missing artifacts, skipped tests, failed checks and pending runs. Include a reproducer for any mismatch.
