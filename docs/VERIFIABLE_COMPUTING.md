# Verifiable Computing in Chronolog OS

Chronolog OS turns any Chronolog log into a deterministic, forkable, content-addressed computer whose state transitions live inside signed reducers (`os/<name>` on `wasi-proc-v3` and `chronolog/proc-tree`). This specification defines the complete **verifiable computing architecture** — spanning the 3-phase proving stack, verified on-log UI publications, live on-log agent axioms, first-class OS ↔ `chronolog-ledger` interoperability, and the breaking adaptation contract for upstream `@chronolog/*` and downstream `chronolog-ledger` / `tendriller`.

---

## 1. Threat Model & Trust Tiers

### 1.1 Threat Model

Every OS derivation is a pure function of its admitted WebAssembly program, arguments, environment, stdin, deterministic clock/entropy, and observed read set (drive entries, topic queries, and admitted CAS nodes). The verifiable computing architecture defends against four adversary classes:

1. **Dishonest Attestor / Prover:** Submits a fabricated execution output, forged read set, tampered post-state root, or stale/untrusted verifying key (`vkHash` / `imageId`). Defeated by deterministic re-execution, ZK receipt verification against pinned verifying keys, or O(log N) interactive quantum bisection.
2. **Compromised Hardware Enclave:** Extracts or abuses a hardware TEE signing key (Intel TDX, AMD SEV-SNP, AWS Nitro, ARM CCA) to sign a wrong output. Because Chronolog execution is bit-exact deterministic, **any replica** can overturn a dishonest TEE quote with a canonical execution witness or ZK proof and permanently quarantine the compromised measurement / signing key.
3. **Supply-Chain & Environment Drift:** Attempts to swap a tool binary, mutate an OS image, inject unverified host mounts, or upgrade a reducer without passing property verification or rebuild quorums. Defeated by content-addressed `chronolog-verifiable-env/v1` manifests, `verifyUpgradeCertificate`, and recursive `chronolog-artifact-provenance/v1` DAGs.
4. **External Data Spoofing & Credential Leakage:** Attempts to forge an upstream HTTP API/oracle response entering a ledger or OS job, or leak bearer tokens / cookies into a public log. Defeated by zkTLS / MPC-TLS authenticated HTTP receipts with selective transcript redaction (`chronolog-zktls-receipt/v1` + `chronolog-redacted-transcript/v1`).

### 1.2 Trust Tiers

Applications and replicas select the exact assurance level per workload rather than paying worst-case ZK proving cost for every command.

| Trust Tier | Primary Evidence | Verification Cost | Soundness Assumption | Primary Module(s) |
| :--- | :--- | :--- | :--- | :--- |
| `optimistic-signed` | ML-DSA-65 signed execution claim (`attest: 'deferred'` / `attest: true`) | ~1 ms signature check + read-set check | Trust in claimed signer(s) or audit sampling (`auditSampleRate`) | `@chronolog/peer-session`, `os.ts` |
| `dual-engine` | Independent replay across JS/Wasm reference engine and native Cranelift jet | Full replay (local) | No shared bug across two distinct execution engines | `jets.ts`, `verifiable-dispute.ts` |
| `build-quorum` | M-of-N distinct post-quantum ML-DSA-65 attestations (`chronolog-quorum-cert/v1`, `chronolog-attestation/v1`) | O(M) ML-DSA-65 verifications | At least 1 honest signer in every quorum threshold | `verifiable-circuits.ts`, `release-trust.ts` |
| `tee-attested` | Hardware TEE quote (`chronolog-tee-attestation/v1`) bound to `(drvHash, envRoot, outputRef, readsRoot)` + deterministic overturn registry | ~2 ms quote + TCB policy + quarantine check | Hardware TCB **plus** optimistic deterministic fraud-proof overturn | `verifiable-tee.ts` |
| `optimistic-challengeable` | Signed claim backed by Merkle-committed quantum trace (`chronolog-quantum-trace/v1`) & O(log N) bisection | O(1) optimistic; O(log N) rounds + 1 quantum step on dispute | 1-of-N honest watcher with dispute window | `verifiable-dispute.ts` |
| `zk-single` | Single-run RISC Zero or SP1 Hypercube `chronolog-wasi-process-proof/v2` | ~100 ms native / ~70 M fuel in-process | Cryptographic STARK soundness + pinned guest VK | `zk.ts`, `@chronolog/peer-session/proofs` |
| `zk-batch` | Recursive N-to-1 SP1 Hypercube `WasiProcessBatchProof` (1..64 runs folded under `WASI_SP1_AGGREGATOR_VK`) | Constant O(1) per batch | Cryptographic STARK recursion soundness | `zk.ts` |
| `zk-chain` | Multi-quantum continuation `WasiProcessChainProof` proving contiguous 4 KiB Merkle RAM + checkpoint transitions | Constant O(1) across K quanta | Cryptographic STARK soundness + Merkle RAM binding | `zk.ts` |
| `plonky3-stark` | Browser-native zero-FS Plonky3 BLAKE3 STARK (`chronolog-zk-seat-exec/v1`) + Merkle state/ledger circuits | Milliseconds in browser / Worker WASM | Cryptographic BLAKE3 STARK soundness (zero-knowledge seat privacy) | `verifiable-circuits.ts`, `@chronolog/peer-session/zk-seat` |

---

## 2. Trusted Primitives & Minimal TCB

### 2.1 Closing the 8 Runtime/Guest Divergences (`wasm-admit.ts`)

