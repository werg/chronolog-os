// SPDX-License-Identifier: MIT
// Optional integration gate. Run scripts/build-specialty.mjs first.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { readDriveRange } from '../packages/wasm-os/src/drive-read.mjs'
import { extractZipEntries } from '../packages/wasm-os/src/env.mjs'
import { installOsPackageFromVfs } from '../packages/wasm-os/src/install-built.mjs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, installOsPackage, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { putWasiToolPackage } from '../packages/wasm-os/src/registry.mjs'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

for (const pkgName of ['resvg', 'ruff', 'dot', 'biome', 'wcc', 'typst']) {
  const path = new URL('../packages/specialty/artifacts/' + pkgName + '.wasm', import.meta.url)
  test(`${pkgName} runs as a lazy package in the WASI shell`, {
    skip: !existsSync(path) && 'run node scripts/build-specialty.mjs first',
    timeout: 90000,
  }, async t => {
    const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
    const identity = createLogIdentity()
    const genesis = await createLog(host, { finality: quickSettlement(host),
      creator: identity, creatorAccountId: 'specialty',
      domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
    })
    const app = await LogApplicationSession.open({
      genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' }, attest: false },
    })
    t.after(() => app.close())
    await app.sync()
    const imports = await seedStandardModules(/** @type {any} */ (app.cas)) // each vendored package declares its own copy of the class
    assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
    await app.sync()
    const name = 'dev'
    await createOs(app, { name, maxFuel: pkgName === 'typst' ? 2_000_000_000 : undefined })
    const root = new URL('./' + pkgName + '-lib/', path)
    const libFiles = pkgName === 'dot'
      ? extractZipEntries(readFileSync(new URL('./dot.lib.zip', path)))
      : existsSync(root) ? Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(item => item.isFile()).map(item => {
        const file = resolve(item.parentPath, item.name)
        return [relative(fileURLToPath(root), file).split(sep).join('/'), readFileSync(file)]
      })) : null
    const { ref } = await putWasiToolPackage(app.cas, { name: pkgName, wasmBytes: readFileSync(path), libFiles })
    await installOsPackage(app, { name, pkgName, ref })
    const run = async (cmd, exit = 0) => {
      const r = await runOnOs(app, { name, cmd })
      assert.equal(r.result?.exitCode, exit, [cmd, r.code, r.result?.stderr].join(' '))
      return r.result.stdout
    }
    if (pkgName === 'typst') {
      await run("echo '= Hello' > report.typ && typst compile report.typ report.pdf")
      assert.match(await run('head -n 1 report.pdf'), /^%PDF-/u)
      await run('typst compile report.typ report.svg')
      assert.match(await run('cat report.svg'), /<svg/u)
      await run('typst compile report.typ report.png')
      assert.ok(Number.parseInt(await run('wc -c < report.png'), 10) > 64)
    } else if (pkgName === 'wcc') {
      await run(`printf '#include <stdio.h>\\nint main(void) { puts("Hello from C"); return 0; }\\n' > hello.c`)
      await run('wcc hello.c -o hello.wasm')
      const file = present(await readDriveRange(app, (topic, input) => app.query(topic, input), 'vfs', { path: '/hello.wasm', length: 1 << 20 }))
      assert.equal(Buffer.from(present(file.base64), 'base64').byteLength, file.size, 'the compiled program reads back whole')
      const sha256 = createHash('sha256').update(Buffer.from(present(file.base64), 'base64')).digest('hex')
      const build = { name, path: '/mnt/hello.wasm', pkgName: 'hello', sha256 }
      await assert.rejects(installOsPackageFromVfs(app, { ...build, sha256: '0'.repeat(64) }), /DIGEST_MISMATCH/u)
      await installOsPackageFromVfs(app, build)
      assert.equal(await run('hello'), 'Hello from C\n')
    } else if (pkgName === 'dot') {
      const notice = await run('cat /pkg/dot/lib/THIRD_PARTY_NOTICES.txt')
      assert.match(notice, /Eclipse Public License - v 2\.0/u)
      assert.match(notice, /graphviz\/graphviz\/-\/tree\/16\.1\.3/u)
      const cmd = "echo 'digraph { app -> gateway }' | dot -Tsvg"
      const svg = await run(cmd)
      assert.match(svg, /<svg/u)
      assert.match(svg, /<title>gateway<\/title>/u)
      assert.equal(await run(cmd), svg)
      await run("echo 'broken' | dot", 1)
    } else if (pkgName === 'biome') {
      assert.equal(await run('echo "let n:number=1" > a.ts && biome format --write a.ts && cat a.ts'), 'let n: number = 1;\n')
      await run('echo "debugger;" | biome lint --stdin-file-path example.js', 1)
      await run('echo "{bad}" | biome format --stdin-file-path example.json', 1)
    } else if (pkgName === 'ruff') {
      assert.equal(await run('echo "x=[1,2]" > a.py && ruff format a.py && cat a.py'), 'x = [1, 2]\n')
      assert.match(await run('echo "import os" | ruff check -', 1), /F401/u)
      assert.equal(await run(`printf 'import sys\\nimport os\\n' | ruff check --select I --fix -`), 'import os\nimport sys\n')
    } else {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>'
      await run(`echo '${svg}' > a.svg && resvg a.svg a.png && resvg - b.png < a.svg && cmp a.png b.png`)
      assert.ok(Number.parseInt(await run('wc -c < a.png'), 10) > 50)
    }
  })
}
