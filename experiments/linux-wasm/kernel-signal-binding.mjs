// SPDX-License-Identifier: MIT
import { contextFixtureBinding, contextRecord } from './kernel-context-fixture.mjs'

const pins = {
  kernel: '456cf340d59cb20f278c1f59814ba81c21a9f3d71d7a696337b0f375efcc553e',
  user: '5c17ab46070599658595f2f869c3fa2f97b49547730e3dec2eecc3d894cfec17',
  initcpio: '35769893ed9e5d98b1c4460275c25b1169f178c8e597c603fa8e9cdbc58bca3e',
}

export function signalRecord(source, buildBytes) {
  return contextRecord('signal', source, buildBytes, pins, {
    userInitializerAddress: 1096, stateAddress: 1040, auditAddress: 1147488,
    handlerIterations: 16384,
    stateWords: ['childStatus', 'armed', 'spins', 'atAlarm', 'alarms', 'alarmMask', 'users',
      'userMask', 'restoredMask', 'handlerWork', 'handlerDone', 'returned', 'finalMask', 'after'],
  }, '049c774a25a0f8adfbc0592f7424f87abe2de27021454bd9eea623cb790c39a0')
}

export function signalFixtureBinding(work, source) {
  return contextFixtureBinding('signal', work, source, signalRecord)
}