As documented in [ZK_PROCESSES.md](ZK_PROCESSES.md#what-verified-means), an arbitrary `wasi-proc-v3` binary can exhibit 8 known divergences between Chronolog's host runtime and the pinned ZK proof guests. `packages/wasm-os/src/wasm-admit.ts` closes every one of them statically at admission time via two strict profiles:

- **`'verifiable'`** (RISC Zero + SP1 portable subset): allows only WASI Preview 1 plus `RISC0_PROVABLE_PROC_IMPORTS`.
- **`'verifiable-sp1'`** (SP1 Hypercube extended subset): adds `SP1_EXTRA_PROC_IMPORTS` (`chronolog_proc.zk_verify`, `chronolog_proc.deflate_raw`, `chronolog_proc.inflate_raw`, `chronolog_proc.cas_get`, `chronolog_proc.cas_put`), matching `allowSp1HostImports: true`.

`admitVerifiableProgram(bytes, options)` enforces all 8 closure invariants before a binary can enter a verifiable environment or direct-exec lane:

| # | Known Runtime vs. Guest Divergence | Admission / Direct-Exec Closure |
| :--- | :--- | :--- |
| 1 | Dynamic linking (`env.dlopen`) | Statically rejected by `'verifiable'` / `'verifiable-sp1'` import allow-list. |
| 2 | Over compile budget (`wasi:module_too_complex`) | Checked deterministically at admission via `instrumentWasmModule` + compile cost report. |
| 3 | Log-mounted virtual files (`/src`, `/db`, `/www`, `/proc`, `/sys`) | Disallowed by default in `DEFAULT_VERIFIABLE_MOUNT_POLICY` (`allowLogQueries: false`); log answers enter strictly via explicit recorded query/read sets when opted in. |
| 4 | Listing `/dev` or opening `/dev/chronolog` | Direct-exec lane (`verifiable-lane.ts`) runs without shell `/dev/chronolog` mounts. |
| 5 | Single stream write past 4 MiB (`wasi:output_too_large`) | Enforced uniformly at `VERIFIABLE_MAX_OUTPUT_BYTES = 4 * 1024 * 1024` across host and guest. |
| 6 | File write past run memory limit | Enforced uniformly against `VERIFIABLE_DEFAULT_MAX_MEMORY_BYTES` (default 64 MiB) and declared per-package `maxMemoryBytes`. |
| 7 | Missing exported `memory` while calling memory-using import | Statically rejected at admission (`admitWasmProgram` requires exported linear `memory`). |
| 8 | 129th child spawn fuel drift | Bounded by explicit fuel and single-run/direct-exec verifiable lane profiles (or SP1 reference guest parity). |

### 2.2 Direct-Exec Verifiable Lane & 4 KiB Merkle Commitments (`verifiable-lane.ts`)

Shell pipelines introduce unnecessary indirection when proving deterministic compute kernels (pricing engines, ledger clearing rules, batch verifiers). `packages/wasm-os/src/verifiable-lane.ts` provides a direct-exec lane bypassing `chronolog-shell.wasm`:

- **`runVerifiableProgram(options)`**: admits the Wasm module under `'verifiable'` or `'verifiable-sp1'`, executes it directly over `wasi-proc-v3` with explicit `args`, `env`, `stdin`, `maxFuel` (`DEFAULT_VERIFIABLE_MAX_FUEL = 500_000_000`), and `maxMemoryBytes`, and produces a canonical `VerifiableExecutionReceipt` (`chronolog-verifiable-receipt/v1`).
- **`buildVerifiableTranscript` / `verifyVerifiableTranscript`** (`chronolog-verifiable-transcript/v1`): commits every input, observed drive/topic/CAS read, staged drive/topic write, exit status, and fuel consumption into a deterministic Merkle transcript with per-read inclusion proofs (`getReadInclusionProof` / `verifyReadInclusionProof`).
- **`computeMerkleRamRoot4KiB(bytes)`**: partitions linear memory into 4 KiB (`MERKLE_PAGE_BYTES = 4096`) pages and computes the canonical Merkle RAM root matching Chronolog's resumable continuation checkpoints and SP1 multi-quantum state commitments.

---

## 3. Phase 1 — SP1 Hypercube Mode B AOT, Batch/Chain Recursion & On-Log Proof Adoption

Phase 1 upgrades `packages/wasm-os/src/zk.ts` and `packages/wasm-os/src/cli.ts` to expose Chronolog 0.7.0's full **SP1 Hypercube v6.10.0 RV64IM** proving stack alongside RISC Zero 3.1.

### 3.1 Pinned SP1 Hypercube Guest Artifacts

Chronolog 0.7.0 pins five SP1 Hypercube RV64IM guest artifacts (`@chronolog/materializer` `sp1-guest-artifacts`):

1. **Universal Reference Guest (`WASI_SP1_REFERENCE_VK`)**: interprets any admitted Wasm module under a single pinned VK with zero `trustedJetImages` allow-list.
2. **Mode B AOT Base Host (`WASI_SP1_BASE_ELF_SHA256`)**: `#![no_std]` single-pass Wasm-to-RV64IM compiler stamps a Wasm module directly into the pinned base host ELF in ~1 ms, avoiding LLVM/C-toolchain nondeterminism and producing a per-module KoalaBear verifying key (`vkHash`).
3. **Proof-Carrying Mode B Compiler (`WASI_SP1_COMPILER_VK`)**: proves inside SP1 that a given `(baseHost, compiler, modules, maxMemoryBytes)` compiled to `stampedElfSha256`, yielding a `WasiSp1CompileProof` (`chronolog-wasi-sp1-compile-proof/v1`, journal `chronolog-wasi-sp1-compile/v1`).
4. **Recursive N-to-1 Aggregator (`WASI_SP1_AGGREGATOR_VK`)**: folds 1..64 individual `WasiProcessProof` receipts into a single constant-size `WasiProcessBatchProof`, or folds K contiguous quantum steps into one `WasiProcessChainProof`.
5. **Merkle-Paged Quantum Guests (`WASI_SP1_QUANTUM_VK` & `WASI_SP1_QUANTUM_AOT_BASE_ELF_SHA256`)**: prove individual 4 KiB Merkle-paged continuation steps over `chronolog-continuation-sp1-state/v1` commitments (`startRamRoot`, `startCheckpointRoot` -> `endRamRoot`, `endCheckpointRoot`).

### 3.2 Proving, Verification & `allowSp1HostImports`

`packages/wasm-os/src/zk.ts` provides a uniform client and verification API over warm `wasi-sp1-prover serve` workers (`connectSp1Prover`):

- **Single run**: `proveProcessSp1` / `verifyProcessProof` (`chronolog-wasi-process-proof/v2`), supporting `allowSp1HostImports: true` to record admitted CAS nodes (`cas_get`/`cas_put`), raw deflate/inflate, and nested `zk_verify` inside the SP1 witness.
- **Batch recursion**: `proveProcessBatchSp1` / `verifyProcessBatchBundle` (`WasiProcessBatchProof`), verifying up to 64 runs in one receipt check.
- **Multi-quantum chains**: `proveQuantumChainSp1` / `verifyProcessChainBundle` (`WasiProcessChainProof`), proving long-running continuations without re-executing a single Wasm instruction on verifying replicas.
- **Proof-carrying AOT compilation**: `proveCompileSp1` / `verifyCompileProofBundle` (`WasiSp1CompileProof`), eliminating manual trust in AOT compiler runners.

### 3.3 On-Log VK Attestations & `LogSession` `basis: 'proven'`

Mode B AOT produces a per-module `vkHash`. Instead of distributing manual `trustedJetImages` allow-lists out-of-band:

- Builders sign `chronolog-wasi-sp1-vk/v1` build claims via `signSp1VkClaim` (wrapping Chronolog's `signWasiSp1VkAttestation`) binding `(baseHost, compiler, modules, maxMemoryBytes)` -> `vkHash` under post-quantum ML-DSA-65.
- Replicas verify VK trust via `verifySp1VkClaim` / `checkSp1BuildTrust` (supporting threshold `vkThreshold` distinct trusted VK signers, `compileProofs` + `trustedVkBindings`, or explicit `trustedJetImages`). Any replica can audit a dishonest VK attestation by re-stamping locally in ~1 ms.
- `buildSessionDeriveProofConfig` wires trusted VKs, VK attestations, compile proofs, and an optional warm SP1 prover URL directly into Chronolog's `LogSession` derivation policy, allowing replicas to adopt verified proofs with **`basis: 'proven'`** instead of re-executing or trusting an unproved claim.

### 3.4 CLI Surface (`packages/wasm-os/src/cli.ts`)

```sh
# Admission check against strict verifiable profiles
chronolog zk check-admit [--profile verifiable|verifiable-sp1] <module.wasm|starter-package>

# RISC Zero proving (owner-run native prover)
chronolog zk prove [--jet] [--stdin file] [--env K=V]... [--fuel N] [--memory N] [--out proof.json] -- <module> [args...]

# SP1 Hypercube proving via warm worker
chronolog zk health [--prover-url url] [--token tok]
chronolog zk prove-sp1 [--prover-url url] [--token tok] [--allow-sp1-imports] [--stdin file] \
  [--env K=V]... [--fuel N] [--memory N] [--salt hex] [--out proof.json] -- <module> [args...]

# Auto-detecting verification (process/batch/chain/compile ZK proofs, TEE quotes, ledger transitions, quorum certs)
chronolog zk verify <bundle.json> [--jet-image hex] [--trusted-key id]... [--measurement hex]... \
  [--trusted-signer id]... [--threshold N] [--expect-pre-root hex]
chronolog zk verify-batch <batch-bundle.json>
chronolog zk verify-chain <chain-bundle.json>
chronolog zk verify-compile <compile-bundle.json>
```

---

## 4. Phase 2 — Verifiable Environments, Provenance DAGs, Upgrade Gates & Quantum Bisection

Phase 2 ensures that *what* runs is as verifiable as *how* it ran, and gives optimistic deployments a sub-linear cryptographic dispute fallback.

### 4.1 Content-Addressed Verifiable Environments (`verifiable-env.ts`)

`chronolog-verifiable-env/v1` locks an entire OS compute environment into a single canonical Merkle digest (`envRoot = computeVerifiableEnvRoot(manifest)`):

- **Deterministic manifest (`VerifiableEnvManifest`)**: pins every Wasm package by CAS ref, lowered/admitted hash, compile cost, per-package `VerifiablePackageLimits`, global `VerifiableEnvLimits`, strict `VerifiableEnvMountPolicy` (disabling ambient host mounts, `/dev/chronolog`, and network egress by default), and optional SP1 Mode B `vkHash` records.
- **Lifecycle**: `createVerifiableEnv` admits every binary through `admitVerifiableProgram`, stores the manifest and links in CAS (`collectManifestLinks`), and returns `{ envRoot, manifest }`. `readVerifiableEnv` and `verifyVerifiableEnv` re-verify every CAS link, admission invariant, and digest before execution.
- **Signed environment attestations** (`chronolog-verifiable-env-attestation/v1`): `signVerifiableEnvAttestation` / `verifyVerifiableEnvAttestation` attach ML-DSA-65 `'build'`, `'vk'`, or `'audit'` attestations directly to an `envRoot`.

### 4.2 Upgrade Gate (`chronolog-verifiable-upgrade/v1`)

Before a high-assurance log (such as `chronolog-ledger`) rebinds a reducer or upgrades an environment, `buildVerifiableUpgradeCertificate` and `verifyUpgradeCertificate` enforce a composable three-pillar **Upgrade Gate**:

1. **Formal Property Verification (`verifyReducerPackage`)**: records `PropertyVerificationRecord` verdicts (`'proved'`, `'passed-bounded'`, `'refuted'`, `'inconclusive'`) against the candidate reducer package.
2. **Reproducible Build Quorum**: requires M-of-N distinct trusted builders to attest the exact `drvRef` -> `outputRef` rebuild under `chronolog-attestation/v1`.
3. **Environment & SP1 VK Attestations**: verifies ML-DSA-65 signed `chronolog-verifiable-env-attestation/v1` records (`trustedEnvSigners`, `minEnvAttestations`, `requiredEnvAttestationKinds`, `expectedSp1VkHash`) binding the new `envRoot` and its Mode B AOT verifying keys.

### 4.3 Artifact Provenance DAGs & SLSA v1 / in-toto v1 Export

- **Recursive Provenance DAG (`chronolog-artifact-provenance/v1`)**: `putArtifactProvenance` stores a content-addressed provenance node linking each output artifact to its input artifacts, `envRoot`, and typed `ArtifactEvidence` (`zk-execution`, `zk-compile`, `build-quorum`, `property-check`, `tee-attestation`, `zktls-origin`, `signed-run`).
- **Assurance Lattice (`AssuranceTier`)**: `verifyArtifactProvenance` walks the entire transitive DAG and computes the weakest-link effective assurance tier (`'zk-proven' > 'tee-attested' > 'build-quorum' > 'signed' > 'unverified'`) via `compareAssuranceTiers`, rejecting any lineage containing an unverified or revoked dependency.
- **External Standards Export**: `exportInTotoStatement` projects any `VerifiableArtifactProvenance` node into a standards-compliant **in-toto Statement v1** (`https://in-toto.io/Statement/v1`) carrying a **SLSA Provenance v1** predicate (`https://slsa.dev/provenance/v1`) for external auditors and CI pipelines.

### 4.4 O(log N) Quantum-Bisection Optimistic + ZK Dispute Protocol (`verifiable-dispute.ts`)

Long-running computations (thousands of 4 KiB Merkle-paged quanta) are expensive to prove upfront when all participants are honest. `packages/wasm-os/src/verifiable-dispute.ts` implements an interactive **O(log N) bisection game** over `chronolog-quantum-trace/v1` commitments:

```mermaid
sequenceDiagram
    participant D as Defender (Attestor)
    participant C as Challenger (Watcher)
    participant V as Verifier (ZK / Canonical / Dual-Engine)
    Note over D,C: Trace has N quanta [0 .. N], committed via TraceMerkleTree
    C->>D: openQuantumDispute(claimedRoot, disputedEndStep=N)
    loop O(log2 N) rounds until right - left == 1
        D->>C: submitMidpointCommitment(mid, QuantumStepCommitment, MerkleProof)
        C->>D: submitBisectionChoice('left' if mid differs else 'right')
    end
    Note over D,C: Narrowed to single contested quantum step [k -> k+1]
    D->>V: resolveLeafDispute(step k -> k+1, LeafProofKind)
    V-->>D: SignedDisputeVerdict (winner, loser, proofKind)
```

- **Committed trace**: `buildTraceMerkleTree` commits every `QuantumStepCommitment` (`stepIndex`, `ramRoot`, `checkpointRoot`, `fuelUsed`, `ioDigest`) into a binary Merkle tree (`verifyTraceStepProof`).
- **Signed protocol moves**: every move (`openQuantumDispute`, `submitMidpointCommitment`, `submitBisectionChoice`) is signed under ML-DSA-65 (`signDisputeMove` / `disputeMoveMessage`) with deterministic `computeDisputeId`.
- **Single-step leaf resolution**: once `[left, right]` narrows to a single quantum (`right - left === 1`), `resolveLeafDispute` verifies **only that one step** via `'zk-quantum-step'` (one SP1 quantum proof), `'canonical-execution'`, or `'dual-engine'`.
- **Liveness**: `resolveDisputeTimeout` awards a deterministic `'timeout'` verdict if the party whose turn it is stalls past the deadline. `signDisputeVerdict` / `verifyDisputeVerdict` produce a portable `chronolog-dispute-verdict/v1` record usable for slashing or quarantine.

---

## 5. Phase 3 — Hardware TEEs, zkTLS HTTP, Browser-Native Plonky3 Circuits & Unified Coprocessor SDK

Phase 3 completes the architecture for real-world financial and multi-party deployments where external data, low-latency confidential execution, and browser-native zero-knowledge verification intersect.

### 5.1 Hardware TEE Attestation with Deterministic Overturn (`verifiable-tee.ts`)

`packages/wasm-os/src/verifiable-tee.ts` treats hardware enclaves as **optimistically fast, deterministically falsifiable executors** rather than an unquestionable root of trust:

- **Supported Platforms (`TEE_PLATFORMS`)**: `intel-tdx`, `amd-sev-snp`, `aws-nitro`, `arm-cca` (plus explicit test/dev bindings).
- **Cryptographic Report Binding (`computeTeeReportData`)**: binds the hardware quote's `reportData` field to the exact Chronolog derivation tuple `(drvHash, envRoot, preStateRoot, postStateRoot, outputRef, readsRoot, nonce)`. A quote cannot be replayed across different inputs, environments, or state cuts.
- **Policy Enforcement (`verifyTeeAttestation`)**: validates the quote signature (`chronolog-tee-attestation/v1`), platform allow-list, pinned enclave measurement (`measurementHex`), minimum `TeeTcbStatus` (`up-to-date`, `sw-hardening-needed`, etc.), freshness window, and quarantine status.
- **Deterministic Overturn & Quarantine (`chronolog-tee-overturn/v1`)**: because the same derivation can always be replayed deterministically or proved in SP1, `challengeTeeAttestation` + `verifyTeeOverturn` allow any peer to publish a `TeeOverturnEvidence` (`'canonical-execution'` or `'zk-proof'`) proving that a signed TEE quote attested an output contradicting the canonical execution of `(drvHash, envRoot)`. Recording a verified overturn in `TeeQuarantineRegistry` permanently quarantines the offending signing key and/or enclave measurement across all subsequent verifications.

### 5.2 zkTLS / MPC-TLS Authenticated HTTP Receipts (`verifiable-http.ts`)

External market data, bank webhooks, and compliance APIs cannot enter a verifiable ledger on an unverified host's say-so. `packages/wasm-os/src/verifiable-http.ts` provides authenticated HTTP provenance with privacy-preserving redaction:

- **Selective Transcript Redaction (`chronolog-redacted-transcript/v1`)**: `createRedactedTranscript` splits raw HTTP request/response bytes into `RevealedTranscriptChunk` and `RedactedTranscriptChunk` (SHA-256 hash + byte length of hidden ranges such as `Authorization:` headers, API keys, or cookies) while preserving the exact full-transcript commitment. `verifyRedactedTranscript` checks chunk continuity and commitment integrity, and `hasUnredactedCredentials` acts as a defense-in-depth guard preventing accidental secret publication onto a Chronolog log.
- **Authenticated Origin Receipts (`chronolog-zktls-receipt/v1`)**: `signHttpOriginProof` / `attachHttpOriginProof` / `verifyHttpOriginReceipt` bind an MPC-TLS notary, zkTLS prover (`tlsnotary`, `reclaim`, `opacity`, `deca`, or custom `HttpOriginProofProvider`), TLS server identity (`serverName`, certificate chain digest), timestamp, and redacted request/response commitments to an OS HTTP gateway receipt (`HttpOriginTrustPolicy`).

### 5.3 Browser-Native Cryptographic Circuits (`verifiable-circuits.ts`)

`packages/wasm-os/src/verifiable-circuits.ts` is **100% browser-safe** (zero `node:*` imports; WebCrypto SHA-256 + `@chronolog/peer-session/*` WASM only) and provides four core primitives directly usable in browsers, Workers, and `chronolog-ledger`:

1. **Merkle State Inclusion & Read-Set Verification (`chronolog-merkle-state/v1`)**:
   - `buildStateMerkleTree(entries)`: canonical UTF-16 key ordering, domain-separated leaf (`chronolog/state-leaf/v1:`), internal node (`chronolog/state-node/v1:`), and empty root (`chronolog/state-empty/v1`) SHA-256 hashing with odd-node promotion (immune to duplicate-leaf second-preimage attacks).
   - `verifyStateInclusionProof(root, key, value, proof)`: O(log N) inclusion check enforcing canonical tree shape for `(index, count)`.
   - `verifyReadSetAgainstStateRoot(stateRoot, reads)`: batch-verifies every read observed by an OS or ledger derivation against an authoritative state root.
2. **ML-DSA-65 Quorum Attestation Certificates (`chronolog-quorum-cert/v1`)**:
   - `createQuorumCertificate({ domain, statement, signers })`: signs `'chronolog/quorum/v1:' + domain + ':' + canonicalJson(statement)` using post-quantum ML-DSA-65 (`@chronolog/peer-session/signing`), deduplicating by principal ID.
   - `verifyQuorumCertificate(cert, { expectedDomain?, expectedStatement?, trustedPrincipals, threshold })`: verifies statement digest, rejects duplicate signers, ignores untrusted co-signers, checks every trusted signature via `verifyMLDSA65`, and enforces `validSigners.length >= threshold`.
3. **Real Plonky3 BLAKE3 STARK Anonymous Execution Authorization (`chronolog-zk-seat-exec/v1`)**:
   - Wraps `@chronolog/peer-session/zk-seat` (zero-filesystem Plonky3 BLAKE3 STARK WASM module `zk-seat.wasm`).
   - `proveAnonymousExecutionRight` and `verifyAnonymousExecutionRight` bind a participant's Chronolog authority seat proof (over an `AuthorityTree` `seatsRoot` and `cohortsMask`) to a specific OS / ledger execution commitment (`challengeNonce` = `drvHash`, `envRoot`, or `preStateRoot`, plus `action: 'vote' | 'allowance' | 'sign_in'`, `place`, `facetSlot`, `devicePublicKeyHash`, `capsHash`).
   - Produces an unlinkable 32-byte `mark` and deterministic RFC 9562 UUIDv8 `pseudonymUuid` (`markToUuid`), enabling anonymous ledger approvals and execution authorizations completely inside the browser without revealing which seat signed.
4. **Verifiable Double-Entry Ledger Transition Primitive (`chronolog-ledger-transition/v1`)**:
   - `proveLedgerTransition({ preBalances, postings, saltHex?, allowNegativeAccounts? })`: operates on exact integer minor units (`bigint` / canonical decimal strings), enforces strict per-asset double-entry conservation (`sum(delta) === 0n`, throwing `LEDGER_UNBALANCED:<asset>`), enforces non-negative post-balances outside `allowNegativeAccounts` (throwing `LEDGER_NEGATIVE_BALANCE:<account>:<asset>`), commits pre- and post-state into `buildStateMerkleTree`, and emits a compact O(T log N) `LedgerTransitionWitness` disclosing only touched accounts plus a salted `commitmentDigest`.
   - `verifyLedgerTransition(witness, { expectPreStateRoot?, allowNegativeAccounts? })`: independently verifies double-entry conservation, pre- and post-balance Merkle inclusion proofs, exact per-asset arithmetic without untouched-asset drift, **Merkle frame preservation** (recomputing the unique post-state root from touched post-leaves and proven untouched pre-siblings to guarantee zero silent modification of untouched accounts), and `commitmentDigest` recomputation.

### 5.4 Unified `@chronolog/wasm-os/verifiable` Coprocessor SDK for `chronolog-ledger`

All three phases compose cleanly for a `chronolog-ledger` consumer:

```mermaid
flowchart LR
    A["1. Anonymous Auth\nPlonky3 zk-seat\n(verifiable-circuits.ts)"] --> B["2. Verifiable Env\nenvRoot + Upgrade Gate\n(verifiable-env.ts)"]
    H["External Feed\nzkTLS Redacted HTTP\n(verifiable-http.ts)"] --> B
    B --> C["3. Direct-Exec / Coprocessor\nwasi-proc-v3\n(verifiable-lane.ts)"]
    C --> D{"Trust Tier Selection"}
    D -->|Fast Confidential| T["TEE Quote +\nDeterministic Overturn\n(verifiable-tee.ts)"]
    D -->|Optimistic| O["Quantum Trace +\nO(log N) Bisection\n(verifiable-dispute.ts)"]
    D -->|Succinct ZK| Z["SP1 Hypercube\nSingle / Batch / Chain\n(zk.ts)"]
    T --> L["4. Ledger Transition + Quorum\nDouble-Entry Merkle Witness\n(verifiable-circuits.ts)"]
    O --> L
    Z --> L
    L --> P["5. Provenance DAG & SLSA Export\nchronolog-artifact-provenance/v1\n(verifiable-env.ts)"]
```

A typical `chronolog-ledger` settlement flow combines:
1. **Authorization**: Browser client proves seat eligibility bound to `challengeNonce = envRoot` via `proveAnonymousExecutionRight` (Plonky3 STARK).
2. **External Inputs**: Any oracle/FX quote arrives with a `chronolog-zktls-receipt/v1` verified by `verifyHttpOriginReceipt` and guaranteed secret-free by `hasUnredactedCredentials === false`.
3. **Deterministic Execution**: The clearing Wasm module is admitted under `'verifiable-sp1'` (`admitVerifiableProgram`), pinned inside `chronolog-verifiable-env/v1` (`verifyVerifiableEnv`), and executed via `runVerifiableProgram`.
4. **Proof / Attestation**: Depending on transaction value and latency budget, the result is backed by an ML-DSA-65 quorum (`createQuorumCertificate`), a hardware TEE quote (`signTeeAttestation`, overturnable via `challengeTeeAttestation`), an optimistic quantum trace (`buildTraceMerkleTree`, disputable via `runInteractiveBisection`), or an SP1 Hypercube proof (`proveProcessSp1` / `proveProcessBatchSp1` / `proveQuantumChainSp1`).
5. **Accounting & Audit**: `proveLedgerTransition` + `verifyLedgerTransition` verify exact multi-asset double-entry conservation and Merkle frame preservation across `(preStateRoot -> postStateRoot)`, and `putArtifactProvenance` + `exportInTotoStatement` record the complete verifiable lineage for auditors.

---

## 6. Verification & Test Suite Matrix

Every layer is backed by strict, zero-skip unit and integration tests under `tests/`:

| Phase / Layer | Module(s) | Test Suite | What Is Verified |
| :--- | :--- | :--- | :--- |
| TCB & Direct-Exec | `wasm-admit.ts`, `verifiable-lane.ts` | `tests/verifiable-lane.test.ts` | `'verifiable'` / `'verifiable-sp1'` profiles, all 8 divergence closures, 4 KiB Merkle RAM root, transcript & read-set proofs |
| Verifiable Defaults | `wasm-admit.ts`, `http.ts`, `cli.ts` | `tests/verifiable-defaults.test.ts` | `assessWasmVerifiability`, compile-budget/memory diagnostics, native `originProof` & `verifyGatewayReceipt`, auto-detecting `chronolog zk verify` |
| Phase 1 — ZK & SP1 | `zk.ts`, `cli.ts` | `tests/zk-processes.test.ts`, `tests/zk-sp1-full.test.ts` | RISC Zero + SP1 reference/AOT/batch/chain/compile proofs, `allowSp1HostImports`, VK attestations, `LogSession` `basis: 'proven'` |
| Phase 2 — Env & Provenance | `verifiable-env.ts` | `tests/verifiable-env.test.ts` | `envRoot` determinism, mount/limit guards, upgrade gate (`verifyReducerPackage` + quorum + VK), provenance DAG lattice, SLSA/in-toto export |
| Phase 2 — Bisection | `verifiable-dispute.ts` | `tests/verifiable-dispute.test.ts` | O(log N) interactive bisection over Merkle quantum traces, single-step leaf verification, timeout verdicts, ML-DSA-65 signed moves & verdicts |
| Phase 3A — TEE & zkTLS | `verifiable-tee.ts`, `verifiable-http.ts` | `tests/verifiable-tee-http.test.ts` | TDX/SEV-SNP/Nitro/CCA reportData binding, policy checks, deterministic overturn + `TeeQuarantineRegistry`, zkTLS receipts, selective redaction & credential leak detection |
| Phase 3B — Browser Circuits | `verifiable-circuits.ts` | `tests/verifiable-circuits.test.ts` | Merkle state inclusion (0, 1, 17 leaves), ML-DSA-65 quorum certificates, real Plonky3 BLAKE3 STARK `zk-seat` proving & verification, double-entry ledger conservation + Merkle frame preservation |
| Verified UI Builds | `verifiable-ui.ts`, `preview.ts` | `tests/verifiable-ui.test.ts` | `chronolog-verified-ui-build/v1`, strict CSP/SRI static HTML audit, ML-DSA-65 builder quorum, TEE/ZK/`zk-seat` approvals, ledger anchors, `readVerifiedPreviewTree` |
| Live Agent Axioms | `verifiable-agents.ts` | `tests/verifiable-agents.test.ts` | Governance-signed `chronolog-agent-axioms/v1`, execution/ledger/inference/Wasm-predicate enforcement, `AxiomConformanceCertificate`, hash-chained `chronolog-agent-session/v1` & mid-session upgrades |
| OS ↔ Ledger Interop | `os-topic.ts`, `os-browser.ts`, `proc-tree-topic.ts`, `verifiable-ledger.ts`, `chronolog.py` | `tests/os-ledger-interop.test.ts` | `ledger`/`ledger/<name>` atomic writes, `bindOsLedgerTopic`, `chronolog-run-verification/v1`, `{ query: 'trace', pid }`, `chronolog-ledger-compute/v1` (`createLedgerOsBridge`), Python `ledger_*` helpers |

Run focused verification on Node 24:

```sh
node scripts/test-strict.ts tests/verifiable-circuits.test.ts
node scripts/test-strict.ts tests/verifiable-ui.test.ts
node scripts/test-strict.ts tests/verifiable-agents.test.ts
node scripts/test-strict.ts tests/verifiable-defaults.test.ts
node scripts/test-strict.ts tests/os-ledger-interop.test.ts
npm run typecheck
npm run chronolog:check
```

---

## 7. Verified UI Builds & On-Log Publications (`verifiable-ui.ts`, `preview.ts`)

On-log applications publish browser UIs through `$publications` and staged preview trees (`.chronolog/previews/<branch>.json`). Without cryptographic build verification, a compromised host or build runner could serve tampered JavaScript that steals user keys or displays forged ledger balances even when backend reducers are formally verified. `packages/wasm-os/src/verifiable-ui.ts` (100% browser-safe) and `packages/wasm-os/src/preview.ts` close this UI trust gap fail-closed.

### 7.1 `chronolog-verified-ui-build/v1` Publication Contract

`chronolog-verified-ui-build/v1` (`VERIFIED_UI_BUILD_FORMAT`) cryptographically binds the build inputs to the exact published asset tree and its governance approvals:

`(sourceRoot, envRoot, builderPackage, buildCommand)` -> `(uiTreeRoot, per-file SHA-256 + SRI hashes, strict CSP, reducerRef, propertyVerdictRef, ledgerAnchor)`

- **Canonical digest (`computeUiBuildDigest`)**: hashes `'chronolog/verified-ui-build/v1:' + canonicalJson(core)` independently of attached evidence so multiple verifiers and signers attest the exact same `uiBuildDigest`.
- **Creation & evidence attachment**:
  - `createVerifiedUiBuild(cas, options)` audits every file via `auditUiBundleFiles`, stores the asset tree in CAS (`uiTreeRoot = putTreeDag`), computes per-file `{ bytes, sha256, sri }` (`sriMap`), optionally signs an ML-DSA-65 builder quorum certificate over `verifiedUiQuorumStatement` (`domain: 'chronolog/verified-ui-build/v1'`), and stores the `VerifiedUiBuildManifest` in CAS (`manifestRef`).
  - `attachVerifiedUiEvidence(cas, manifestOrRef, evidence)` appends additional proofs without altering `uiBuildDigest`.
- **Mandatory fail-closed activation (`verifyUiPublication`)**: before any browser, preview host, or `$publications` loader activates a UI bundle, `verifyUiPublication(cas, manifestOrRef, policy)` enforces:
  1. **Manifest & tree integrity**: recomputes `uiBuildDigest`, verifies `uiTreeRoot` in CAS, and checks every file's byte length, SHA-256, and `sha256-<base64>` SRI digest (`checks.manifestIntegrity`, `checks.treeAndSri`).
  2. **Builder environment binding**: optionally re-verifies `envRoot` in CAS via `verifyVerifiableEnv` (`verifyEnv: true`) and checks `allowedEnvRoots` (`checks.env`).
  3. **Reducer property gate**: whenever `reducerRef` is present (or `requirePassingPropertyCheck: true`), requires `propertyVerdict === 'passed-bounded'` (`checks.propertyVerdict`).
  4. **Ledger state anchor**: if `ledgerAnchor` (`{ ledgerTopic, stateRoot, transitionWitness? }`) is attached, validates `stateRoot` against `expectLedgerStateRoot` and independently verifies `transitionWitness` via `verifyLedgerTransition` (`checks.ledgerAnchor`).
  5. **Assurance & governance approvals**: enforces `minAssurance` (default `'build-quorum'`; lattice `'zk-proven' > 'tee-attested' > 'build-quorum' > 'unverified'`) across:
     - **ML-DSA-65 rebuild quorum** (`evidence.quorumCert` verified against `trustedBuilders` and `builderQuorum`),
     - **Hardware TEE build attestation** (`evidence.teeAttestation` verified against `teePolicy`, defaulting `expectTeeBinding` to `{ envRoot, drvHash: uiBuildDigest, outputRoot: uiTreeRoot }`),
     - **ZK build/execution proof** (`evidence.zkReceiptRef` verified via `trustedZkReceiptRefs` or `verifyZkReceipt`), and
     - **Plonky3 `zk-seat` governance approval** (`evidence.zkSeatApproval` verified via `verifyAnonymousExecutionRight` with `challengeNonce` defaulting to `uiBuildDigest` when `zkSeatPolicy` / `requireZkSeatApproval` is set).
- **Preview integration (`preview.ts`)**: `readVerifiedPreviewTree(app, options)` reads a staged preview snapshot, enforces `auditUiBundleFiles` with `strictCsp: true` by default, loads `.chronolog/previews/<branch>.verified.json` (or an explicit `manifest`), runs `verifyUiPublication`, and rejects on any `PREVIEW_TREE_ROOT_MISMATCH` (`publicationVerdict.uiTreeRoot !== treeRoot`). Legacy `readPreviewTree` also supports opt-in `strictCsp: true`.

### 7.2 Strict-by-Default CSP & Static Asset Audit Rules

`auditUiBundleFiles(files, options)` enforces strict static bundle hygiene (`strictCsp: true` by default) and emits typed `UiAuditViolation` records (`UiAuditViolationCode`):

- **Default CSP (`VERIFIED_UI_CSP_DEFAULT`)**:
  ```text
  default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'
  ```
- **Bundle structure & bounds**: rejects empty bundles (`UI_BUNDLE_EMPTY`), missing `index.html` (`UI_MISSING_INDEX_HTML`), more than `VERIFIED_UI_MAX_FILES` (1,024) files (`UI_TOO_MANY_FILES`), total size above `VERIFIED_UI_MAX_TOTAL_BYTES` (32 MiB, `UI_TOO_LARGE`), or unsafe/traversal/query/control-character relative paths (`UI_PATH_UNSAFE`).
- **Static HTML safety rules**: every `.html` / `.htm` asset is scanned fail-closed to reject:
  - **External scripts**: rejected by default (`UI_EXTERNAL_SCRIPT_DISALLOWED`); even when an origin is explicitly listed in `allowExternalScripts`, any external `<script>` missing a valid `integrity="sha256-…"` attribute is rejected (`UI_EXTERNAL_SCRIPT_UNPINNED`).
  - **Inline scripts**: rejected by default (`UI_INLINE_SCRIPT_DISALLOWED`) unless explicitly permitted via `allowInlineScripts: true`.
  - **JavaScript URIs**: any `javascript:` URI attribute is rejected (`UI_JAVASCRIPT_URI_DISALLOWED`).
  - **Base tag hijacking**: any `<base href>` tag is rejected (`UI_BASE_TAG_DISALLOWED`).

---

## 8. Live On-Log Agent Axioms & Verifiable Agent Compute (`verifiable-agents.ts`)

Autonomous agents operating on Chronolog OS drives, topics, and `chronolog-ledger` treasuries cannot be governed by prompts or unverified off-log config files. `packages/wasm-os/src/verifiable-agents.ts` (100% browser-safe) puts agent guardrails directly on the log as governance-signed, hash-chained **live axiom sets** enforced fail-closed on every action and turn.

### 8.1 Governance-Signed Live Axiom Sets (`chronolog-agent-axioms/v1`)

`createAgentAxiomSet(cas, spec, governors)` stores a canonical `AgentAxiomSet` (`format: 'chronolog-agent-axioms/v1'`) in CAS (`axiomsRoot`) and signs it with an ML-DSA-65 governance quorum certificate (`governanceCert`), producing a `SignedAgentAxiomSet`:

- **Versioned hash chain**: each axiom set carries `(version, prevAxiomsRoot, effectiveAtMs)` and its CAS root `axiomsRoot`. `verifyAgentAxiomSet(cas, signedAxioms, governancePolicy)` checks CAS integrity, ML-DSA-65 threshold signatures against `trustedGovernors`, monotonic `minVersion`, and exact `expectedPrevRoot` chaining.
- **Four fail-closed enforcement pillars (`evaluateAgentAxioms`)**:
  1. **Execution Axioms (`AgentExecutionAxioms`)**: pins `allowedEnvRoots`, minimum `minAssurance` (`'zk-proven' > 'tee-attested' > 'build-quorum' > 'signed'`), `maxFuelPerAction`, `maxMemoryBytes`, `requireProvableOutcome`, `allowWritePaths`, `denyWritePaths`, and `allowTopics`. Every attached `toolReceipts` entry (`VerifiableExecutionReceipt`) is checked for transcript integrity, limits, and path/topic conformance.
  2. **Ledger Economics (`AgentLedgerAxioms`)**: verifies any attached `LedgerTransitionWitness` via `verifyLedgerTransition` enforcing double-entry conservation (`requireBalanced`), non-negativity (`denyOverdraft`, `allowNegativeAccounts`), per-transaction spend caps (`maxSpendPerTx`), cumulative per-epoch spend caps (`maxSpendPerEpoch` tracked against `epochSpendSoFar`), counterparty allowlists (`allowedCounterparties`), and co-approval thresholds (`requireCoApprovalAbove` per asset). When a spend exceeds its threshold, the action must carry either:
     - an ML-DSA-65 co-approval quorum (`AgentCoApproval` `kind: 'quorum'`, signed via `createAgentCoApproval` under `AGENT_CO_APPROVAL_DOMAIN = 'chronolog-agent-co-approval/v1'`), or
     - a Plonky3 BLAKE3 STARK anonymous seat approval (`kind: 'zk-seat'`, verified against `ZkSeatCoApprovalPolicy`).
  3. **Inference Provenance (`AgentInferenceAxioms`)**: when `requireInferenceProof` is enabled, requires `action.inferenceReceipt` matching `allowedInferenceModes`:
     - `'zktls'`: verified via `verifyHttpOriginReceipt` against `httpPolicy`, enforcing `requireRedactedCredentials` (`hasUnredactedCredentials === false`) so API keys and bearer tokens never leak onto the log.
     - `'tee'`: verified via `verifyTeeAttestation` against `teePolicy` (subject to deterministic overturn & quarantine).
  4. **Proof-Carrying Custom Wasm Predicate Axioms (`customWasmPredicates`)**: axiom sets may declare arbitrary deterministic Wasm policy modules (`{ name, moduleRef, maxFuel? }`). During evaluation, `evaluateAgentAxioms` fetches each module from CAS and executes it inside `verifiable-lane.ts` (`runVerifiableProgram` under the strict `'verifiable'` profile, with canonical action context on stdin and `intentId: actionDigest`). Exit code `0` conforms; any non-zero exit, admission failure, or missing CAS blob produces a `'predicate'` violation, and the full `VerifiableExecutionReceipt` is recorded in `predicateReceipts`.

### 8.2 Conformance Certificates & Hash-Chained Sessions

- **`chronolog-axiom-conformance/v1` (`AxiomConformanceCertificate`)**: `evaluateAgentAxioms` emits a deterministic certificate binding `(axiomsRoot, axiomsVersion, actionDigest, verdict: 'conforms' | 'violated', violations, updatedEpochSpend, predicateReceipts, evaluatedAtMs, certificateDigest)` (`computeAgentActionDigest`, `computeConformanceCertificateDigest`). Any reducer or downstream auditor can verify conformance without re-running model inference.
- **`chronolog-agent-session/v1` (`AgentSession`)**:
  - `createAgentSession` initializes a verified session pinned to `initialAxioms`, verifying the governance certificate before turn 0.
  - `appendVerifiedAgentTurn` evaluates the next `AgentAction` against `session.currentAxioms` and cumulative `session.epochSpend`, computes `turnHash = computeAgentTurnHash({ turnIndex, prevTurnHash, axiomsRoot, axiomsVersion, actionDigest, conformanceDigest })`, updates `epochSpend` and `latestLedgerStateRoot`, and rejects violating turns when `strict: true`.
  - **Live mid-session axiom upgrades (`upgradeSessionAxioms`)**: operators can tighten caps, revoke a compromised `envRoot`, or add a new Wasm predicate mid-session. `upgradeSessionAxioms` verifies the new `SignedAgentAxiomSet` against `governancePolicy` with `expectedPrevRoot = session.currentAxioms.axiomsRoot` and `minVersion = session.currentAxioms.axioms.version + 1`, appends an `AgentAxiomUpgradeRecord` bound to `upgradedAtTurnIndex`, and switches subsequent turns to the new `axiomsRoot` while preserving the unbroken turn hash chain.
  - `verifyAgentSession` replays the entire session transcript, governance chain, upgrade boundaries, turn hashes, and conformance digests end-to-end.

```mermaid
flowchart LR
    G["Governance Quorum\nchronolog-agent-axioms/v1\n(v1 -> v2 via prevAxiomsRoot)"] --> E["evaluateAgentAxioms\n(verifiable-agents.ts)"]
    A["AgentAction\n(toolReceipts, ledgerTransition,\nzkTLS/TEE inference, coApproval)"] --> E
    W["Custom Wasm Predicates\n(verifiable-lane.ts / verifiable)"] --> E
    E --> C["AxiomConformanceCertificate\nchronolog-axiom-conformance/v1"]
    C --> S["Hash-Chained AgentSession\nchronolog-agent-session/v1\n(turnHash + live upgrades)"]
```

---

## 9. First-Class OS ↔ `chronolog-ledger` Interoperability (`os-topic.ts`, `os-browser.ts`, `verifiable-ledger.ts`, `chronolog.py`)

Chronolog OS and `chronolog-ledger` share one signed log and one atomic commit boundary: an OS command or background process can read ledger state, run verifiable deterministic logic, and stage atomic double-entry postings that settle in the same Chronolog operation.

### 9.1 Atomic `ledger` / `ledger/<name>` Writes, Built-In Verifiable Ledger Reducer & Run Verification Digests

- **Built-in verifiable double-entry ledger reducer (`ledger-topic.ts`, `chronolog-os-ledger/v1`)**:
  - Compiled directly into `reducers.generated.ts` and used by default when calling `bindOsLedgerTopic(app)` with no custom `module`.
  - Computes canonical binary SHA-256 Merkle `stateRoot` matching `buildStateMerkleTree(balances).root` (`verifiable-circuits.ts`) byte-for-byte.
  - Supports `mint`, `post`, `applyVerifiableCompute` (enforcing `trustedEnvRoots`, `minAssurance`, live `axiomsRoot` matching, exact `preStateRoot`/`postStateRoot` parity, double-entry conservation, non-negativity, and `envelopeDigest` replay protection), live `setGovernance`, and `recordDisputeVerdict` (including TEE measurement quarantine).
  - Exposed directly on `openSandbox` via `sb.ledger` and `sandbox_ledger_state` / `sandbox_ledger_balance` / `sandbox_ledger_post` agent tools (`tests/verifiable-ledger-live.test.ts`).
- **Standard writable ledger topics (`os-topic.ts`, `os-browser.ts`)**:
  - `WRITE_TOPIC_RE` in `packages/wasm-os/src/os-topic.ts` (`^(?:db|sql|source|ledger|wm|mail|sudo|procs)(\/[A-Za-z0-9_.-]+)?$`) treats `ledger` and `ledger/<name>` as first-class standard writable topics alongside `db`, `sql`, and `source`.
  - `osWriteCapability(app, topic, domain, writes)` in `packages/wasm-os/src/os-browser.ts` automatically discovers bound `ledger` / `ledger/<name>` topics in the OS domain and includes them in the run's write capability (subject to authority write checks and `policy.writes`).
  - `bindOsLedgerTopic(app, { topic?, domain?, module?, exportName?, imports?, builtins?, config?, initialState? })` binds either the built-in `chronolog-os/ledger-topic` reducer or a custom ledger reducer with `{ takesFrom: COMMAND_SENDERS, ...RUN_CLOCK, ...config }` so `os/<name>` runs and `procs` processes can stage postings atomically without bespoke plumbing.
- **Mandatory per-run `result.verification` digests (`chronolog-run-verification/v1`)**:
  - Every accepted `os/<name>` run in `os-topic.ts` computes and attaches a `RunVerification` object (`RUN_VERIFICATION_FORMAT = 'chronolog-run-verification/v1'`, surfaced by `provenance.ts` `runProvenance` / `pathProvenance`):
    - `readsDigest`: SHA-256 of `'chronolog/os-reads/v1:' + canonical({ reads, readsOver })`,
    - `wroteDigest`: SHA-256 of `'chronolog/os-wrote/v1:' + canonical({ applyDrive, driveCommands, writes })` covering both drive command payloads and staged cross-topic writes,
    - `writesTopics`: sorted list of topics written by the run,
    - `resultDigest`: SHA-256 of `'chronolog/os-result/v1:' + canonical({ exitCode, stdout, stdoutRef, stderr, stderrRef, readsDigest, wroteDigest })`, and
    - `provable`: `true` iff the run did not reject, did not truncate its read set (`readsOver === undefined`), and did not offload stdout/stderr past the inline stream cap.
- **Deterministic process trace snapshots (`proc-tree-topic.ts`)**:
  - `proc-tree-topic.ts` exposes `{ query: 'trace', pid }` (and `{ query: 'traces' }` for all live/exited processes), returning a `ProcTraceSnapshot` (`format: 'chronolog-proc-trace/v1'`: `pid`, `incarnation`, `status`, `stepIndex`, `ramRoot`, `checkpointRoot`, `fuelUsed`). Watchers feed these snapshots directly into `verifiable-dispute.ts` (`buildTraceMerkleTree`) for O(log N) bisection.

### 9.2 Bidirectional `chronolog-ledger-compute/v1` Bridge (`verifiable-ledger.ts`)

`packages/wasm-os/src/verifiable-ledger.ts` implements the bidirectional `chronolog-ledger-compute/v1` (`LEDGER_COMPUTE_ENVELOPE_FORMAT`) envelope and `chronolog-ledger-verifiable-policy/v1` (`LEDGER_BRIDGE_POLICY_FORMAT`) policy via `createLedgerOsBridge({ cas, ledgerTopic, envRoot, policy })`:

- **`bridge.executeForLedger(input)`** runs the clearing/settlement Wasm program through `verifiable-lane.ts` (`runVerifiableProgram`), builds the `LedgerTransitionWitness` (`proveLedgerTransition`), attaches Merkle read-set witnesses (`stateReadWitnesses`), zkTLS `oracleReceipts`, Plonky3 `zk-seat` `authorization`, and optional ML-DSA-65 quorum/TEE/ZK `evidence`, computes `envelopeDigest = computeLedgerEnvelopeDigest(core)`, stores the envelope in CAS (`envelopeRef`), and returns a ready-to-submit `AtomicLedgerTopicUpdate` (`{ topic, command: 'applyVerifiableCompute', input: { envelopeRef, envelopeDigest, envRoot, preStateRoot, postStateRoot, postings, resultDigest } }`).
- **`bridge.verifyLedgerEnvelope(envelopeOrRef, overridePolicy?)`** independently verifies:
  1. `envelopeDigest` integrity, `envRoot` allowlist / `verifyVerifiableEnv` check, and `VerifiableExecutionReceipt` transcript validity,
  2. Merkle read-set inclusion proofs (`stateReadWitnesses`) against `preStateRoot` (`verifyReadSetAgainstStateRoot`),
  3. double-entry conservation, non-negativity, and Merkle frame preservation (`verifyLedgerTransition`),
  4. composable evidence against `LedgerVerificationPolicy`: zkTLS `oracleReceipts` (`httpPolicy`), Plonky3 `zk-seat` `authorization` (`zkSeatPolicy`), ML-DSA-65 quorum (`buildLedgerQuorumStatement` + `quorumPolicy`), hardware TEE attestation (`buildLedgerTeeBinding` + `teePolicy`), and SP1/RISC Zero ZK receipt refs (`zkReceiptRef` / `zkBatchRef` / `zkChainRef` via `verifyZkReceipt`), enforcing `minAssurance`.
- **`bridge.escalateEnvelopeDispute(input)`** (`escalateEnvelopeDispute`) escalates any contested optimistic envelope directly into an O(log N) `QuantumDisputeState` (`verifiable-dispute.ts`) bound to `evidence.quantumTraceRoot` so a single quantum leaf proof resolves fraud without halting the ledger.

```mermaid
flowchart LR
    P["OS Command / Python\n(os-topic.ts, chronolog.py)"] -->|"log_query / ledger_balance"| L["Ledger Reducer\n(ledger or ledger/name)\ntakesFrom: COMMAND_SENDERS"]
    L -->|"preStateRoot + Merkle reads"| B["createLedgerOsBridge\nchronolog-ledger-compute/v1\n(verifiable-ledger.ts)"]
    V["Direct-Exec Lane + Evidence\n(verifiable-lane, zk, TEE,\nzkTLS, quorum, zk-seat, axioms)"] --> B
    B -->|"atomic topic_write +\nLedgerTransitionWitness"| L
    P -->|"result.verification\nchronolog-run-verification/v1"| D["Dispute & Audit\n(proc-tree trace +\nO(log N) bisection)"]
    B -->|"dispute / overturn"| D
```

### 9.3 First-Class Python-in-OS Ledger Helpers (`packages/wasm-os/src/chronolog.py`)

Python scripts and notebooks running inside Chronolog OS interact directly with `ledger` / `ledger/<name>` over `/dev/chronolog` using four built-in helpers in `packages/wasm-os/src/chronolog.py`:

| Helper | Signature | Behavior |
| :--- | :--- | :--- |
| `ledger_query` | `ledger_query(request=None, topic='ledger')` | Issues a deterministic `log_query` against the ledger topic. |
| `ledger_balance` | `ledger_balance(account, asset=None, topic='ledger')` | Queries `{ "query": "balance", "account": account, "asset": asset? }` on the ledger topic. |
| `ledger_verify_postings` | `ledger_verify_postings(postings)` | Validates every posting (`account`, `asset`, strict integer minor-unit `delta`, rejecting `bool`) and enforces per-asset double-entry conservation (`sum(delta) == 0`), raising `ValueError('LEDGER_UNBALANCED:…')` or `ValueError('LEDGER_INVALID_POSTING:…')` before anything is staged. |
| `ledger_post` | `ledger_post(postings, memo=None, proof_ref=None, topic='ledger')` | Runs `ledger_verify_postings(postings)` and stages an atomic `topic_write(topic, 'post', { postings, memo?, proofRef? })` that commits with the OS run's fact. |

---

## 10. Breaking Adaptation Spec for Upstream `@chronolog/*` and Downstream `chronolog-ledger` / `tendriller`

Because Chronolog OS, `chronolog-ledger`, and `tendriller` have **no external users yet**, all upstream and downstream integrations should adopt clean, breaking API upgrades directly with zero legacy shims or dual unverified code paths.

### 10.1 Upstream `@chronolog/*` (Chronolog Core)

1. **Unified `@chronolog/peer-session/proofs` surface**:
   - Re-export the complete SP1 Hypercube, batch, chain, compile, and VK attestation APIs directly from `@chronolog/peer-session/proofs`:
     - `createSp1ProverClient`
     - `verifyWasiProcessProof`
     - `verifyWasiProcessBatchProof`
     - `verifyWasiProcessChainProof`
     - `verifyWasiSp1CompileProof`
     - `signWasiSp1VkAttestation`
     - `computeMerkleRamRoot4KiB`
     - `runWasiProcessForProof`
   - Consumers (`@chronolog/wasm-os`, `chronolog-ledger`, `tendriller`) must import exclusively from `@chronolog/peer-session/proofs` and never depend on `@chronolog/materializer` directly.
2. **Expanded native & provable `chronolog_proc` cryptographic host imports**:
   - Upgrade `chronolog_proc.zk_verify` to natively verify **RISC Zero**, **SP1 single / batch / chain / compile**, **and Plonky3 `zk-seat`** receipts under one metered syscall.
   - Expose metered **`chronolog_proc.sig_verify`** (ML-DSA-65, Ed25519, ECDSA P-256) and **`chronolog_proc.state_verify`** (Merkle / Prolly tree inclusion) as first-class provable SP1 precompile host imports so reducers and Wasm predicates can verify signatures and state roots at native speed both on-host and inside SP1 proofs.
3. **Close the 8 runtime-vs-guest divergences & make `basis: 'proven'` the default**:
   - Fix all 8 divergences listed in [Section 2.1](#21-closing-the-8-runtimeguest-divergences-wasm-admitts) directly inside the pinned `proofs/wasi` guest image (removing the mismatch between host execution and proved guest execution).
   - Flip `DerivationTable` to adopt verified process/batch/chain proofs with **`basis: 'proven'`** by default, and fail-closed reject unproved execution claims on any domain configured with `requireProven: true`.
4. **Static linking / Wasm Component Model for Python & toolchains**:
   - Support statically linked CPython and native-extension tool modules (or deterministic Wasm Component Model linking) so Python workloads execute without `env.dlopen` and pass `'verifiable'` / `'verifiable-sp1'` admission cleanly.

### 10.2 Downstream `chronolog-ledger`

1. **Native OS topic binding & in-reducer `applyVerifiableCompute`**:
   - Bind `ledger` and `ledger/<name>` reducers with `takesFrom: COMMAND_SENDERS` (`os/<name>`, `procs`) via `bindOsLedgerTopic`.
   - Add an in-reducer **`applyVerifiableCompute`** command accepting `chronolog-ledger-compute/v1` envelopes directly: it verifies `envelopeDigest`, `preStateRoot`, double-entry conservation + Merkle frame preservation (`verifyLedgerTransition`), and the domain's required assurance policy (`basis: 'proven'` ZK proof, ML-DSA-65 quorum, or non-quarantined TEE quote).
2. **Mandatory live `chronolog-agent-axioms/v1` enforcement**:
   - Bind a governance-controlled live `chronolog-agent-axioms/v1` topic per ledger/treasury domain and require every agent-initiated posting or treasury action to carry a verified `AxiomConformanceCertificate` (`chronolog-axiom-conformance/v1`) referencing the current live `axiomsRoot` (rejecting stale or violated certificates fail-closed).
3. **Mandatory Upgrade Gate on all ledger reducer & contract upgrades**:
   - Route every ledger reducer, clearing contract, or environment upgrade through `verifyUpgradeCertificate` (`chronolog-verifiable-upgrade/v1`), requiring:
     - formal property verification verdict `passed-bounded` (or `proved`),
     - M-of-N ML-DSA-65 reproducible build quorum (`chronolog-attestation/v1`), and
     - SP1 VK attestation (`chronolog-wasi-sp1-vk/v1`) or proof-carrying `WasiSp1CompileProof`.

### 10.3 Downstream `tendriller` (Verified UI Host & Browser Client)

1. **Fail-closed `verifyUiPublication` before any UI activation**:
   - Make `verifyUiPublication` (`chronolog-verified-ui-build/v1`, via `readVerifiedPreviewTree` or direct CAS manifest verification) mandatory before rendering, hydrating, or serving any `$publications` UI bundle.
   - Enforce `VERIFIED_UI_CSP_DEFAULT` HTTP/meta CSP headers, per-file `sriMap` subresource integrity, verified `envRoot`, and the workspace's minimum builder quorum / TEE / ZK / Plonky3 `zk-seat` governance policy — refusing unverified bundles with no silent fallback.
2. **First-class verification, axiom & dispute UX in the Desktop UI**:
   - Display per-run `result.verification` digests (`chronolog-run-verification/v1`: `readsDigest`, `wroteDigest`, `resultDigest`, `provable`) in terminal/file provenance ("Where from?") views.
   - Render live agent axiom conformance badges (`AxiomConformanceCertificate` status, active `axiomsRoot` & version, remaining epoch spend caps, and mid-session upgrade history).
   - Provide one-click **O(log N) quantum bisection dispute** (`verifiable-dispute.ts` + `{ query: 'trace', pid }`) and **TEE overturn / quarantine inspection** (`verifiable-tee.ts` `TeeQuarantineRegistry`) directly inside the Desktop UI.
