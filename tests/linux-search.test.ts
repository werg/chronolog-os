import assert from 'node:assert/strict'
import test from 'node:test'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { installStarterPackages } from '../packages/wasm-os/src/packages.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

test('rg.wasm, fd.wasm (.gitignore, --json, context, globs) and in-shell chronolog pkg|env CLI', async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/search', 'procs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis,
    identity: alice,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: 'all' },
  })

  try {
    await app.sync()
    const std = await seedStandardModules(app.cas)
    await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })
    await app.sync()

    const os = await createOs(app, { name: 'search', domain: 'os', drive: 'vfs' })
    await app.session.bindTopic({
      domain: 'os',
      topic: 'procs',
      module: present(std['chronolog/proc-tree']),
      imports: std,
      config: { derive: { descriptors: [os.descriptor] } },
    })
    await app.sync()
    await installStarterPackages(app, { name: 'search', domain: 'os', packages: ['rg', 'fd', 'jq'] })

    // Seed a repo with .gitignore, nested dirs, and code files
    const seed = await runOnOs(app, {
      name: 'search',
      cmd: `
set -e
mkdir -p /mnt/repo/src /mnt/repo/dist /mnt/repo/logs
cat <<'EOF' > /mnt/repo/.gitignore
dist/
*.log
EOF
cat <<'EOF' > /mnt/repo/src/alpha.ts
export function computeScore(x: number) {
  const bonus = 10;
  return x + bonus;
}
EOF
cat <<'EOF' > /mnt/repo/src/beta.rs
fn helper() -> i32 { 42 }
// TODO: optimize bonus path
EOF
cat <<'EOF' > /mnt/repo/dist/ignored.ts
const bonus = 999;
EOF
cat <<'EOF' > /mnt/repo/logs/debug.log
bonus in ignored log
EOF
`,
    })
    assert.equal(seed.result?.exitCode, 0, seed.result?.stderr)

    // 1. rg respects .gitignore and skips dist/ + *.log, supports --json
    const rgJson = await runOnOs(app, {
      name: 'search',
      cwd: '/mnt/repo',
      cmd: 'rg --json bonus .',
    })
    assert.equal(rgJson.result?.exitCode, 0, rgJson.result?.stderr)
    const lines = rgJson.result.stdout.trim().split('\n').map(l => JSON.parse(l))
    assert.deepEqual(lines.map(e => e.type), ['begin', 'match', 'match', 'end', 'begin', 'match', 'end', 'summary'])
    const events = lines.filter(e => e.type === 'match')
    // With `.` as the path, names begin with it, as ripgrep 14 shows them
    assert.deepEqual(events.map(e => e.data.path.text), ['./src/alpha.ts', './src/alpha.ts', './src/beta.rs'])
    assert.equal(events[0].data.line_number, 2)
    assert.equal(events[0].data.submatches[0].match.text, 'bonus')

    // 2. rg -C 1 context + -g glob filtering + --no-ignore
    const rgCtx = await runOnOs(app, {
      name: 'search',
      cwd: '/mnt/repo',
      cmd: `rg -n -C 1 -g '*.ts' bonus .`,
    })
    assert.equal(rgCtx.result?.exitCode, 0, rgCtx.result?.stderr)
    assert.ok(rgCtx.result.stdout.includes('./src/alpha.ts-1-export function computeScore'))
    assert.ok(rgCtx.result.stdout.includes('./src/alpha.ts:2:  const bonus = 10;'))
    assert.ok(!rgCtx.result.stdout.includes('beta.rs'))
    assert.ok(!rgCtx.result.stdout.includes('dist/'))

    // 3. fd respects .gitignore, -e extension filter, -t f, --json
    const fdTs = await runOnOs(app, {
      name: 'search',
      cwd: '/mnt/repo',
      cmd: 'fd -t f -e ts --json',
    })
    assert.equal(fdTs.result?.exitCode, 0, fdTs.result?.stderr)
    const fdParsed = JSON.parse(fdTs.result.stdout)
    assert.deepEqual(fdParsed, [{ path: 'src/alpha.ts', type: 'file' }])

    // The shell's rg and rg.wasm (`/pkg/rg`) choose the same files
    const more = await runOnOs(app, {
      name: 'search',
      cmd: `
set -e
mkdir -p /mnt/repo/.git /mnt/repo/src/deep /mnt/repo/src/gen
echo 'src/gen/' >> /mnt/repo/.gitignore
printf '*.tmp\\n!keep.log\\n' > /mnt/repo/src/.gitignore
for f in .hidden.ts src/deep/d.ts src/gen/g.ts src/deep/s.tmp src/keep.log; do echo bonus > /mnt/repo/$f; done
`,
    })
    assert.equal(more.result?.exitCode, 0, more.result?.stderr)
    for (const [cwd, args, files] of ([
      ['/mnt/repo', '', ['src/alpha.ts', 'src/beta.rs', 'src/deep/d.ts', 'src/keep.log']],
      ['/mnt/repo/src', '', ['alpha.ts', 'beta.rs', 'deep/d.ts', 'keep.log']],
      ['/mnt/repo/src/deep', '', ['d.ts']],
      ['/mnt/repo', `-g 'src/**/*.ts'`, ['src/alpha.ts', 'src/deep/d.ts']],
      ['/mnt/repo', `-g '*.ts' -g '!deep/'`, ['.hidden.ts', 'src/alpha.ts']],
      ['/mnt/repo', `-g '!src'`, []],
    ] as const)) {
      for (const rg of ['rg', '/pkg/rg']) {
        const found = await runOnOs(app, { name: 'search', cwd, cmd: `${rg} -l ${args} bonus` })
        assert.equal(found.result?.stdout, files.map(file => file + '\n').join(''), `${rg} ${args} in ${cwd}: ${found.result?.stderr}`)
        assert.equal(found.result?.exitCode, files.length ? 0 : 1)
      }
    }

    // And print the same, on both streams
    const gone = 'rg: nope: IO error for operation on nope: No such file or directory (os error 2)\n'
    for (const [args, exitCode, stdout, stderr] of ([
      ['export src/alpha.ts', 0, 'export function computeScore(x: number) {\n', ''],
      ['-n -i EXPORT src', 0, 'src/alpha.ts:1:export function computeScore(x: number) {\n', ''],
      ['export src nope', 2, 'src/alpha.ts:export function computeScore(x: number) {\n', gone],
      ['bonus zero', 0, 'binary file matches (found "\\0" byte around offset 5)\n', ''],
      ['-l --hidden ref .', 0, './.git/HEAD\n', ''],
      ['-t rust -c bonus', 0, 'src/beta.rs:1\n', ''],
      ['-tts -uu -l 999', 0, 'dist/ignored.ts\n', ''],
    ] as const)) {
      for (const rg of ['rg', '/pkg/rg']) {
        const cmd = `printf 'bonus\\0\\n' > /tmp/zero && cp /tmp/zero zero && echo 'ref: x' > .git/HEAD && ${rg} ${args}; s=$?; rm zero; exit $s`
        const got = (await runOnOs(app, { name: 'search', cwd: '/mnt/repo', cmd })).result
        assert.deepEqual([got?.exitCode, got?.stdout, got?.stderr], [exitCode, stdout, stderr], `${rg} ${args}`)
      }
    }
    for (const [args, exitCode, stdout, stderr] of ([
      // A lowercase pattern ignores case, which the build once could not do
      ['alpha', 0, 'src/alpha.ts\n', ''],
      ['alpha src nope', 0, 'src/alpha.ts\n', '[fd error]: Search path "nope" is not a directory.\n'],
      ['alpha nope', 1, '', '[fd error]: Search path "nope" is not a directory.\n[fd error]: No valid search paths given.\n'],
      // A folder ends in a slash, and each type is its own
      ['-t d deep', 0, 'src/deep/\n', ''],
      ['-t e -t f tmp', 0, '', ''],
      // Short options written together, and the folders' paths from the root
      ['-HItf ignored', 0, 'dist/ignored.ts\n', ''],
      ['-u -e ts ignored', 0, 'dist/ignored.ts\n', ''],
      ['-atd deep', 0, '/mnt/repo/src/deep/\n', ''],
      ['-x echo deep', 2, '', "fd: unexpected argument '-x' found\n"],
    ] as const)) {
      const got = (await runOnOs(app, { name: 'search', cwd: '/mnt/repo', cmd: `fd ${args}` })).result
      assert.deepEqual([got?.exitCode, got?.stdout, got?.stderr], [exitCode, stdout, stderr], `fd ${args}`)
    }

    // 4. In-shell `chronolog pkg` and `chronolog env`
    const pkgList = await runOnOs(app, { name: 'search', cmd: 'chronolog pkg list --json' })
    assert.equal(pkgList.result?.exitCode, 0, pkgList.result?.stderr)
    assert.ok(JSON.parse(pkgList.result.stdout).rg?.startsWith('cas:sha256-'))

    const envOut = await runOnOs(app, { name: 'search', cwd: '/mnt/repo', cmd: 'chronolog env --json' })
    assert.equal(envOut.result?.exitCode, 0, envOut.result?.stderr)
    assert.equal(JSON.parse(envOut.result.stdout).cwd, '/mnt/repo')
  } finally {
    await app.close()
  }
})
