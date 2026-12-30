// SPDX-License-Identifier: MIT
// A command whose programs ask something of the outside: whoever runs it does what they ask, once each, and the
// command runs again with what came. Only the run that asks nothing more is written.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.ts'
import { givenAnswer, submitRun, type GivenAnswer, type OutsideAnswer, type OutsideRequest } from '../packages/wasm-os/src/run-write.ts'
import { createOsTestSession } from './helpers.ts'

/** `ask <path> [body]` prints what comes. */
const ASK = `ask() { local LC_ALL=C; exec 3<>/dev/http; printf '{"method":"POST","url":"https://host.internal/%s","length":%d}\\n%s' "$1" "\${#2}" "$2" >&3; read -r head <&3; echo "$head" >> /tmp/heads; cat <&3; exec 3>&-; [[ $head == *'"status":200'* ]]; }
export -f ask
`

test('a command is made again with what its programs asked for', { timeout: 300_000 }, async t => {
  const { app } = await createOsTestSession()
  t.after(() => app.close())
  await createOs(app, { name: 'dev', image: (await osImageRoot(app.cas)).ref })
  const asked: string[] = []
  const answer = (body: string, status = 200): OutsideAnswer => ({ status, body: new TextEncoder().encode(body) })
  const run = async (cmd: string, outside: ((request: OutsideRequest) => Promise<OutsideAnswer>) | null, preview = false) => {
    asked.length = 0
    return runOnOs(app, { name: 'dev', cmd: ASK + cmd, preview, outside: outside && (async request => {
      asked.push(`${request.url.slice('https://host.internal/'.length)} ${new TextDecoder().decode(request.body)}`.trim())
      return outside(request)
    }) })
  }
  const count = () => { let n = 0; return async () => answer(`${++n}`) }

  await t.test('in a loop, a substitution, a script of its own and beside others, each asked once', async () => {
    const { result, wrote } = await run(`cat > /mnt/script <<'X'
#!/bin/bash
ask script "$1" > "/mnt/$1"
X
chmod +x /mnt/script; for i in a b; do x+=$(ask loop $i); done; echo "$x"; /mnt/script made; (ask beside) & wait; ls /mnt`, count())
    assert.deepEqual([result?.stdout, result?.exitCode, result?.stderr], ['12\n4made\nscript\n', 0, ''])
    assert.deepEqual(asked, ['loop a', 'loop b', 'script made', 'beside'])
    assert.deepEqual([...wrote ?? []].sort(), ['/made', '/script'])
    assert.equal((await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/made' })).result?.stdout, '3')
  })

  await t.test('a loop that waits for an answer goes on with it, and one that says the time asks once', async () => {
    let n = 0
    const { result } = await run('until ask ready; do sleep 5; done; ask now "$(date +%s%N) $RANDOM"', async () => answer(`${++n}`, n < 3 ? 503 : 200))
    assert.deepEqual([result?.stdout, result?.exitCode], ['1234', 0])
    assert.deepEqual(asked.map(line => line.split(' ')[0]), ['ready', 'ready', 'ready', 'now'])
  })

  await t.test('a preview writes nothing, and a long answer comes whole', async () => {
    const long = 'x'.repeat(300_000)
    for (const preview of [true, false]) {
      const { result, stored } = await run('ask long | tee /mnt/long | wc -c', async () => answer(long), preview)
      assert.deepEqual([result?.stdout.trim(), stored], ['300000', !preview], JSON.stringify(result))
    }
    assert.equal((await runOnOs(app, { name: 'dev', cmd: 'wc -c < /mnt/long' })).result?.stdout.trim(), '300000')
  })

  await t.test('whoever stops goes on with the answers it has, and an answer may be that nobody is there', async () => {
    const topic = 'os/dev', cmd = ASK + 'for i in a b c; do ask $i; done; ask gone; head -1 /tmp/heads; tail -1 /tmp/heads', answers: GivenAnswer[] = [], urls: string[] = []
    const outcome = async () => {
      for (;;) {
        let request: OutsideRequest | null = null
        const asked = { operationId: 'going-on', updates: [{ topic, command: 'run', input: { command: { cmd } } }] }
        const done = await submitRun(app, asked, { answers, outside: async one => { request = one; throw new Error('LATER') } }).catch((error: unknown) => { if (request === null) throw error; return null })
        if (done !== null) return done
        const { url } = request!
        urls.push(url.slice('https://host.internal/'.length))
        answers.push(await givenAnswer(app, topic, request!, url.endsWith('gone') ? { error: 'offline' } : answer(url.at(-1)!.repeat(url.endsWith('b') ? 20_000 : 1))))
      }
    }
    const { record, stored } = await outcome(), lines = (record as { result: { stdout: string } }).result.stdout
    assert.deepEqual([urls, stored], [['a', 'b', 'c', 'gone'], false])
    assert.match(lines, /^ab{20000}c\{.*"status":200.*\}\n\{.*"error":"offline".*\}\n$/u)
  })

  await t.test('nobody answers a run that has nobody, and a refusal ends the command', async () => {
    assert.match((await run('ask it; cat /tmp/heads', null)).result?.stdout ?? '', /"error":"offline"/u)
    await assert.rejects(run('echo no > /mnt/no; ask it', async () => { throw new Error('NOT_ALLOWED') }), /NOT_ALLOWED/u)
    assert.equal((await runOnOs(app, { name: 'dev', cmd: 'test -e /mnt/no' })).result?.exitCode, 1)
  })

  await t.test('an attached session without local cas reads asked requests through app.content', async t2 => {
    const { connectLogApplication, serveLogApplication } = await import('@chronolog/peer-session/log-service')
    const { port1, port2 } = new MessageChannel()
    const stop = serveLogApplication(app, port1)
    t2.after(() => { stop(); port1.close(); port2.close() })
    const remote = await connectLogApplication(port2)
    const got: string[] = []
    const done = await submitRun(remote as unknown as Parameters<typeof submitRun>[0], {
      operationId: 'remote-outside',
      updates: [{ topic: 'os/dev', command: 'run', input: { command: { cmd: ASK + 'ask remote hello' } } }],
    }, {
      outside: async req => {
        got.push(`${req.url.slice('https://host.internal/'.length)} ${new TextDecoder().decode(req.body)}`)
        return answer('from-remote')
      },
    })
    assert.deepEqual(got, ['remote hello'])
    assert.equal((done.record as { result: { stdout: string } }).result.stdout, 'from-remote')
  })
})
