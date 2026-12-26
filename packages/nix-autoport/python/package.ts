// SPDX-License-Identifier: MIT
// A built `autoport.python.image.<name>` as a Chronolog package: bin/python3.wasm and its lib tree
// (standard library, site-packages, bytecode), content-addressed, mounted at /pkg/python3, and the
// dynamic image's C headers (include/python3.13/), which extension builds in the OS read.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'

type CasStore = Parameters<typeof putPackageDag>[0]

interface PythonImagePackage {
  pname: string
  version: string
}

interface PythonImageManifest {
  format: string
  python: string
  packages: PythonImagePackage[]
}

export const PYTHON_ENV = Object.freeze({
  PYTHONHOME: '/pkg/python3', PYTHONDONTWRITEBYTECODE: '1', PYTHONHASHSEED: '0', PYTHONUTF8: '1',
  PYTHONNOUSERSITE: '1', MPLBACKEND: 'Agg',
})

function filesUnder(dir: string, prefix = '', out: Record<string, Uint8Array> = {}): Record<string, Uint8Array> {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) filesUnder(path, `${prefix}${name}/`, out)
    else out[prefix + name] = new Uint8Array(readFileSync(path))
  }
  return out
}

/** Store an image output directory in `cas`; returns `{ ref, libRoot, manifest, wasmBytes }`. */
export async function putPythonImage(cas: CasStore, dir: string, { name = 'python3' }: { name?: string } = {}) {
  const manifest = JSON.parse(readFileSync(join(dir, 'python-image.json'), 'utf8')) as PythonImageManifest
  if (manifest.format !== 'chronolog-python-image/v1') throw new Error('PYTHON_IMAGE_FORMAT')
  const wasm = new Uint8Array(readFileSync(join(dir, 'bin', 'python3.wasm')))
  const tree = await putTreeDag(cas, filesUnder(join(dir, 'lib')), 'public')
  const entry = 'bin/python3.wasm'
  const include = existsSync(join(dir, 'include')) ? filesUnder(join(dir, 'include'), 'include/') : {}
  const pkg = await putPackageDag(cas, {
    name, version: manifest.python, runtime: 'wasi-proc-v3',
    files: { [entry]: wasm, 'python-image.json': JSON.stringify(manifest), ...include },
    wasm: { entry, abi: 'wasi-proc-v3' },
    tool: {
      bin: { python3: entry, python: entry, py: entry },
      libRoot: tree.ref,
      description: `CPython ${manifest.python} with ${manifest.packages.map(p => `${p.pname} ${p.version}`).join(', ') || 'no extension packages'} built in`,
      env: { ...PYTHON_ENV },
    },
  }, 'public')
  return { ref: pkg.ref, libRoot: tree.ref, manifest, wasmBytes: wasm.length }
}
