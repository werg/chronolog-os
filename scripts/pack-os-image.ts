#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Pack the preinstalled image's files (packages/nix-autoport/artifacts/ without clang/, and jobs/)
// into the release archive scripts/fetch-os-image.ts fetches, and write its index:
//   node scripts/pack-os-image.ts [--out <dir>] [--repo werg/chronolog-os] [--no-tool-builds] [--jobs <n>]
// It first makes the coding tools' one-shot builds (scripts/build-tool-builds.ts:
// artifacts/tool-builds/ and tool-builds.json, which image preparation pins), so the release
// carries them and no image preparation builds them; --no-tool-builds keeps the ones there. It also
// makes the builds a Python job takes of the image's extension modules (scripts/build-python-job-builds.ts),
// those it lacks: none, or the new modules, all 80 MiB of them after a change of Chronolog's compiler or
// of the Python job's limits; --jobs says how many compile at a time (default: as cores and memory allow).
// Writes <out>/os-image-<sha12>.tar.zst (default out: dist/) and packages/nix-autoport/image-files.json
// (every file's sha256 and the archive's name, URL and sha256), then prints the `gh release` command
// that publishes the archive where the index says it is. Run it after any script that writes the
// image (scripts/nix-autoport.ts, build-python-image.ts, build-job-programs.ts), upload, and
// commit image-files.json (and python.json, when it made builds). The archive also goes to this machine's cache, so other checkouts here can
// fetch it before it is published.
// The archive is made reproducibly, as the Clang one is: the same files give the same bytes.
// Needs GNU tar and zstd.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { cacheOsImage, IMAGE_DIR, imageGap, OS_IMAGE_FILES_FORMAT, OS_IMAGE_INDEX, isImageFile, readImageIndex } from './fetch-os-image.ts'

const repo = resolve(import.meta.dirname, '..')
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** The image's files below `dir`, sorted (paths below packages/nix-autoport/). */
export function imageFiles(dir = IMAGE_DIR) {
  const out: string[] = []
  for (const top of ['artifacts', 'jobs']) {
    for (const entry of readdirSync(join(dir, top), { recursive: true, withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error(`OS_IMAGE_SYMLINK:${relative(dir, join(entry.parentPath, entry.name))}`)
      if (!entry.isFile()) continue
      const path = relative(dir, join(entry.parentPath, entry.name)).split('\\').join('/')
      if (isImageFile(path)) out.push(path)
    }
  }
  return out.sort()
}

/** The archive of the image in `dir`, and its index (image-files.json). The same files give the same bytes. */
export function packImage(dir = IMAGE_DIR, repository = 'werg/chronolog-os') {
  const paths = imageFiles(dir)
  const files = Object.fromEntries(paths.map(path => [path, sha256(readFileSync(join(dir, path)))]))
  const tar = execFileSync('tar', ['--format=posix', '--pax-option=delete=atime,delete=ctime', '--mtime=@0',
    '--owner=0', '--group=0', '--numeric-owner', '--mode=a+r,go-w', '--no-recursion', '--null', '-C', dir, '-T', '-', '-cf', '-'],
  { input: paths.join('\0') + '\0', maxBuffer: 2 ** 31 })
  const archive = execFileSync('zstd', ['-12', '-T1', '-c'], { input: tar, maxBuffer: 2 ** 31 })
  const digest = sha256(archive), tag = `os-image-${digest.slice(0, 12)}`, name = `${tag}.tar.zst`
  const url = `https://github.com/${repository}/releases/download/${tag}/${name}`
  return { archive, tag, index: { format: OS_IMAGE_FILES_FORMAT, archive: { name, url, sha256: digest, bytes: archive.length }, files } }
}

async function main() {
  const { values } = parseArgs({ options: {
    out: { type: 'string', default: join(repo, 'dist') },
    repo: { type: 'string', default: 'werg/chronolog-os' },
    'no-tool-builds': { type: 'boolean', default: false },
    jobs: { type: 'string' },
  } })
  if (!values['no-tool-builds']) {
    const { buildToolBuilds } = await import('./build-tool-builds.ts')
    const index = await buildToolBuilds({ log: (line: string) => console.log(line) })
    console.log(`tool builds: ${Object.keys(index.programs).length}; commit packages/nix-autoport/tool-builds.json with image-files.json`)
  } else if (!existsSync(join(IMAGE_DIR, 'tool-builds.json'))) {
    console.log('no tool-builds.json: the image pins no tool builds, so its tools build on first use')
  }
  const { compileJobs, refreshPythonJobBuilds } = await import('./build-python-job-builds.ts')
  await refreshPythonJobBuilds({ jobs: compileJobs(values.jobs), log: line => console.log(line) })
  const { archive, tag, index } = packImage(IMAGE_DIR, values.repo), { name, url, sha256: digest } = index.archive, paths = Object.keys(index.files)
  mkdirSync(values.out, { recursive: true })
  const archivePath = join(values.out, name)
  writeFileSync(archivePath, archive)
  writeFileSync(join(IMAGE_DIR, OS_IMAGE_INDEX), JSON.stringify(index, null, 1) + '\n')
  const gap = imageGap(IMAGE_DIR, readImageIndex())
  if (gap !== null) throw new Error(gap)
  cacheOsImage(archive, digest)
  const plain = paths.reduce((n, path) => n + readFileSync(join(IMAGE_DIR, path)).length, 0)
  console.log(`os image: ${paths.length} files, ${(plain / 2 ** 20).toFixed(1)} MiB -> ${archivePath} (${(archive.length / 2 ** 20).toFixed(1)} MiB, sha256 ${digest})`)
  console.log(`wrote packages/nix-autoport/${OS_IMAGE_INDEX}`)
  console.log('publish it with:')
  console.log(`  gh release create ${tag} --repo ${values.repo} --title "OS image files ${digest.slice(0, 12)}" ` +
    `--notes "The preinstalled image's files for scripts/fetch-os-image.ts (sha256 ${digest})" ${archivePath}`)
  console.log(`then check it: node scripts/fetch-os-image.ts --archive ${url}`)
}

if (process.argv[1] === import.meta.filename) await main()
