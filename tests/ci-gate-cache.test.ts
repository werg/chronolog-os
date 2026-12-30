// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { checkVerdict, hashGateInputs, writeVerdict } from '../scripts/ci-gate-cache.ts'
import { ownedTempDir } from './temp-dir.ts'

test('ci-gate-cache scopes rust vs OS inputs and honors expiry and full-run bypass', () => {
  const dir = ownedTempDir('chronolog-os-gate-cache-')
  try {
    for (const rel of [
      'package.json',
      'package-lock.json',
      'rust-toolchain.toml',
      'packages/wasm-os/Cargo.toml',
      'packages/wasm-os/Cargo.lock',
      'packages/wasm-os/crates/tool/lib.rs',
      'packages/wasm-os/src/http.ts',
      'docs/README.md',
    ]) {
      const full = join(dir, rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, `// ${rel}\n`)
    }
    const rustBefore = hashGateInputs('rust', { base: dir }).digest
    const pkgBefore = hashGateInputs('packages', { base: dir }).digest

    // Editing docs keeps both stable
    writeFileSync(join(dir, 'docs/README.md'), '# updated\n')
    assert.equal(hashGateInputs('rust', { base: dir }).digest, rustBefore)
    assert.equal(hashGateInputs('packages', { base: dir }).digest, pkgBefore)

    // Editing TypeScript invalidates packages, not rust
    writeFileSync(join(dir, 'packages/wasm-os/src/http.ts'), '// changed\n')
    assert.equal(hashGateInputs('rust', { base: dir }).digest, rustBefore)
    assert.notEqual(hashGateInputs('packages', { base: dir }).digest, pkgBefore)

    const verdict = join(dir, 'rust.json')
    const t0 = new Date('2026-12-30T12:00:00Z')
    writeVerdict('rust', verdict, { base: dir, commit: '1234567890abcdef', now: t0 })
    assert.equal(checkVerdict('rust', verdict, { base: dir, full: false, nowMs: t0.getTime() + 1000 }).hit, true)
    assert.equal(checkVerdict('rust', verdict, { base: dir, full: true, nowMs: t0.getTime() + 1000 }).hit, false)
    assert.equal(checkVerdict('rust', verdict, { base: dir, full: false, maxAgeDays: 7, nowMs: t0.getTime() + 8 * 86_400_000 }).hit, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
