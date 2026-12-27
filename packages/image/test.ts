// SPDX-License-Identifier: MIT
// Runs the real uses of one package in an OS, as packages/image/default.nix runs it:
//   node test.ts <attr> <package>...     each a converted package; a use may need the others' commands
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { packageOutput } from '../wasm-os/src/nix/convert.ts'
import { provenCommands } from '../nix-autoport/run-real-uses.ts'

const [attr, ...outputs] = process.argv.slice(2)
if (attr === undefined || outputs.length === 0) throw new Error('usage: test.ts <attr> <package>...')
const cas = new ContentAddressedStore({ store: new MemoryBytesStore() }), packages = []
for (const output of outputs) packages.push(await packageOutput(cas, output))
const proven = (await provenCommands(cas, packages, { only: new Set([attr]), report: r => { console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.attr} ${r.does} ${r.detail}`) } })).get(attr)
if (proven === undefined) throw new Error(`no package ${attr}`)
if (proven.failed.length > 0) throw new Error(`${attr}: ${proven.failed.map(r => `${r.does}: ${r.detail}`).join('; ')}`)
