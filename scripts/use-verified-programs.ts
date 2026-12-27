#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Put the programs that two machines built alike (scripts/verify-wasi-builds.ts) in the place of the committed
// ones, and make again whatever goes by their bytes: the tools' continuations, the one-shot builds of the image
// and those builds' entries in image-files.json.
//   node scripts/use-verified-programs.ts <directory>
// The committed programs may come from another machine, whose compiler writes other bytes. A build that goes by
// those is never found, and each device would make its own at the first command.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { TOOL_BUILDS_DIR } from '../packages/wasm-os/src/os.ts'
import { buildToolBuilds } from './build-tool-builds.ts'
import { IMAGE_DIR, OS_IMAGE_INDEX, readImageIndex } from './fetch-os-image.ts'

const [from] = process.argv.slice(2)
if (from === undefined) throw new Error('use: node scripts/use-verified-programs.ts <directory>')
const root = resolve(import.meta.dirname, '..')
for (const dir of ['packages/wasm-os/artifacts', 'packages/wasm-os-tools/artifacts']) {
  for (const file of readdirSync(join(root, dir))) {
    // zk.wasm is Chronolog's own build; the continuations are made from the programs below
    if (!file.endsWith('.wasm') || file === 'zk.wasm' || file.endsWith('.continuation.wasm')) continue
    copyFileSync(join(from, file), join(root, dir, file))
  }
}
mkdirSync(join(root, 'packages/wasm-os/target'), { recursive: true })
copyFileSync(join(from, 'js-job.wasm'), join(root, 'packages/wasm-os/target/js-job.wasm'))
execFileSync(process.execPath, [join(root, 'scripts/build-tools-job.ts')], { stdio: 'inherit' })

await buildToolBuilds({ log: line => { console.log(line) } })
const below = `artifacts/${TOOL_BUILDS_DIR}/`, index = readImageIndex()
const files = Object.entries(index.files).filter(([path]) => !path.startsWith(below))
for (const file of readdirSync(join(IMAGE_DIR, below))) {
  files.push([below + file, createHash('sha256').update(readFileSync(join(IMAGE_DIR, below, file))).digest('hex')])
}
files.sort(([a], [b]) => a < b ? -1 : 1)
writeFileSync(join(IMAGE_DIR, OS_IMAGE_INDEX), JSON.stringify({ ...index, files: Object.fromEntries(files) }, null, 1) + '\n')
