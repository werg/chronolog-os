#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { buildContextFixture } from './kernel-context-fixture.mjs'
import { signalRecord } from './kernel-signal-binding.mjs'

await buildContextFixture('signal', signalRecord)
