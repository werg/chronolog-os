// SPDX-License-Identifier: MIT
// Packs the image, as packages/image/default.nix runs it: node archive.ts <files> <out>
// $out has the archive, and the indexes that go into packages/nix-autoport.
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { OS_IMAGE_INDEX } from '../../scripts/fetch-os-image.ts'
import { packImage } from '../../scripts/pack-os-image.ts'

const [files, out] = process.argv.slice(2)
if (files === undefined || out === undefined) throw new Error('usage: archive.ts <files> <out>')
const { archive, index } = packImage(files), indexes = join(out, 'indexes')
mkdirSync(indexes, { recursive: true })
for (const name of readdirSync(files)) if (name.endsWith('.json')) copyFileSync(join(files, name), join(indexes, name))
writeFileSync(join(indexes, OS_IMAGE_INDEX), JSON.stringify(index, null, 1) + '\n')
writeFileSync(join(out, index.archive.name), archive)
