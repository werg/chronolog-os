// SPDX-License-Identifier: MIT
// libffi for wasm32-wasip1 (packages/nix-autoport/python/libffi), the library CPython's _ctypes
// calls C through. Its checks (libffi/ffi-test.c) are built from the sources and run in the OS:
// the image's Python writes dispatch.c and the image's Clang compiles (clang.json,
// scripts/fetch-clang-image.ts). Each call through ffi_call equals the direct call, and the port
// refuses what it cannot call.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { contentInStore } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, osImageRoot, PREINSTALLED_DIR, runOnOs } from '../packages/wasm-os/src/os.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

assert.ok(existsSync(join(PREINSTALLED_DIR, 'clang.json')) && existsSync(join(PREINSTALLED_DIR, 'artifacts', 'clang', 'bin', 'llvm.wasm')),
  'the image has no Clang: run scripts/fetch-clang-image.ts (or build it: scripts/build-clang-image.ts)')

const SOURCES = ['ffi.h', 'ffi_wasm.h', 'ffi.c', 'gen-dispatch.py', 'ffi-test.c']

/** An OS with the image's Python and Clang. */
async function openOs(t: { after(run: () => unknown): void }) {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  const image = (await osImageRoot(cas)).ref
  const held = await cas.reachable([image.slice('cas:sha256-'.length)])
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(),
    content: [contentInStore({ store, whole: async hashes => hashes.map(hash => held.has(hash)) })] })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity, creatorAccountId: 'builder',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false } })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  await createOs(app, { name: 'dev', image })
  return async (cmd: string, stdin?: string) => {
    const run = await runOnOs(app, { name: 'dev', cmd, ...(stdin !== undefined && { stdin }) })
    assert.ok(run.result, run.code)
    assert.equal(run.result.exitCode, 0, run.result.stderr || run.result.stdout)
    return run.result.stdout
  }
}

test('built from the sources with the OS\'s Python and Clang, each call through ffi_call equals the direct call', { timeout: 900_000 }, async t => {
  const sh = await openOs(t)
  await sh('mkdir -p /mnt/ffi')
  for (const file of SOURCES) {
    await sh(`cat > /mnt/ffi/${file}`, readFileSync(new URL(`../packages/nix-autoport/python/libffi/${file}`, import.meta.url), 'utf8'))
  }
  // The commands of packages/nix-autoport/python/libffi.nix.
  const output = await sh(['cd /mnt/ffi', 'python3 -I gen-dispatch.py > dispatch.c',
    'cc -O2 -g0 -Wall -Wextra -Werror -I. -c ffi.c -o ffi.o', 'cc -O2 -g0 -Wall -Wextra -Werror -I. -c dispatch.c -o dispatch.o',
    'ar rcs libffi.a ffi.o dispatch.o', 'cc -O2 -g0 -Wall -Wextra -Werror -I. ffi-test.c -L. -lffi -o ffi-test', './ffi-test'].join(' && '))
  assert.match(output, /\n[1-9]\d* checks, 0 failed\n$/u)
})
