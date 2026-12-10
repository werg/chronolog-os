//! Linux-on-Chronolog OS Runtime:
//! Pure external consumer of `@chronolog/*` orchestrating:
//! - Deterministic `RV64GC/LP64D` and `RV32IMA-soft` micro-VMs (`chronolog-riscv-core`)
//! - `wasi-proc-v2` processes (`@chronolog/materializer`)
//! - Coherent `9P2000.L` over `chronolog/vfs` + micro-Nix read-only CAS layers
//! - Anchored live PTY & preview streams (`createLiveRuntime`)
//! - Multiplexed `WFI` timer wakeup scheduler (`createWakeScheduler`)
//! - Datalog OS capabilities + `A ∩ B` confidentiality enforcement (`OsPolicyEngine`)
//! - Unified `SignedFact` execution claims & challenges (`@chronolog/derivations`)

import { bytesToHex, decodeUtf8, sha256Sync, utf8 } from './bytes.mjs'
import { evaluateClaimFacts, signClaimFact } from '@chronolog/derivations'
import { computeDerivationHash, JetRegistry } from '@chronolog/kernel'
import {
  createLiveRuntime,
  createWakeScheduler,
  LogApplicationSession,
} from '@chronolog/peer-session'
import {
  createNativeRiscvJet,
  loadCanonicalRiscvWasm,
  stepRiscvMachine,
  verifyJetEquivalence,
} from '../../riscv-core/ts/index.mjs'
import { MicroNixLayerRegistry } from '../../virtio-9p/src/micro-nix.mjs'
import { Virtio9pVfsBridge } from '../../virtio-9p/src/bridge.mjs'
import { deriveForkActivation, OsPolicyEngine } from './policy.mjs'

export class ChronologOsRuntime {
  constructor({ app, enableNativeJet = true }) {
    this.app = app
    this.wasm = loadCanonicalRiscvWasm()
    this.jetRegistry = new JetRegistry()
    if (enableNativeJet) {
      try {
        this.jetRegistry.register(createNativeRiscvJet(this.wasm.hash))
      } catch {
        // Fallback to canonical WASM when native jet binary is absent (e.g. browser)
      }
    }
    this.live = createLiveRuntime(app)
    this.scheduler = createWakeScheduler()
    this.layers = new MicroNixLayerRegistry()
    this.vfs9p = new Virtio9pVfsBridge({ app, vfsTopic: 'vfs', layers: this.layers })
    this.policy = new OsPolicyEngine(app.cas)
    app.registerViewEngine('os-policy', this.policy.views)
  }

