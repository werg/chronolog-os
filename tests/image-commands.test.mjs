// SPDX-License-Identifier: MIT
// The converted commands of the image that ships, as people use them: in a folder of the drive entered with cd, on
// relative paths, with an environment, standard input, arguments with spaces, and an exit status that the shell sees.
import assert from 'node:assert/strict'
import test from 'node:test'
import { openScratchLog } from '../packages/wasm-os/src/nix/smoke.mjs'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { present } from './present.mjs'

test('commands of the shipped image take their directory, environment, input, arguments and status from the shell', { timeout: 300_000 }, async t => {
  const { app } = await openScratchLog(['vfs', 'os/dev', 'procs'])
  t.after(() => app.close())
  await createOs(app, { name: 'dev', exceptions: 'wasm-eh-v1' })
  const run = async (/** @type {string} */ cmd, cwd = '/mnt') => {
    const { stdout, stderr, exitCode } = present((await runOnOs(app, { name: 'dev', cmd, cwd })).result)
    return { stdout, stderr, exitCode }
  }
  const ok = (/** @type {string} */ stdout) => ({ stdout, stderr: '', exitCode: 0 })

  // A plain WASI command (bzip2) and one linked with libchronolog-posix (gawk), after cd and from the run's own directory
  assert.deepEqual(await run(`mkdir -p 'my files/sub'; cd 'my files'; echo one > a.txt; /pkg/bzip2 a.txt && /pkg/bzcat a.txt.bz2; ls
cd sub; echo two > b.txt; /pkg/bzip2 -k b.txt ../a.txt.bz2 2>/dev/null; /pkg/bzcat ./b.txt.bz2 ../a.txt.bz2; /pkg/gawk '{ print FILENAME, $0 }' b.txt`),
  ok('one\na.txt.bz2\nsub\ntwo\none\nb.txt two\n'))
  assert.deepEqual(await run('/pkg/bunzip2 a.txt.bz2; /pkg/xxhsum sub/b.txt a.txt | wc -l; cat a.txt', '/mnt/my files'), ok('2\none\n'))

  // Environment, arguments with spaces, an empty argument, and standard input
  assert.deepEqual(await run(`export GREETING='good  day'; /pkg/jq -nr --arg x 'two  words' --arg y '' '[env.GREETING, $x, $y] | join("|")'
printf 'b\\na\\n' | /pkg/xxd -p; printf '{"n":41}' | /pkg/jq '.n + 1'`), ok('good  day|two  words|\n620a610a\n42\n'))

  // Exit statuses, from the command and through the shell
  assert.deepEqual(await run('echo junk > x.bz2; /pkg/bzip2 -tq x.bz2 2>/dev/null; echo $?; echo null | /pkg/jq -e . ; echo $?; /pkg/cmark nofile 2>/dev/null || echo failed'),
    ok('2\nnull\n1\nfailed\n'))
  assert.equal((await run('exec /pkg/jq -n "halt_error(7)"')).exitCode, 7)
})
