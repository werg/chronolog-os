// SPDX-License-Identifier: MIT
// Core's Python is the image's (python.json): the `cpython` release is the package of /pkg/python3
// under Core's name (preinstalledPythonRelease), and its OCI layers are that interpreter and its
// library. Core's libraries are pinned pure trees at /pkg/<name>/lib, which the image's Python puts
// on its path. Only release builders fetch archives. Every archive is pinned, including the two
// source-only fallbacks, and no upstream packaging hook is executed.
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { extractZipEntries, importLibraryTreeToCas } from '../wasm-os/src/env.ts'
import { download } from '../wasm-os/src/imports.ts'
import { PREINSTALLED_DIR, preinstalledPythonRelease } from '../wasm-os/src/os.ts'
import { runPython } from '../wasm-os/src/python-node.ts'
import { ownedTempDir } from '../../scripts/owned-temp-dir.ts'
import sources from './python-sources.json' with { type: 'json' }
import type { Cas } from '../wasm-os/src/shapes.ts'

export type Pin = { version: string, url: string, sha256: string }
const pins = (sources as Record<string, Pin>)

export const pythonLibraries = Object.freeze(Object.keys(sources).sort())

/**
 * Fetch and check the pinned library archives into `dir`, build their trees (prepare-python.py, run by the
 * image's Python), and write the OCI layers of the image's interpreter: cpython.wasm (bin/python3.wasm) and
 * cpython.lib.zip (its library below lib/, and LICENSE).
 */
export async function preparePython(dir: string, { fetchFn = fetch } = {}) {
  await mkdir(dir, { recursive: true })
  for (const pin of Object.values(sources)) {
    const file = join(dir, (pin.url.split('/').at(-1) as string))
    let bytes
    try { bytes = await readFile(file) } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      bytes = await download(pin.url, (url, opts) => fetchFn(url, { ...opts, redirect: 'error', signal: AbortSignal.timeout(120000) }))
    }
    if (createHash('sha256').update(bytes).digest('hex') !== pin.sha256) throw new Error('CORE_DIGEST_MISMATCH:' + file)
    await writeFile(file, bytes)
  }
  await runPython(['-I', '-S', '-B', '/core/prepare-python.py', '/out', '/out'], { '/core': import.meta.dirname, '/out': dir })
  await prepareInterpreter(dir)
}

export async function prepareInterpreter(dir: string) {
  const index = JSON.parse(await readFile(join(PREINSTALLED_DIR, 'python.json'), 'utf8'))
  const slot = join(PREINSTALLED_DIR, 'artifacts', index.python.dir)
  await writeFile(join(dir, 'cpython.wasm'), await readFile(join(slot, 'bin/python3.wasm')))
  // The dynamic image has no top-level LICENSE. Package the license from the
  // same pinned CPython source tarball and require it for every new version.
  const license = join(import.meta.dirname, 'licenses', 'CPython-' + index.python.version + '.txt')
  const library = ['LICENSE', ...Object.keys(index.python.files).filter(path => path.startsWith('lib/')).sort()]
  const work = ownedTempDir('chronolog-core-python-')
  await writeFile(join(work, 'list'), library.join('\n'))
  await copyFile(license, join(work, 'LICENSE'))
  await runPython(['-I', '-S', '-B', '-c', OCI_LIBRARY, '/slot', '/out/cpython.lib.zip', '/work/LICENSE', '/work/list'],
    { '/slot': slot, '/out': dir, '/work': work })
}

// The interpreter's library as one zip, its paths below lib/ (python3.13/...) and LICENSE, with
// fixed timestamps so the layer's digest names its contents.
const OCI_LIBRARY = String.raw`
import sys, zipfile
slot, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w') as dest:
    for path in open(sys.argv[4]).read().split('\n'):
        info = zipfile.ZipInfo(path[4:] if path.startswith('lib/') else path)
        with open(sys.argv[3] if path == 'LICENSE' else slot + '/' + path, 'rb') as source:
            dest.writestr(info, source.read(), compress_type=zipfile.ZIP_DEFLATED)
`

/** Core's Python releases: the image's interpreter as `cpython`, and each pinned library. */
export async function buildPython(cas: Cas, dir: string) {
  const packages: Record<string, { version: string, ref: string }> = { cpython: await preinstalledPythonRelease(cas, { name: 'cpython' }) }
  for (const name of pythonLibraries) {
    const files = extractZipEntries(await readFile(join(dir, name + '.lib.zip')))
    const pin = pins[name]
    if (!pin) throw new Error('CORE_PYTHON_PIN_MISSING:' + name)
    const { version } = pin
    const { ref } = await importLibraryTreeToCas(cas, { name, version, files, description: 'Python library ' + name })
    packages[name] = { ref, version }
  }
  return packages
}

if (import.meta.main) {
  const dir = process.argv[2]
  if (!dir) throw new Error('usage: prepare-python <dir>')
  await preparePython(dir)
}
