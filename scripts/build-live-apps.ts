// SPDX-License-Identifier: MIT
// Builds the live processes that @chronolog/wasm-os-apps ships beside `pi`, for each `<name>`:
//   <name>.continuation.{wasm,json}   the program in the form that a process tree runs (committed)
//   <name>.lib.zip                    its package, below /pkg/<name> as it runs: what it reads, the licences and notices, and the
//                                     source that has to go with it
//
//   npm run build:wasm-os:live [-- --data]      --data makes the zip files only, which needs no compiler
//
// The zip files are made from pinned downloads (CHRONOLOG_DOOM_SOURCE and CHRONOLOG_FREEDOOM_ARCHIVE name copies) and
// are not committed: the release makes them.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'
import { continuationFile } from '../packages/wasm-os/src/continuation-file.ts'
import { build as buildFreedoomData } from './desktop-apps/doom-data.ts'
import { buildDoomProc, doomProcSource } from './desktop-apps/doom-proc-build.ts'
import { buildLifeProc } from './desktop-apps/life-proc-build.ts'
import { zip } from './zip.ts'

const root = resolve(import.meta.dirname, '..')
const packaged = join(root, 'packages/wasm-os-apps/artifacts'), built = join(root, 'artifacts/desktop')

/** The memory each program may use: Freedoom holds its whole WAD. */
const programs = [
  { name: 'freedoom', build: () => buildDoomProc(join(built, 'freedoom-proc')), maxMemoryBytes: 64 << 20, stackMemoryBytes: 16 << 20 },
  { name: 'life', build: () => buildLifeProc(join(built, 'life-proc')), maxMemoryBytes: 1 << 20, stackMemoryBytes: 256 << 10 },
]

const { values: { data } } = parseArgs({ options: { data: { type: 'boolean', default: false } } })
mkdirSync(packaged, { recursive: true })
if (!data) {
  for (const { name, build, ...limits } of programs) {
    const raw = readFileSync((await build()).path)
    // A live run keeps the program's memory between its steps, which only the resident form allows
    const { wasm, manifest } = continuationFile(await compileWasmContinuation(new Uint8Array(raw), { ...limits, allowWasi: true, residency: true }))
    writeFileSync(join(packaged, `${name}.continuation.wasm`), wasm)
    writeFileSync(join(packaged, `${name}.continuation.json`), JSON.stringify(manifest, null, 2) + '\n')
    console.log(`Built ${name}: ${raw.length} bytes, ${wasm.length} that can be stopped`)
  }
}

const freedoom = await buildFreedoomData(built), { license, source } = await doomProcSource()
// Both programs hold parts of wasi-libc and compiler-rt, whose licences are among the C toolchain's
const toolchain = readFileSync(join(root, 'packages/nix-autoport/clang/NOTICES.txt'))
const packages: Record<string, Record<string, Uint8Array>> = {
  freedoom: {
    ...Object.fromEntries(['freedoom2.wad', 'COPYING.txt', 'CREDITS.txt', 'CREDITS-MUSIC.txt'].map(file => [file, readFileSync(join(freedoom, file))])),
    'GPL-2.0.txt': license, 'TOOLCHAIN-NOTICES.txt': toolchain, 'freedoom-source.tar.gz': source,
  },
  life: { 'LICENSE.txt': readFileSync(join(root, 'LICENSE')), 'TOOLCHAIN-NOTICES.txt': toolchain },
}
for (const [name, files] of Object.entries(packages)) {
  const bytes = zip(files)
  writeFileSync(join(packaged, `${name}.lib.zip`), bytes)
  console.log(`Packed ${name}.lib.zip: ${bytes.length} bytes`)
}
