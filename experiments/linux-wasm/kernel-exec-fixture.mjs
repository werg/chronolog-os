#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { buildContextFixture } from './kernel-context-fixture.mjs'
import { execRecord } from './kernel-exec-binding.mjs'

await buildContextFixture('exec', execRecord)
