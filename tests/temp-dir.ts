// SPDX-License-Identifier: MIT
// A test's temporary directories (scripts/owned-temp-dir.ts): owned by the test process, so they
// go when it ends however it ends (passed, failed, timed out, interrupted, SIGTERM), and those of a
// test process killed outright are swept by the next one to ask for the same prefix.
// `tempDir(t, prefix)` also removes its directory as soon as the test `t` ends; `ownedTempDir`
// keeps one until the process ends, for a file's shared fixture or a suite's `before`/`after`.
import { rmSync } from 'node:fs'
import { ownedTempDir } from '../scripts/owned-temp-dir.ts'

export { ownedTempDir }

/** A fresh owned directory `<TMPDIR>/<prefix><pid>-XXXXXX` that the test context `t` removes when it ends. */
export function tempDir(t: { after: (fn: () => void) => void }, prefix: string) {
  const dir = ownedTempDir(prefix)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
