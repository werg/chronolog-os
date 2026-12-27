// SPDX-License-Identifier: MIT
// Tests for read-only command classification, slimming/guarding hot paths,
// parallel output/capability reads, and UTF-8 followOutput parity.
import assert from 'node:assert/strict'
import test from 'node:test'
import { likelyReadOnlyShellCommand, readRunOutput, runOnOs } from '../packages/wasm-os/src/os-browser.ts'
import { present } from './present.ts'
import {
  isCanonicalVfsPath,
  sameProcBasis,
  slimProcessRecord,
  slimProcessTree,
  slimStepHistory,
} from '../packages/wasm-os/src/proc-interactions.ts'
import { followOutput } from '../packages/wasm-os/src/run-output.ts'
import type { OsApp, ProcMap, ProcRecord } from '../packages/wasm-os/src/shapes.ts'

test('likelyReadOnlyShellCommand accepts common read-only dev commands and pipelines', () => {
  const positive = [
    'ls -la /mnt',
    'cat /mnt/README.md | head -n 20',
    'rg TODO src/',
    'fd -e mjs src/',
    'tree -L 2 /mnt',
    'jq ".name" package.json',
    'jq -r ".scripts | keys[]" package.json',
    'git status',
    'git -C /mnt/repo status --porcelain',
    'git --no-pager log -n 5 --oneline',
    'git diff HEAD~1',
    'git show HEAD:package.json',
    'git branch',
    'git branch -a',
    'git branch -r',
    'git branch -v',
    'git branch -vv',
    'git branch --show-current',
    'git branch --list "feat/*"',
    'git branch --merged main',
    'git branch --contains HEAD',
    'git tag',
    'git tag -l "v*"',
    'git remote',
    'git remote -v',
    'git remote show origin',
    'git reflog',
    'git reflog show HEAD',
    'git --version',
    'git -v',
    'sqlite3 --version',
    'sqlite3 -version',
    'sqlite3 -readonly /mnt/app.db "SELECT 1"',
    'python3 --version',
    'python3 -V',
    'cc --version',
    'clang --version',
    'node -v',
    'node --version',
    'npm --version',
    'sed --version',
    'sed -n "1,10p" /mnt/a.txt',
    'echo hi | sed "s/hi/bye/"',
    'shuf /mnt/lines.txt | head -n 5',
    'sort /mnt/a.txt | uniq -c',
    'env',
    'command -v ls',
    'chronolog query os/dev',
    'chronolog env',
    'chronolog utc',
    'pkg list',
    'git status 2>/dev/null | wc -l',
    'ls /mnt 2>&1',
    'FOO=1 rg pattern /mnt',
    'rg "foo|bar" /mnt',
    'echo "a > b"',
    'python3 --version 2>/dev/null',
  ]
  for (const cmd of positive) {
    assert.equal(likelyReadOnlyShellCommand(cmd), true, `expected read-only: ${cmd}`)
  }
  assert.equal(likelyReadOnlyShellCommand(null, ['git', '-C', '/mnt/repo', 'status']), true)
  assert.equal(likelyReadOnlyShellCommand(null, ['bash', '-c', 'git branch --show-current']), true)
  assert.equal(likelyReadOnlyShellCommand(null, ['python3', '--version']), true)
  assert.equal(likelyReadOnlyShellCommand(null, ['cc', '--version']), true)
})

