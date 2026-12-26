// SPDX-License-Identifier: MIT
// Checks a run's bundle in a thread of its own: nothing compiled or read before in this process is there.
import { parentPort, workerData } from 'node:worker_threads'
import { checkRun } from '../packages/wasm-os/src/run-record.ts'

parentPort!.postMessage(await checkRun(workerData))
