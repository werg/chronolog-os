// SPDX-License-Identifier: MIT
// Host-side builder. No network, toolchain or native imports enter the guest.
import { readFileSync } from 'node:fs'
export { exportNamedFunction, stripCustomSections } from './python-wasm.ts'

// The chronolog module (chronolog.py): /dev/chronolog's calls from Python.
const bridge = readFileSync(new URL('./chronolog.py', import.meta.url))

// The IPython session driver imports IPython only when used. Mount the pinned
// IPython libraries (the python preset does) to run `python3 -m chronolog_ipython`.
const ipythonDriver = readFileSync(new URL('./chronolog_ipython.py', import.meta.url))
// The notebook kernel (`python3 -m chronolog_kernel`, notebook-kernel.ts) uses
// IPython when it is mounted and the standard library otherwise.
const kernelDriver = readFileSync(new URL('./chronolog_kernel.py', import.meta.url))
const source = (name: string) => readFileSync(new URL(name, import.meta.url))

/**
 * The Chronolog modules every /pkg/python3 adds to its standard library, by path below lib/: the
 * chronolog module, the IPython and kernel drivers, pip's adapter, the site hook that loads it, and what that hook adapts.
 */
export const PYTHON_DRIVERS = Object.freeze({
  'python3.13/chronolog.py': bridge, 'python3.13/chronolog_ipython.py': ipythonDriver, 'python3.13/chronolog_kernel.py': kernelDriver,
  'python3.13/chronolog_pip.py': source('./chronolog_pip.py'), 'python3.13/sitecustomize.py': source('./sitecustomize.py'),
  'python3.13/chronolog_pytest.py': source('./chronolog_pytest.py'),
  'python3.13/chronolog_hot.py': source('./chronolog_hot.py'),
  'python3.13/chronolog_jit.py': source('./chronolog_jit.py'),
  'python3.13/chronolog_kernels.py': source('./chronolog_kernels.py'),
  'python3.13/chronolog_adapt.py': source('./chronolog_adapt.py'),
})

/** Where site finds the image's libraries: one `.pth` in /pkg/python3's site-packages. */
export const PYTHON_LIBRARIES_PTH = 'python3.13/site-packages/chronolog-image.pth'

/**
 * The `.pth` that puts each library mount (/pkg/<name>/lib) on every Python's path, after the
 * standard library and the user site (where pip installs), so importlib.metadata and pip see the
 * libraries' dist-info as installed.
 */
export function librariesPth(names: Iterable<string>) {
  return Buffer.from(['# The image\'s Python libraries, each mounted at /pkg/<name>/lib.',
    ...[...new Set(names)].sort().map(name => `/pkg/${name}/lib`), ''].join('\n'))
}
