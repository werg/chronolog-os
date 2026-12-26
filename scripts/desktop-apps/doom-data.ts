// SPDX-License-Identifier: MIT
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { ownedTempDir } from '../owned-temp-dir.ts'
import { defaultTendriller, templateDirs } from './layout.ts'

const run = promisify(execFile)
const version = '0.13.0'
const release = 'freedoom-' + version
const upstream = 'https://github.com/freedoom/freedoom/releases'
const archiveUrl = `${upstream}/download/v${version}/${release}.zip`
// Listed in the official release's signed CHECKSUM file.
const archiveDigest = '3f9b264f3e3ce503b4fb7f6bdcb1f419d93c7b546f4df3e874dd878db9688f59'
const wadFile = 'freedoom2.wad'
const wadDigest = 'a8772e088847032510d97ba2312406a6998f21cbab44d4ff10696faa9c0ecd4b'
const notices = ['COPYING.txt', 'CREDITS.txt', 'CREDITS-MUSIC.txt']
// Leave space for the quotes and newline while splitting at base64 boundaries.
const pieceSize = 3 * 1024 * 1024 - 4
const fileBufferLimit = 32 * 1024 * 1024
const mapLumps = ['THINGS', 'LINEDEFS', 'SIDEDEFS', 'VERTEXES', 'SEGS',
  'SSECTORS', 'NODES', 'SECTORS', 'REJECT', 'BLOCKMAP']

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function inspectWad(wad: Buffer) {
  if (sha256(wad) !== wadDigest) throw new Error('Freedoom Phase 2 WAD SHA-256 mismatch')
  if (wad.length < 12 || wad.toString('ascii', 0, 4) !== 'IWAD') {
    throw new Error('Expected the upstream Freedoom Phase 2 IWAD')
  }
  const count = wad.readUInt32LE(4)
  const directory = wad.readUInt32LE(8)
  if (directory < 12 || directory + count * 16 !== wad.length) {
    throw new Error('Invalid Freedoom lump directory')
  }
  const lumps = Array.from({length: count}, (_, i) => {
    const entry = directory + i * 16
    const offset = wad.readUInt32LE(entry)
    const length = wad.readUInt32LE(entry + 4)
    if (offset + length > directory) throw new Error('Freedoom lump is outside the data region')
    return { offset, length, name: wad.toString('ascii', entry + 8, entry + 16).replace(/\0+$/, '') }
  })
  const map = lumps.findIndex(({name}) => name === 'MAP01')
  if (map < 0 || !mapLumps.every((name, i) => lumps[map + i + 1]?.name === name)) {
    throw new Error('Incomplete Freedoom MAP01')
  }
  const things = lumps[map + 1]
  if (!things) throw new Error('Incomplete Freedoom MAP01')
  const {offset, length} = things
  if (length % 10 !== 0) throw new Error('Invalid Freedoom MAP01 THINGS records')
  const playerStarts: { player: number, x: number, y: number, angle: number, flags: number }[] = []
  for (let cursor = offset; cursor < offset + length; cursor += 10) {
    const player = wad.readUInt16LE(cursor + 6)
    if (player >= 1 && player <= 4) {
      playerStarts.push({
        player,
        x: wad.readInt16LE(cursor),
        y: wad.readInt16LE(cursor + 2),
        angle: wad.readInt16LE(cursor + 4),
        flags: wad.readUInt16LE(cursor + 8),
      })
    }
  }
  if (playerStarts.length !== 4 || ![1, 2, 3, 4].every(player =>
    playerStarts.some(start => start.player === player && (start.flags & 7) === 7 && !(start.flags & 64)))) {
    throw new Error('Freedoom MAP01 must have all four cooperative player starts')
  }
  return { map: 'MAP01', playerStarts }
}

export async function build(out: string) {
  const scratch = ownedTempDir('chronolog-freedoom-')
  const destination = resolve(out, 'doom-data')
  try {
    const cached = process.env.CHRONOLOG_FREEDOOM_ARCHIVE
    const archive = cached ? resolve(cached) : join(scratch, release + '.zip')
    if (!cached) {
      await run('curl', ['--fail', '--location', '--retry', '2', '--max-time', '180',
        '--silent', '--show-error', '--output', archive, archiveUrl])
    }
    if (sha256(await readFile(archive)) !== archiveDigest) {
      throw new Error('Freedoom release archive SHA-256 mismatch')
    }
    async function extract(file: string): Promise<Buffer> {
      const {stdout} = await run('unzip', ['-p', archive, release + '/' + file],
        {encoding: 'buffer', maxBuffer: fileBufferLimit})
      return stdout
    }
    const wad = await extract(wadFile)
    const map = inspectWad(wad)
    await mkdir(destination, {recursive: true})
    for (const file of notices) await writeFile(join(destination, file), await extract(file))
    // Publish the WAD as one complete file for consumers preparing the engine.
    const temporary = await mkdtemp(join(destination, '.freedoom-'))
    try {
      await writeFile(join(temporary, wadFile), wad)
      await rename(join(temporary, wadFile), join(destination, wadFile))
    } finally {
      await rm(temporary, {recursive: true, force: true})
    }
    const provenance = {
      release: version, archive: archiveUrl, archiveDigest, file: wadFile,
      bytes: wad.length, digest: wadDigest, ...map,
    }
    await writeFile(join(destination, 'PROVENANCE.json'), JSON.stringify(provenance, null, 2) + '\n')
    return destination
  } finally {
    await rm(scratch, {recursive: true, force: true})
  }
}

export async function embed(directory: string, destination: string) {
  const wad = await readFile(join(directory, wadFile))
  inspectWad(wad)
  const compressed = gzipSync(wad, {level: 9})
  const encoded = compressed.toString('base64')
  const parts = Math.ceil(encoded.length / pieceSize)
  const licenses: { release: string, source: string, files: Record<string, string> } = { release: version, source: `${upstream}/tag/v${version}`, files: {} }
  for (const file of notices) licenses.files[file] = await readFile(join(directory, file), 'utf8')
  await mkdir(destination, {recursive: true})
  for (let i = 0; i < parts; i++) {
    const part = encoded.slice(i * pieceSize, (i + 1) * pieceSize)
    await writeFile(join(destination, `freedoom-${i}.json`), JSON.stringify(part) + '\n')
  }
  for (const name of await readdir(destination)) {
    const stale = /^freedoom-(\d+)\.json$/.exec(name)
    if (stale && Number(stale[1]) >= parts) await rm(join(destination, name))
  }
  await writeFile(join(destination, 'freedoom-licenses.json'), JSON.stringify(licenses) + '\n')
  await writeFile(join(destination, 'freedoom.json'), JSON.stringify({digest: wadDigest, parts}) + '\n')
  console.log(`Freedoom Phase 2 ${version} · ${wad.length} WAD bytes · ${compressed.length} gzip bytes · ${parts} pieces`)
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const out = resolve(process.argv[2] ?? join(import.meta.dirname, '../../artifacts/desktop'))
  const destination = resolve(process.argv[3] ?? templateDirs(defaultTendriller).external)
  const directory = await build(out)
  await embed(directory, destination)
}
