// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { checkVerdict, GATES, hashGateInputs, writeVerdict } from '../scripts/ci-gate-cache.ts'
import { ownedTempDir } from './temp-dir.ts'

test('ci-gate-cache scopes rust vs OS inputs and honors expiry and full-run bypass', () => {
  const dir = ownedTempDir('chronolog-os-gate-cache-')
  try {
    const put = (rel: string, text = `// ${rel}\n`) => {
      mkdirSync(join(dir, rel, '..'), { recursive: true })
      writeFileSync(join(dir, rel), text)
    }
    // Every path that a gate names, so that the hash finds it, and some that none does
    for (const gate of Object.values(GATES)) for (const path of 'only' in gate ? gate.only : gate.except) put(/\.\w+$/u.test(path) ? path : path + '/file')
    for (const rel of ['.gitignore', 'packages/wasm-os/src/http.ts', 'scripts/image.ts', 'scripts/desktop-apps/bridge.ts']) put(rel)
    put('.gitignore', '*.zip\n')
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['add', '-A'], { cwd: dir })
    const digest = (gate: string) => hashGateInputs(gate, { base: dir }).digest
    const osGates = Object.keys(GATES).filter(gate => gate !== 'rust')
    const rust = digest('rust')
    let os = osGates.map(digest)

    // Neither the docs nor what a run fetches or builds
    put('docs/file', '# updated\n')
    put('packages/wasm-os-apps/artifacts/life.lib.zip')
    put('untracked.ts')
    assert.deepEqual([digest('rust'), ...osGates.map(digest)], [rust, ...os])

    // Any file that a test may import counts for the OS, and not for the Rust programs
    for (const rel of ['packages/wasm-os/src/http.ts', 'scripts/image.ts', 'scripts/desktop-apps/bridge.ts']) {
      put(rel, '// changed\n')
      const now = osGates.map(digest)
      for (const [i, gate] of osGates.entries()) assert.notEqual(now[i], os[i], `${gate}: ${rel}`)
      assert.equal(digest('rust'), rust, rel)
      os = now
    }

    // package.json names the crates
    put('package.json', '{}\n')
    assert.notEqual(digest('rust'), rust)

    const verdict = join(dir, 'rust.json')
    const t0 = new Date('2026-12-30T12:00:00Z')
    writeVerdict('rust', verdict, { base: dir, commit: '1234567890abcdef', now: t0 })
    assert.equal(checkVerdict('rust', verdict, { base: dir, full: false, nowMs: t0.getTime() + 1000 }).hit, true)
    assert.equal(checkVerdict('rust', verdict, { base: dir, full: true, nowMs: t0.getTime() + 1000 }).hit, false)
    assert.equal(checkVerdict('rust', verdict, { base: dir, full: false, maxAgeDays: 7, nowMs: t0.getTime() + 8 * 86_400_000 }).hit, false)

    // A named path that is gone would silently count for nothing
    rmSync(join(dir, 'rust-toolchain.toml'))
    execFileSync('git', ['rm', '-q', '--cached', 'rust-toolchain.toml'], { cwd: dir })
    assert.throws(() => digest('rust'), /names rust-toolchain\.toml, which is not in Git/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
