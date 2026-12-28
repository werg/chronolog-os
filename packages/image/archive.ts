// SPDX-License-Identifier: MIT
// Packs the image, as packages/image/default.nix runs it: node archive.ts <files> <out>
// $out has the archive, and image.json, which says of it what Git has in packages/image/image.json.
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IMAGE_INDEXES, packImage } from '../../scripts/image.ts'

const [files, out] = process.argv.slice(2)
if (files === undefined || out === undefined) throw new Error('usage: archive.ts <files> <out>')
// The archive takes the indexes by name: one that isn't named would be left out without a word
const unnamed = readdirSync(files).filter(name => name !== 'artifacts' && name !== 'jobs' && !name.startsWith('.image') && !IMAGE_INDEXES.includes(name))
if (unnamed.length > 0) throw new Error(`OS_IMAGE_EXTRA_FILE:${unnamed.join(' ')}`)
writeFileSync(join(out, 'image.json'), JSON.stringify(await packImage(files, out), null, 1) + '\n')
