// SPDX-License-Identifier: MIT
//! A worker thread for `jet-workers.test.mjs`: runs one program of `jet-worker-programs.mjs`.
import { parentPort, workerData } from 'node:worker_threads'
import * as programs from './jet-worker-programs.mjs'
import { present } from '../present.mjs'

try {
  if (workerData.task === 'buildFromEntry') {
    // What a reducer pool worker does with a jet's `worker` entry: import, register, list
    const { JetRegistry } = await import('@chronolog/peer-session/kernel')
    const { module, export: name = 'registerJets', args = [] } = workerData.entry
    const registry = new JetRegistry()
    await (await import(module))[name](registry, ...args)
    present(parentPort).postMessage({ done: registry.list().map(j => ({ jetId: j.jetId, programHash: j.programHash, profileId: j.profileId, workerSafe: j.worker?.workerSafe })) })
  } else if (workerData.task === 'holdWasiSlots') {
    const held = await programs.holdWasiSlots({ sab: workerData.sab, hold: workerData.hold, onHeld: level => present(parentPort).postMessage({ held: level }) })
    present(parentPort).postMessage({ done: held })
  } else {
    present(parentPort).postMessage({ done: await programs[workerData.task](workerData.options) })
  }
} catch (error) {
  present(parentPort).postMessage({ error: String(/** @type {Partial<Error> | undefined} */ (error)?.stack ?? error) })
}