test('likelyReadOnlyShellCommand strictly rejects writes, redirects, mutating flags, and unsafe pipes', () => {
  const negative = [
    '',
    'echo hi > /mnt/out.txt',
    'echo hi >> /mnt/out.txt',
    'echo hi >| /mnt/out.txt',
    'ls /nope 2> /mnt/err.txt',
    'cat a <> /mnt/rw.txt',
    'echo hi > /dev/null/escape',
    'echo hi | tee /mnt/out.txt',
    'git status | tee /mnt/status.txt',
    'fd . | xargs rm',
    'ls /mnt && rm -rf /mnt/tmp',
    'git commit -m "msg"',
    'git checkout main',
    'git add .',
    'git push origin main',
    'git reset --hard',
    'git branch new-feature',
    'git branch -d old-feature',
    'git branch -D old-feature',
    'git branch -m old new',
    'git branch -M old new',
    'git branch -c a b',
    'git branch -f main HEAD~1',
    'git branch -u origin/main',
    'git branch --delete old',
    'git branch --set-upstream-to=origin/main',
    'git tag v1.0.0',
    'git tag -d v1.0.0',
    'git remote add origin https://example.com/r.git',
    'git remote remove origin',
    'git reflog expire --all',
    'git diff --output=/mnt/patch.diff',
    'fd -x rm {}',
    'fd -X rm',
    'fd --exec rm {}',
    'fd --exec-batch rm',
    'fd -Hx rm {}',
    'find . -delete',
    'find . -exec rm {} +',
    'jq -i ".a = 1" /mnt/data.json',
    'jq --in-place ".a = 1" /mnt/data.json',
    'jq -ri ".a" /mnt/data.json',
    'sed -i "s/a/b/" /mnt/f.txt',
    'sed -i.bak "s/a/b/" /mnt/f.txt',
    'sed -ni "s/a/b/p" /mnt/f.txt',
    'sed --in-place "s/a/b/" /mnt/f.txt',
    'sed -f /mnt/script.sed /mnt/f.txt',
    'sed "1w /mnt/out.txt" /mnt/f.txt',
    'sed -n "s/a/b/w /mnt/out.txt" /mnt/f.txt',
    'sort -o /mnt/sorted.txt /mnt/a.txt',
    'shuf -o /mnt/out.txt /mnt/a.txt',
    'uniq /mnt/in.txt /mnt/out.txt',
    'env FOO=1 rm /mnt/a',
    'command rm /mnt/a',
    'python3 -c "open(\'/mnt/x\', \'w\')"',
    'cc main.c -o main',
    'sqlite3 /mnt/app.db "INSERT INTO t VALUES (1)"',
    'chronolog sql "INSERT INTO t VALUES (1)"',
    'chronolog exec "DELETE FROM t"',
    'echo $(rm /mnt/a)',
    'echo `rm /mnt/a`',
    'FOO=1',
  ]
  for (const cmd of negative) {
    assert.equal(likelyReadOnlyShellCommand(cmd), false, `expected NOT read-only: ${cmd}`)
  }
  assert.equal(likelyReadOnlyShellCommand(null, ['git', 'branch', '-d', 'feat']), false)
  assert.equal(likelyReadOnlyShellCommand(null, ['sed', '-i', 's/a/b/', '/mnt/f']), false)
  assert.equal(likelyReadOnlyShellCommand(null, ['jq', '-i', '.a=1', '/mnt/f.json']), false)
})

test('slimProcessTree and slimStepHistory preserve references when unchanged and strip bulky payloads cleanly', () => {
  const cleanHistory = [{ step: 1, stepId: 's1', checkpointRoot: 'cas:sha256-' + 'a'.repeat(64) }]
  const cleanProc = { pid: 'p1', stdout: 'live', stepHistory: cleanHistory } as unknown as ProcRecord
  const cleanTree: ProcMap = { p1: cleanProc }
  assert.equal(slimStepHistory(cleanHistory), cleanHistory)
  assert.equal(slimProcessRecord(cleanProc), cleanProc)
  assert.equal(slimProcessTree(cleanTree), cleanTree)

  const dirtyTree = {
    p1: cleanProc,
    p2: {
      pid: 'p2',
      stdout: 'live-2',
      stepHistory: [
        { step: 1, stepId: 's1', stdout: 'huge-1', frame: { rows: [] }, timeMs: 10 },
        { step: 2, checkpointRoot: 'cas:sha256-' + 'b'.repeat(64), ramRoot: 'cas:sha256-' + 'c'.repeat(64) },
      ],
    },
  } as unknown as ProcMap
  const slimmed = slimProcessTree(dirtyTree)
  assert.notEqual(slimmed, dirtyTree)
  assert.equal(slimmed.p1, cleanProc, 'unchanged sibling keeps reference identity')
  assert.deepEqual(present(slimmed.p2).stepHistory, [
    { step: 1, stepId: 's1', timeMs: 10 },
    { step: 2, checkpointRoot: 'cas:sha256-' + 'b'.repeat(64), ramRoot: 'cas:sha256-' + 'c'.repeat(64) },
  ])
  assert.equal(present(slimmed.p2).stdout, 'live-2')
  // Second pass over already-slimmed tree is a zero-copy identity no-op
  assert.equal(slimProcessTree(slimmed), slimmed)
})

