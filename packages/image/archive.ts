// SPDX-License-Identifier: MIT
// Packs the image, as packages/image/default.nix runs it: node archive.ts <files> <out>
// $out has the archive, and image.json, which says of it what Git has in packages/image/image.json.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { packImage } from '../../scripts/image.ts'

const [files, out] = process.argv.slice(2)
if (files === undefined || out === undefined) throw new Error('usage: archive.ts <files> <out>')
writeFileSync(join(out, 'image.json'), JSON.stringify(await packImage(files, out), null, 1) + '\n')
