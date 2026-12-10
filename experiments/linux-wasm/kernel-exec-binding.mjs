// SPDX-License-Identifier: MIT
import { contextFixtureBinding, contextRecord } from './kernel-context-fixture.mjs'

const pins = {
  kernel: '456cf340d59cb20f278c1f59814ba81c21a9f3d71d7a696337b0f375efcc553e',
  user: '53fe684c8367a4e4f3f3822b9d17d28a1d79ef5d91aa28b0d882e4b95ed41ba9',
  initcpio: '43b61e70ef0783d41b04daf124ce13e24642c71a6eb302032098aade686956c3',
}

export function execRecord(source, buildBytes) {
  return contextRecord('exec', source, buildBytes, pins, {
    userInitializerAddress: 1100, stateAddress: 1072, auditAddress: 1147488,
    workIterations: 16384, childExitCode: 42,
    stateWords: ['parent', 'before', 'failed', 'after', 'pid', 'childStatus', 'done'],
  }, '6ea97fd9f3d41cc22a842d1660793168513ac979f5242cfa44e7e762e84344cf')
}

export function execFixtureBinding(work, source) {
  return contextFixtureBinding('exec', work, source, execRecord)
}