test('isCanonicalVfsPath and sameProcBasis match edge cases strictly', () => {
  assert.equal(isCanonicalVfsPath('/a'), true)
  assert.equal(isCanonicalVfsPath('/a/b/c.txt'), true)
  assert.equal(isCanonicalVfsPath('/' + 'x'.repeat(255)), true)
  for (const bad of ['', '/', '//a', '/a/', '/a//b', '/.', '/..', '/a/./b', '/a/../b', '/a\\b', '/a\0b', 'a/b', '/' + 'x'.repeat(256), null, 42]) {
    assert.equal(isCanonicalVfsPath(bad), false, `expected invalid path: ${String(bad)}`)
  }
  const basis = { incarnation: 1, step: 2, checkpointRoot: 'c1', stateRoot: 's1', lastInput: null }
  assert.equal(sameProcBasis(basis, { ...basis }), true)
  assert.equal(sameProcBasis(basis, { ...basis, step: 3 }), false)
})

test('readRunOutput fetches stdoutRef and stderrRef in parallel', async () => {
  const outRef = `cas:sha256-${'1'.repeat(64)}`
  const errRef = `cas:sha256-${'2'.repeat(64)}`
  let inFlight = 0
  let maxInFlight = 0
  const app = {
    content: {
      async get(hash: string) {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 15))
        inFlight -= 1
        return new TextEncoder().encode(hash.startsWith('1') ? 'OUT' : 'ERR')
      },
    },
  } as unknown as OsApp
  const result = await readRunOutput(app, { stdoutRef: outRef, stderrRef: errRef, stdout: '', stderr: '' })
  assert.equal(maxInFlight, 2, 'stdoutRef and stderrRef must be fetched concurrently')
  assert.equal(result.stdout, 'OUT')
  assert.equal(result.stderr, 'ERR')
})

test('runOnOs overlaps osWriteCapability and accountCount queries before simulating read-only commands', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const app = {
    genesis: { domains: [{ domain: 'os', topics: ['os/dev', 'vfs', 'db'] }] },
    sync() {},
    async caughtUp() {},
    async query(_topic: string, input?: { query?: string }) {
      if (input?.query === 'environment' || input?.query === 'accountCount') {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 15))
        inFlight -= 1
        return input.query === 'environment' ? { policy: {} } : { count: 1 }
      }
      return null
    },
    async simulate() {
      return {
        outcomes: [{ outcome: 'accepted', result: { result: { exitCode: 0, stdout: 'clean\n', stderr: '', cwd: '/mnt', user: 'u', usage: null } } }],
        states: { 'os/dev': { accounts: { p1: {} } } },
      }
    },
  } as unknown as OsApp
  const run = await runOnOs(app, { name: 'dev', cmd: 'git status' })
  assert.equal(maxInFlight, 2, 'environment and accountCount queries should overlap in parallel')
  assert.equal(run.ephemeral, true)
  assert.equal(run.result?.stdout, 'clean\n')
})

test('followOutput handles astral emojis and lone surrogates consistently without slicing overhead', () => {
  const base = '😀'.repeat(20) + '\ud800' + 'abc\n'
  const first = followOutput(null, { stdout: base })
  assert.equal(first.bytes, 20 * 4 + 3 + 4)
  const next = followOutput(first, { stdout: base + '🎉\n' })
  assert.equal(next.added, '🎉\n')
  assert.equal(next.bytes, first.bytes + 5)
  assert.equal(next.restart, false)
})
