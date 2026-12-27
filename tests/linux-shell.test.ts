// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

test('run Linux tooling in the actual WASI shell over the VFS', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'tester',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })
  const run = async (cmd: string, stdin?: string, exit = 0) => {
    const op = await runOnOs(app, { name: 'dev', cwd: '/mnt', cmd, stdin: stdin ?? null })
    assert.equal(op.result?.exitCode, exit, [cmd, op.code, op.result?.stderr].join(' '))
    return op.result.stdout
  }
  const payload = 'a'.repeat(16384) + '\n'
  assert.equal(await run('cat | cat | wc -c', payload), '16385\n')
  assert.equal(await run('printf "%s" hello | cat > msg && cat < msg | cat'), 'hello')
  assert.equal(await run('set -o pipefail && false | true', '', 1), '')
  assert.equal(await run('sh -c "echo err >&2" 2> log && cat log'), 'err\n')
  // A sum of files leaves the input to what comes after it, one of the input reads it
  assert.equal(await run('for sum in md5sum sha1sum sha256sum sha512sum; do $sum msg >/dev/null || exit 1; done; cat', 'left'), 'left')
  assert.equal(await run('[ -n "$(sha256sum msg)" ] && cat > after && cat after', 'written'), 'written')
  assert.equal(await run('sha256sum | cut -c1-8; cat', 'read'), createHash('sha256').update('read').digest('hex').slice(0, 8) + '\n')

  // Compound commands and pipes execute in isolated environments. A trap
  // belongs to the shell which installed it and sees the terminating status.
  assert.equal(await run("n=outer; (cd /tmp; n=inner; echo $PWD $n; exit 9) || echo $?; echo $PWD $n"),
    '/tmp inner\n9\n/mnt outer\n')
  assert.equal(await run("set -euo pipefail; trap 'echo done=$?' EXIT; false && echo no; ! true; false | true; echo never", '', 1),
    'done=1\n')
  assert.equal(await run("trap 'echo interrupted' INT; kill -INT $$; trap - INT; kill -2 $$", '', 130), 'interrupted\n')
  assert.equal(await run('set -u; echo "${missing:-fallback}"; echo "$missing"; echo never', '', 127), 'fallback\n')
  assert.equal(await run('items=(one "two words"); items+=(three); items[0]=first; printf "[%s]\\n" "${items[@]}"'),
    '[first]\n[two words]\n[three]\n')
  assert.equal(await run('while IFS= read -r line; do echo "$line"; done < <(printf " a\\npath\\\\item\\n")'),
    ' a\npath\\item\n')
  assert.equal(await run('cat <(echo first) <(echo second); test ! -f /tmp/.chronolog-input-0'), 'first\nsecond\n')
  assert.match(await run('diff -u <(echo old) <(echo new)', '', 1), /@@ .*@@\n-old\n\+new\n/u)
  assert.match(await run('echo new > new; diff -u - new', 'old\n', 1), /--- -\t.*\n\+\+\+ new\t.*\n/u)
  assert.equal(await run('diff -u - new', 'new\n'), '')

  const url = 'https://api.example.org/resource'
  const request = `chronolog fetch ${url} --secret secret:github`
  const id = (await run(request)).trim()
  assert.match(id, /^[a-f0-9]{64}$/u)
  assert.deepEqual(JSON.parse(await run(`cat .chronolog/requests/${id}.json`)), {
    format: 'chronolog-http/v2', url, method: 'GET', secret: 'secret:github', id,
  })
  assert.equal((await run(request)).trim(), id)
  await run(`chronolog fetch ${url}/other --id ${id}`, '', 1)
  await run(`chronolog fetch ${url} --id ../escape`, '', 1)

  await run(`chronolog fetch ${url} --id post -X POST --json -`, '{"answer":42}')
  assert.deepEqual(JSON.parse(await run('cat .chronolog/requests/post.json')), {
    format: 'chronolog-http/v2', url, id: 'post', method: 'POST', body: { answer: 42 },
  })
  const bodyRef = 'cas:sha256-' + 'a'.repeat(64)
  await run(`chronolog fetch ${url} --id patch --method PATCH --body-ref ${bodyRef}`)
  assert.deepEqual(JSON.parse(await run('cat .chronolog/requests/patch.json')), {
    format: 'chronolog-http/v2', url, id: 'patch', method: 'PATCH', bodyRef,
  })
  await run(`chronolog fetch ${url} --json -`, JSON.stringify('z'.repeat(8190)), 1)

  await run('mkdir repo && cd repo && git init && printf "one\\ntwo\\nthree\\nfour\\n" > f && git add f')
  const patch = '--- a/f\n+++ b/f\n@@ -1,4 +1,4 @@\n one\n-two\n+second\n three\n four\n'
  await run('cd repo && git apply --check', patch)
  assert.equal(await run('cat repo/f'), 'one\ntwo\nthree\nfour\n')
  await run('cd repo && patch -p1', patch)
  assert.equal(await run('cat repo/f'), 'one\nsecond\nthree\nfour\n')
  const generated = await run('cd repo && git diff')
  assert.match(generated, /@@ .*@@\n one\n-two\n\+second\n/u)
  await run('cd repo && git apply -R', generated)
  assert.equal(await run('cat repo/f'), 'one\ntwo\nthree\nfour\n')
  await run('cd repo && git apply', patch + patch.replaceAll('/f', '/missing'), 1)
  assert.equal(await run('cat repo/f'), 'one\ntwo\nthree\nfour\n')
  await run('cd repo && git apply', patch.replaceAll('/f', '/../msg'), 1)
  assert.equal(await run('cat msg'), 'hello')
  const create = '--- /dev/null\n+++ b/sub/new\n@@ -0,0 +1 @@\n+created\n'
  await run('cd repo && git apply', create)
  assert.equal(await run('cat repo/sub/new'), 'created\n')
  await run('cd repo && git apply --reverse', create)
  await run('test -f repo/sub/new', '', 1)
  await run('cd repo && printf "one\\ntwo\\nthree\\nlast\\n" > f && git apply --3way', patch)
  assert.equal(await run('cat repo/f'), 'one\nsecond\nthree\nlast\n')
  await run('cd repo && git apply --3way', patch.replace('+second', '+conflict'), 1)
  assert.equal(await run('cat repo/f'), 'one\nsecond\nthree\nlast\n')

  await run('cd repo && git commit -m staged')
  await run('cmp -s msg -', 'hello')
  await run('cmp -s msg -', 'HELLO', 1)
  await run('printf "a\\na\\nb\\n" > left')
  assert.equal(await run('comm -12 left -', 'a\nb\nc\n'), 'a\nb\n')
  assert.equal(await run('realpath -m repo/../x'), '/mnt/x\n')

  const data = 'one\ntwo\nthree\n'.repeat(40)
  assert.equal(await run('gzip -c | gunzip -c', data), data)
  assert.equal(await run('zstd -c | unzstd -c', data), data)
  await run('gzip -t', 'bad data', 1)
  await run('zstd -t', 'bad data', 1)
  await run('mkdir -p tree/a && echo a > tree/a/first && echo b > tree/second')
  await run('tar -czf archive.tgz tree && tar -czf copy.tgz tree && cmp archive.tgz copy.tgz')
  assert.equal(await run('tar tf archive.tgz'), 'tree/\ntree/a/\ntree/a/first\ntree/second\n')
  assert.equal(await run('tar -xOf archive.tgz tree/second'), 'b\n')
  await run('tar -xf archive.tgz -C out --strip-components=1')
  assert.equal(await run('cat out/a/first out/second'), 'a\nb\n')
  await run('tar --zstd -cf bundle.tar.zst -C tree .')
  assert.equal(await run('tar -xOf bundle.tar.zst a/first'), 'a\n')
  assert.equal(await run('tar cf - tree | tar -xOf - tree/a/first'), 'a\n')
  await run('tar -xf -', 'bad data', 2)

  // A hard link is a copy, and says so
  const linked = (await runOnOs(app, { name: 'dev', cwd: '/mnt', cmd: 'ln tree/second twin && cat twin' })).result
  assert.deepEqual([linked?.exitCode, linked?.stdout, linked?.stderr],
    [0, 'b\n', "ln: warning: the file system has no hard links, so 'twin' is a copy of 'tree/second'\n"])
})
