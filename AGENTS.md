# Working on Chronolog OS

For sandbox setup and image changes start with the [agent guide](docs/AGENTIC_SANDBOX_GUIDE.md). For an existing page use its current URL and inspect the bound image. For a Chronolog update compare the revision in `package.json` (its commit: `node_modules/@chronolog/peer-session/provenance.json`) with the target source. A new runtime pin, a new OS image, and a page upgrade have separate verification steps.

Read [the verification guide](docs/VERIFICATION.md) before changing behavior. Identify the state, outputs, reads, writes, fuel and receipts that must remain identical across execution paths.

1. Reproduce a bug before fixing it. Add a regression test with a concrete expected outcome. For a new behavior, test a successful operation and the nearest rejected or interrupted operation.
2. Run `npm ci --ignore-scripts` on Node 24, then `npm run check` (types, the Chronolog pin and the indexes, under a minute) and `npm test`. One test file: `node scripts/test-strict.ts tests/<name>.test.ts`, which also fetches the OS image's files when the checkout lacks them. Run `npm run test:rust` for Rust changes.
3. Follow the guide for each affected variant. For a transition change, update the bounded model or explain why its state space is unchanged. When changing a guard, charge, receipt or cancellation rule, add a test that fails without the change.
4. Compare retained and restored execution, warm and cold reads, and trusting and executing replicas where applicable. Use a stable operation ID across retries. Compare final outcomes after reopening.
5. Keep checks strict. Provision missing artifacts or run the corresponding workflow. A skipped test, empty suite, compile error, timeout or missing artifact gives no positive evidence. Preserve any failing seed, first mismatching digest and run link.
6. Say which checks you ran and what they returned. Name anything that failed, was skipped or is still running.

Use the comparison workflow to test an upstream change. Update the direct npm `@chronolog/*` pin only for an intentional pin update (`npm run chronolog:pin -- --from-npm <version>`, verified by `npm run chronolog:check`). Keep generated images and toolchains out of commits: after building an image file run `node scripts/pack-os-image.ts`, commit `image-files.json` with the other indexes, and publish the archive it names before the commit is pushed.
