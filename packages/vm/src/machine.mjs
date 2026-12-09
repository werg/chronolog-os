//! A machine whose core calls are recorded on a tape (`tape.mjs`), so its runs can be replayed and
//! checked by any peer. It is a `TendrilMachine` in every other way: the same image, the same
//! shared drive (`/mnt`, the log's `vfs` topic), SQL, accounts, exec, PTYs and desktops.

import { TendrilMachine } from '../../sandbox/src/machine.mjs'
import { TapeRecorder } from './tape.mjs'

export class TapedMachine extends TendrilMachine {
  constructor({ onTapeEntry = null, ...options }) {
    super(options)
    this.tape = new TapeRecorder({ onEntry: onTapeEntry })
  }

  _initJetAndVsock() {
    super._initJetAndVsock()
    this.jet = this.tape.wrap(this.jet)
  }

  /**
   * With `startAfterRestore`, a tape starts at exactly the checkpoint `start({ checkpointRoot })`
   * restores: before the machine takes its first step.
   */
  async _restoreCheckpoint(checkpointRoot) {
    const manifest = await super._restoreCheckpoint(checkpointRoot)
    if (this.startAfterRestore) {
      this.startAfterRestore = false
      this.tape.start()
    }
    return manifest
  }

  get startAfterRestore() { return this.tape.startAfterRestore === true }
  set startAfterRestore(value) { this.tape.startAfterRestore = Boolean(value) }

  /** Checkpoint; the tape that ends there is returned and the next one starts there. `{ checkpoint, entries }`. */
  async checkpointAndRotateTape({ label = null } = {}) {
    this.tape.rotateAtNextCheckpoint()
    const checkpoint = await this.checkpoint({ label })
    const entries = await this.tape.takeEnded()
    return { checkpoint, entries }
  }

  /** Checkpoint, and start a tape at exactly that state. Returns the checkpoint. */
  async checkpointAndStartTape({ label = null } = {}) {
    this.tape.startAtNextCheckpoint()
    return this.checkpoint({ label })
  }

  /** Checkpoint, and end the tape at exactly that state. Returns `{ checkpoint, entries }`. */
  async checkpointAndEndTape({ label = null } = {}) {
    this.tape.stopAtNextCheckpoint()
    const checkpoint = await this.checkpoint({ label })
    const entries = await this.tape.stop()
    return { checkpoint, entries }
  }
}