  /**
   * Run a RISC-V guest program inside a tracked `chronolog/proc` topic, streaming UART output
   * over an anchored `ephemeral-shared` PTY channel, handling `WFI` timer sleeps durably via
   * `createWakeScheduler`, and emitting a verifiable `SignedFact` claim!
   */
  async runRiscvProcess({
    procTopic,
    pid,
    profile = 'rv64gc-lp64d',
    program,
    maxCycles = 500_000,
    ramSize = 4 * 1024 * 1024,
    branchId = 'main',
    auditMode = false,
    autoWakeTimers = true,
    label = 'public',
    inputLabels = ['public'],
  }) {
    // Confidentiality flow guard `A ∩ B`
    const flow = this.policy.checkFlow(inputLabels, label)
    if (!flow.ok) {
      throw Object.assign(new Error(`${flow.code}: ${flow.detail}`), { code: flow.code })
    }

    const snap = await this.app.readView()
    const intentId = bytesToHex(sha256Sync(utf8(`${this.app.logId}:${procTopic}:${pid}:${snap.revision.stateRoot}`)))
    const { vmgenid, rngSeed } = deriveForkActivation(intentId, branchId)

    const pty = this.live.openChannel({
      channelId: `${procTopic}/tty0`,
      kind: 'pty',
      tier: 'ephemeral-shared',
      anchor: snap,
    })

    try {
      // Spawn process record in `chronolog/proc`
      const spawnSub = await this.app.submit({
        updates: [{
          topic: procTopic,
          input: {
            command: 'spawn',
            arguments: { pid, profileId: profile, programRef: await this.programRef(), branchId, label },
          },
        }],
      })
      await this.app.sync()
      const spawnMat = await spawnSub.finalized()
      if (spawnMat.outcome !== 'accepted') {
        throw new Error(`OS_SPAWN_REJECTED:${spawnMat.rejectionCode}`)
      }

      let curSnapshot = new Uint8Array(0)
      let curRamRoot = null
      let curProgram = program
      let advanceMtime = 0n
      let totalCycles = 0n
      const uartChunks = []
      let stepSeq = 0
      let lastRes

      for (;;) {
        lastRes = await stepRiscvMachine(
          {
            profile,
            maxCycles,
            ramSize,
            vmgenid,
            rngSeed,
            advanceMtime,
            snapshot: curSnapshot,
            program: curProgram,
          },
          {
            wasm: this.wasm,
            intentId: `${intentId}:${stepSeq++}`,
            cas: this.app.cas,
            ramRoot: curRamRoot,
            usePages: true,
            jetRegistry: this.jetRegistry,
            auditMode,
            metering: auditMode ? 'bytecode' : 'none',
            sovereign: auditMode,
          },
        )
        totalCycles += lastRes.mcycle
        curSnapshot = lastRes.snapshot
        if (lastRes.ramRoot) curRamRoot = lastRes.ramRoot
        curProgram = new Uint8Array(0) // RAM is persisted across steps via 64 KiB `chronolog_pages` (`curRamRoot`)!
        if (lastRes.uartOut.byteLength > 0) {
          uartChunks.push(lastRes.uartOut)
          await pty.send(decodeUtf8(lastRes.uartOut))
        }

        if (lastRes.stop.kind === 'wfi' && autoWakeTimers && lastRes.stop.wakeAtMtime !== null) {
          const checkpointRoot = await this.app.cas.put(curSnapshot, curRamRoot ? [curRamRoot] : [], 'public')
          const stepId = `wfi-${stepSeq}`
          const yieldSub = await this.app.submit({
            updates: [{
              topic: procTopic,
              input: {
                command: 'yield',
                arguments: { stepId, checkpointRoot, reason: 'wfi-timer', wakeAtMs: Number(lastRes.stop.wakeAtMtime) },
              },
            }],
          })
          await this.app.sync()
          if ((await yieldSub.finalized()).outcome !== 'accepted') {
            throw new Error('OS_YIELD_REJECTED')
          }

          let wokeAt = 0
          this.scheduler.schedule({
            id: `${procTopic}:${stepId}`,
            logId: this.app.logId,
            topic: procTopic,
            wakeAtMs: Number(lastRes.stop.wakeAtMtime),
            onWake: t => { wokeAt = t },
          })
          await this.scheduler.tick(Number(lastRes.stop.wakeAtMtime))

          const fence = { incarnation: 1, branchId, expectedCheckpointRoot: checkpointRoot, consumedStepId: stepId }
          const resSub = await this.app.submit({
            updates: [{
              topic: procTopic,
              input: { command: 'resume', arguments: { fence, checkpointRoot } },
            }],
          })
          await this.app.sync()
          if ((await resSub.finalized()).outcome !== 'accepted') {
            throw new Error('OS_RESUME_REJECTED')
          }

          // Advance CLINT mtime to exact wake tick — RAM is restored demand-paged from `curRamRoot` (NO program reload!)
          advanceMtime = BigInt(wokeAt)
          continue
        }
        break
      }

      const outputBytes = new Uint8Array(uartChunks.reduce((s, c) => s + c.byteLength, 0))
      let pos = 0
      for (const c of uartChunks) { outputBytes.set(c, pos); pos += c.byteLength }
      const outputRoot = await this.app.cas.put(outputBytes, [], 'public')

      const exitCode = lastRes.stop.kind === 'halted' ? lastRes.stop.exitCode : -1
      await this.app.submit({
        updates: [{ topic: procTopic, input: { command: 'exit', arguments: { exitCode, outputRoot } } }],
      })
      await this.app.sync()

      // Emit unified SignedFact execution claim for this derivation
      const drv = {
        format: 'chronolog-drv/v2',
        profile: 'wasi-proc-v2',
        fn: await this.programRef(),
        inputs: [{ name: 'program', ref: bytesToHex(sha256Sync(program)) }],
        params: { profile, branchId, maxCycles },
        limits: { maxMemoryBytes: 128 * 1024 * 1024, maxFuel: 200_000_000 },
      }
      const claimFact = signClaimFact({
        target: { kind: 'log', logId: this.app.logId },
        label: 'public',
        authorPublicKey: this.app.identity.publicKey,
        signingSeed: this.app.identity.signingSeed,
        authorTime: Date.now(),
        claim: {
          kind: 'execution',
          derivationHash: computeDerivationHash(drv),
          outputRoot,
          height: stepSeq,
          runtime: 'wasi-proc-v2',
          intentId,
        },
      })

      return {
        exitCode,
        stop: lastRes.stop,
        uartText: decodeUtf8(outputBytes),
        uartBytes: outputBytes,
        outputRoot,
        ramDigest: lastRes.ramDigest,
        mcycle: lastRes.mcycle,
        mtime: lastRes.mtime,
        viaJet: lastRes.viaJet,
        derivation: drv,
        claimFact,
        anchorStateRoot: snap.revision.stateRoot,
      }
    } finally {
      pty.close()
      snap.release()
    }
  }

  /**
   * The canonical machine as content (`cas:sha256-`): the program a process record names. Put in the
   * log's store once, so a write naming it declares content the session publishes with it.
   */
  programRef() {
    this._programRef ??= this.app.cas.put(this.wasm.bytes, [], 'public').then(h => `cas:sha256-${h}`)
    return this._programRef
  }

  close() {
    this.scheduler.stop()
    this.live.close()
  }
}

export { evaluateClaimFacts, LogApplicationSession, verifyJetEquivalence }
