#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Tier 2 build-time pre-initialization tool: captures verified `chronolog-wizer-snapshot/v1`
// snapshots for Wasm reactor modules, verifies bit-for-bit cold vs warm execution parity,
// and emits a reproducible `chronolog-warm-snapshots/v1` catalog JSON.
//
// Usage:
//   node scripts/build-warm-templates.mjs <name=path/to/module.wasm[:initExport[:entryExport]]> ... [--out catalog.json]

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import {
  captureWarmWasiSnapshot,
  putWarmSnapshotCatalog,
  verifyWarmSnapshotParity,
  WARM_SNAPSHOT_CATALOG_FORMAT,
} from '../packages/wasm-os/src/wizer-snapshot.mjs'

const args = process.argv.slice(2)
let outPath = null
const specs = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && args[i + 1]) {
    outPath = resolve(args[++i])
  } else if (args[i].includes('=')) {
    const eq = args[i].indexOf('=')
    const name = args[i].slice(0, eq)
    const [file, initExport = '_initialize', entryExport = '_start'] = args[i].slice(eq + 1).split(':')
    specs.push({ name, file: resolve(file), initExport, entryExport })
  }
}

if (specs.length === 0) {
  console.error('Usage: node scripts/build-warm-templates.mjs <name=module.wasm[:initExport[:entryExport]]> ... [--out catalog.json]')
  process.exit(2)
}

const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
const entries = {}
for (const spec of specs) {
  const wasmBytes = new Uint8Array(readFileSync(spec.file))
  const snap = await captureWarmWasiSnapshot(cas, { wasmBytes, initExport: spec.initExport, partition: 'public' })
  const parity = await verifyWarmSnapshotParity(cas, {
    wasmBytes,
    snapshotRef: snap.snapshotRef,
    initExport: spec.initExport,
    entryExport: spec.entryExport,
  })
  if (!parity.equal) {
    throw new Error(`Warm snapshot parity mismatch for ${spec.name}: cold=${JSON.stringify(parity.cold)} warm=${JSON.stringify(parity.warm)}`)
  }
  entries[spec.name] = {
    snapshotRef: snap.snapshotRef,
    wasmHash: snap.wasmHash,
    initExport: spec.initExport,
    pageCount: snap.pageCount,
  }
}

const catalogRef = await putWarmSnapshotCatalog(cas, entries, { partition: 'public' })
const summary = { format: WARM_SNAPSHOT_CATALOG_FORMAT, catalogRef, templates: entries }
if (outPath) writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n')
console.log(JSON.stringify(summary, null, 2))
