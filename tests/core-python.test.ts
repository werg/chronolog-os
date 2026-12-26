// SPDX-License-Identifier: MIT
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/materializer'
import { buildPython } from '../packages/core/python.ts'
import { pythonLibraryDirs } from '../packages/wasm-os/src/env.ts'
import { installOsHost } from '../packages/wasm-os/src/os.ts'
import { present } from './present.ts'

test('larger jobs opt in per binding, without changing cached defaults', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const original = await installOsHost(cas)
  const large = await installOsHost(cas, { maxFuel: 8_000_000_000, maxMemoryBytes: 128 * 1024 * 1024 })
  assert.notEqual(original.descriptor, large.descriptor)
  assert.equal((await installOsHost(cas)).descriptor, original.descriptor)
})

test('Core CPython renders YAML, runs pytest and factors an integer without native extensions', {
  skip: !process.env.CORE_PYTHON_DIR && 'Run node packages/core/python.ts <dir> and set CORE_PYTHON_DIR',
  timeout: 240000,
}, async () => {
  // Each vendored package declares its own copy of the class
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 256 * 1024 * 1024 }) as unknown as Parameters<typeof executeWasiProcV3>[0]['cas']
  const releases = await buildPython(cas as unknown as Parameters<typeof buildPython>[0], present(process.env.CORE_PYTHON_DIR))
  const packages = Object.fromEntries(Object.entries(releases).map(([name, p]) => [name, p.ref]))
  packages.python3 = present(packages.cpython)
  const descriptor = {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program: present(packages.cpython),
    packages, maxMemoryBytes: 128 * 1024 * 1024, maxFuel: 8_000_000_000,
  }
  // The environment a preset's lock gives every run: its libraries' /pkg/<name>/lib, which the
  // image's Python appends to its path (it no longer looks for them)
  const env = { CHRONOLOG_PYTHON_LIBDIRS: await pythonLibraryDirs(cas as unknown as Parameters<typeof pythonLibraryDirs>[0], packages) }
  for (const [code, expected] of ([
    ["import yaml, jinja2; print(jinja2.Template('{{ n }}').render(yaml.safe_load('n: 7')))", /^7\n$/u],
    ["import pytest; open('/tmp/test_demo.py','w').write('def test_sum(): assert sum([3,4]) == 7'); raise SystemExit(pytest.main(['-q', '/tmp/test_demo.py']))", /1 passed/u],
    ['import sympy; print(sympy.factorint(77))', /7: 1, 11: 1/u],
  ] as [string, RegExp][])) {
     // open JSON, read by field
    const { output } = await executeWasiProcV3({
      descriptor, cas, inputs: { args: ['python3', '-c', code], env }, partition: 'public', context: {},
    }) as { output: import('./helpers.ts').WasiRunOutput }
    assert.equal(output.exitCode, 0, output.stderr)
    assert.match(output.stdout ?? '', expected)
  }
})
