// SPDX-License-Identifier: MIT
// Exercise both the actual WASI driver and LLVM through the metered host.
// Run scripts/build-cc.py to enable locally. The release workflow requires it.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import {
  casRef, ContentAddressedStore, executeWasiProcV3, MemoryBytesStore,
  putBlobDag, WASI_PROC_V3_DESCRIPTOR_FORMAT,
} from '@chronolog/peer-session/kernel'
import { extractZipEntries } from '../packages/wasm-os/src/env.mjs'
import { SHELL_WASM_PATH } from '../packages/wasm-os/src/os.mjs'
import { putWasiToolPackage } from '../packages/wasm-os/src/registry.mjs'

const path = name => new URL('../packages/specialty/artifacts/' + name, import.meta.url)
test('cc uses guest Clang and LLD to build runnable WASI commands from C and C++', {
  skip: !existsSync(path('cc.wasm')) && 'run python3 scripts/build-cc.py first',
  timeout: 600_000,
}, async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const packages = {}
  for (const name of ['llvm', 'cc']) {
    const libFiles = extractZipEntries(readFileSync(path(name + '.lib.zip')))
    const notices = Buffer.from(libFiles['THIRD_PARTY_NOTICES.txt']).toString()
    assert.match(notices, /Apache License/u)
    assert.match(notices, /musl as a whole/u)
    const pkg = await putWasiToolPackage(cas, {
      name, wasmBytes: readFileSync(path(name + '.wasm')),
      libFiles,
    })
    packages[name] = pkg.ref
  }
  const shell = await putBlobDag(cas, readFileSync(SHELL_WASM_PATH), 'public')
  const run = async (program, args, mounts) => {
    const result = await executeWasiProcV3({
      cas, context: {}, partition: 'public',
      descriptor: {
        format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3',
        program, packages: mounts, maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 500_000_000,
      },
      inputs: { args, env: { PWD: '/mnt' }, packageInodes: 'path-v1' },
    })
    const output = /** @type {import('./helpers.mjs').WasiRunOutput} */ (result.output)
    assert.equal(output.exitCode, 0, output.rejected ?? output.stderr)
    return output
  }
  for (const [ext, header, call] of [['c', 'stdio.h', 'puts'], ['cpp', 'cstdio', 'std::puts']]) {
    const cmd = `printf '#include <${header}>\\nint main(){${call}("${ext}");}\\n' > main.${ext} && cc main.${ext} -o tool.wasm`
    const built = await run(casRef(shell.hash), ['sh', '-c', cmd], packages)
    assert.ok(built.commands)
    const file = built.commands.find(c => c.command === 'writeFile' && c.arguments.path === '/tool.wasm')
    assert.ok(file)
    const wasm = Buffer.from(file.arguments.base64, 'base64')
    const { hash } = await putBlobDag(cas, wasm, 'public')
    const tool = await run(casRef(hash), ['tool'], {})
    assert.equal(tool.stdout, ext + '\n')
  }
})
