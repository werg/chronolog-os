// SPDX-License-Identifier: MIT
// `make -j` in the OS: the compilers it starts compute at the same time where the session has
// reducer workers, and what they write, print and use is what one thread gives.
// Needs the image's Clang (scripts/fetch-clang-image.ts).
import assert from 'node:assert/strict'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { contentInStore } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createNodeReducerHostAt } from '@chronolog/peer-session/native'
import { createOs, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'

const UNITS = 6

test('make -j compiles at the same time on a session with workers, and gives what one thread gives', { timeout: 600_000 }, async t => {
  const store = new MemoryBytesStore(), cas = new ContentAddressedStore({ store })
  const image = (await osImageRoot(cas)).ref, held = await cas.reachable([image.slice('cas:sha256-'.length)])
  const content = contentInStore({ store, whole: async hashes => hashes.map(hash => held.has(hash)) })
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), content: [content] }), identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity, creatorAccountId: 'builder',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  const device = async (workers: boolean) => {
    const reducerHost = workers ? createNodeReducerHostAt({ workerUrl: new URL(import.meta.resolve('@chronolog/peer-session/reducer-worker')) }) : undefined
    const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' }, attest: false }, ...(reducerHost === undefined ? {} : { reducerHost }) })
    t.after(async () => { await app.close(); await reducerHost?.close() })
    await app.sync()
    return app
  }
  const first = await device(false), imports = await seedStandardModules(first.cas)
  assert.ok((await first.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await first.sync()
  await createOs(first, { name: 'dev', image })
  const wrote = await runOnOs(first, { name: 'dev', cmd: `cd /mnt && for i in $(seq 1 ${UNITS}); do printf '#include <stdio.h>\\n#include <stdlib.h>\\n#include <string.h>\\n#include <math.h>\\nint unit%s(int n) { int s = 0; for (int i = 0; i < n; i++) s += i %% (%s + 1); return s; }\\n' $i $i > u$i.c; done
printf 'all: ${Array.from({ length: UNITS }, (_, i) => `u${i + 1}.o`).join(' ')}\\n%%.o: %%.c\\n\\t@cc -O2 -c $< -o $@ && echo $@\\n' > Makefile; cat Makefile` })
  assert.equal(present(wrote.result).exitCode, 0, present(wrote.result).stderr)
  await first.sync()
  // One operation on two devices: a compiler names its temporary files by chance, which another operation has other numbers for,
  // and what make does with the names it lists costs more or less fuel
  const build = async (app: typeof first) => {
    const sh = async (cmd: string, operationId: string) => present((await runOnOs(app, { name: 'dev', cmd, operationId, ephemeral: 'always' })).result)
    // The compiler is there and compiled
    assert.equal((await sh('cd /tmp && cp /mnt/u1.c . && cc -c u1.c -o u1.o', 'warm')).exitCode, 0)
    const from = performance.now(), made = await sh(`cd /mnt && make -j${UNITS} && sha256sum *.o`, 'make'), ms = performance.now() - from
    assert.equal(made.exitCode, 0, made.stderr)
    return { stdout: made.stdout, stderr: made.stderr, usage: made.usage, ms }
  }
  const one = await build(first), many = await build(await device(true))
  t.diagnostic(`make -j${UNITS}: ${Math.round(one.ms)} ms on one thread, ${Math.round(many.ms)} ms with workers`)
  assert.equal(one.stdout.trim().split('\n').length, 2 * UNITS)
  assert.deepEqual([many.stdout, many.stderr, many.usage], [one.stdout, one.stderr, one.usage])
})
