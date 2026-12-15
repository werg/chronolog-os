# Working on Chronolog OS

For sandbox setup and image changes start with the [agent guide](docs/AGENTIC_SANDBOX_GUIDE.md). For an existing page use its current URL and inspect the bound image. For a Chronolog update compare the revision in `vendor/chronolog/PIN.json` with the target source. A new runtime pin, a new OS image, and a page upgrade have separate verification steps.

Read [the verification guide](docs/VERIFICATION.md) before changing behavior. Identify the state, outputs, reads, writes, fuel and receipts that must remain identical across execution paths.

1. Reproduce a bug before fixing it. Add a regression test with a concrete expected outcome. For a new behavior, test a successful operation and the nearest rejected or interrupted operation.
2. Register each new test file in [the inventory](scripts/verification-inventory.mjs). Run `npm ci --ignore-scripts` on Node 24 and `npm test`. Run `npm run test:rust` for Rust changes.
3. Follow the guide for each affected variant. For a transition change, update the bounded model or explain why its state space is unchanged. Add an implementation mutation when changing a guard, charge, receipt or cancellation rule. Require the designated assertion to detect it.
4. Compare retained and restored execution, warm and cold reads, and trusting and executing replicas where applicable. Use a stable operation ID across retries. Compare final outcomes after reopening.
5. Keep checks strict. Provision missing artifacts or run the corresponding workflow. A skipped test, empty suite, compile error, timeout or missing artifact gives no positive evidence. Preserve any failing seed, first mismatching digest and run link.
6. Fill in the PR template with actual commands and results for the current revision. Mark queued or unavailable variants explicitly. Keep a draft while required checks remain unresolved.

Use the comparison workflow to test an upstream change. Refresh the shipping tarballs only for an intentional pin update. Keep generated images, toolchains and mutation copies out of commits.
