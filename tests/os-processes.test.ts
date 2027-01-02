// SPDX-License-Identifier: MIT
// One list of the processes of an OS (packages/wasm-os/src/processes.ts): what a shell's `ps`, `pgrep`, `kill` and `pkill` go by is
// what stands in the trees. It costs a process nothing, and a command that doesn't ask for it reads nothing of it.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore, parseCasRef } from '@chronolog/records'
import { execOnOs, listProcesses, processTreeTopic, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { openLiveProcessIn, openLiveSession, takeSeat } from '../packages/wasm-os/src/live-session.ts'
import { createOs, jobDescriptors, PREINSTALLED_DIR, runOnOs, SHELL_WASM_PATH } from '../packages/wasm-os/src/os.ts'
import { SHELL_LIMITS } from '../packages/wasm-os/src/os-browser.ts'
import { bindProcTree, deliverToProc, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { processesOf, sendSignals, type OsProcess } from '../packages/wasm-os/src/processes.ts'
import { osBuiltins } from '../packages/wasm-os/src/sql.ts'
import type { JobMap, OsConfig, PermissionRule, ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { jobProgram } from '../packages/image/program.ts'
import { quickSettlement, type DerivePolicy } from './helpers.ts'
import { continuationProgram } from './job-helpers.ts'
import { liveFixtureProgram } from './live-fixture.ts'
import { present } from './present.ts'

type App = LogApplicationSession

/** An OS `os/dev` whose processes have trees of their own, and people on it. */
async function machine(t: test.TestContext, jobs?: (cas: App['cas']) => Promise<JobMap>) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }), owner = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: owner })
  const apps: App[] = []
  const join = async (identity = createLogIdentity(), policy: DerivePolicy = { mode: 'execute' }) => {
    if (identity !== owner) await admitPrincipal(host, genesis.logId, { admitter: owner, principalHex: identity.publicKeyHex, role: 'writer' })
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, builtins: osBuiltins(), derive: { policy } })
    t.after(() => app.close())
    await app.sync()
    await app.caughtUp()
    apps.push(app)
    return app
  }
  const sync = async () => { for (const app of [...apps, ...apps]) await app.sync() }
  const admin = await join(owner)
  await createOs(admin, { name: 'dev', packages: {}, procs: 'proc-tree/', ...(jobs === undefined ? {} : { jobs: await jobs(admin.cas) }) })
  /** A shell line, as its stdout, or its stderr and exit code. */
  const sh = async (app: App, cmd: string) => {
    const { result, code } = await runOnOs(app, { name: 'dev', cmd })
    assert.ok(result, code ?? 'no result')
    return result.exitCode === 0 ? result.stdout : [result.exitCode, result.stderr]
  }
  /** Start the live fixture as process `pid` in a tree of its own. */
  const game = async (app: App, pid: string, signal: PermissionRule = 'owner') => {
    const topic = processTreeTopic(pid)
    const { descriptorRef } = await bindProcTree(app, { rootPid: pid, compiledProgram: await liveFixtureProgram(), maxFuel: 50_000_000 })
    const halt = { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 50_000_000, quantumFuel: 50_000_000 }
    const done = await (await app.write(topic, 'spawn', { command: 'spawn', arguments: { pid, descriptorRef, halt, argv: ['freedoom', '--seats', '2'], tty: { cols: 80, rows: 25 }, permissions: { deliver: 'writers', signal }, runFirstQuantum: true } })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
    await openLiveProcessIn(app, topic, { pid, seats: 2 })
    return topic
  }
  const proc = async (app: App, topic: string) => present(await app.query<ProcRecord | null>(topic, { query: 'get', arguments: { pid: topic.slice('proc-tree/'.length) } }))
  return { owner, admin, join, sync, sh, game, proc }
}
const LINE = `ps -e -o pid=,user=,stat=,comm=,args= | grep freedoom`
const fields = (line: unknown) => String(line).trim().split(/\s+/u)

test('a game that runs in a window is a process of the OS: a shell lists it and kills it, and the window hears of it', { timeout: 240_000 }, async t => {
  const { owner, admin, join, sync, sh, game, proc } = await machine(t), ada = await join(), bob = await join()
  await sh(ada, 'true')
  await sh(bob, 'true')
  const topic = await game(ada, 'freedoom-1')
  await takeSeat(ada, topic)
  await sync()

  // The same on every device, in the shell and in what a desktop asks for, and there only once
  const ps = await sh(bob, LINE), [number, user, state, comm, ...args] = fields(ps)
  assert.deepEqual([user, state, comm, args], [await sh(ada, 'id -un').then(name => String(name).trim()), 'R', 'freedoom', ['freedoom', '--seats', '2']])
  assert.ok(Number(number) >= 2 ** 20 && Number(number) < 2 ** 22, number)
  for (const app of [ada, admin, await join(owner), await join(owner, { mode: 'trust', trustedSigners: '*', threshold: 1 })]) assert.deepEqual(fields(await sh(app, LINE)), fields(ps))
  const [listed, ...more] = await listProcesses(bob)
  assert.deepEqual([listed, more], [{ number: Number(number), topic, pid: 'freedoom-1', ppid: 0, user, state: 'R', args: 'freedoom --seats 2', may: false }, []])
  assert.equal(await sh(bob, 'pgrep -l freedoom'), `${number} freedoom\n`)
  assert.equal(await sh(bob, `ps -p ${number} -o comm=`), 'freedoom\n')

  const ends: number[] = [], faults: string[] = []
  const run = await openLiveSession(ada, { topic, hz: 100, segment: 1000, every: 5, onEnd: code => { ends.push(code) }, onFault: e => { faults.push(e.message) } })
  t.after(() => run.close())
  await run.step('3')

  // Somebody else's: not for Bob, by number or by name, and nothing of his command is lost
  const before = await proc(bob, topic)
  assert.deepEqual(await sh(bob, `kill ${number}`), [1, `sh: kill: (${number}) - Operation not permitted\n`])
  assert.deepEqual(await sh(bob, `kill -0 ${number}`), [1, `sh: kill: (${number}) - Operation not permitted\n`])
  assert.equal(await sh(bob, `pkill freedoom 2>&1; echo and on`), `sh: kill: (${number}) - Operation not permitted\nand on\n`)
  assert.deepEqual(await proc(bob, topic), before)
  // A number that nobody has
  const free = Number(number) === 2 ** 20 ? 2 ** 20 + 1 : 2 ** 20
  assert.deepEqual(await sh(ada, `kill ${free}`), [1, `sh: kill: (${free}) - No such process\n`])
  assert.deepEqual(await sh(ada, `kill -STOP ${number}`), [1, `sh: kill: (${number}) - This signal goes only to processes of one's own job\n`])

  // Her own she ends as anybody does, with TERM, and the rest of the command goes on
  assert.equal(await sh(ada, `kill -0 ${number} && kill ${number} && echo ended > /mnt/note && cat /mnt/note`), 'ended\n')
  await sync()
  for (const app of [ada, bob]) {
    const ended = await proc(app, topic)
    assert.deepEqual([ended.status, ended.exitCode, ended.lastSignal], ['killed', 143, 'SIGTERM'])
    assert.deepEqual(await sh(app, `pgrep freedoom`), [1, ''])
    assert.deepEqual(await sh(app, `kill ${number}`), [1, `sh: kill: (${number}) - No such process\n`])
    assert.deepEqual(await listProcesses(app), [])
  }
  for (const end = Date.now() + 10_000; ends.length === 0 && Date.now() < end;) await new Promise(done => setTimeout(done, 20))
  assert.deepEqual([ends, faults], [[143], []])
  await assert.rejects(run.step('3'), { name: 'AbortError' })
  await assert.rejects(openLiveSession(ada, { topic }), /LIVE_PROCESS_ENDED:143/u)
})

test('an administrator is root, and whom a process names may signal it; a killed one is gone within the same command', { timeout: 240_000 }, async t => {
  const { admin, join, sync, sh, game, proc } = await machine(t), ada = await join(), bob = await join()
  const topics = [await game(ada, 'one'), await game(ada, 'two', 'writers'), await game(bob, 'three')]
  await sync()
  // One of the three is his own, one for all who may write
  assert.equal(String(await sh(bob, 'pkill -9 -f seats 2>/dev/null; pgrep -c freedoom')), '1\n')
  await sync()
  assert.deepEqual(await Promise.all(topics.map(async topic => (await proc(ada, topic)).status)), ['waiting', 'killed', 'killed'])
  assert.equal(await sh(admin, 'kill -KILL $(pgrep freedoom); kill -KILL $(pgrep freedoom) 2>/dev/null; echo done'), 'done\n')
  await sync()
  assert.equal((await proc(bob, topics[0]!)).exitCode, 137)
})

test('who doesn\'t look at the processes reads nothing of them, and who does asks two questions, however many there are', { timeout: 240_000 }, async t => {
  const { admin, sync, sh, game } = await machine(t)
  await sh(admin, 'true')
  for (const pid of ['one', 'two', 'three']) await game(admin, pid)
  await sync()
  type Asked = { topic: string, query: unknown }
  /** What the runs of `cmd` asked the log. */
  const asks = async (cmd: string) => {
    const known = new Set(admin.session.derivationAnswers().map(answer => answer.keys.drvHash))
    const run = await runOnOs(admin, { name: 'dev', cmd })
    assert.ok(run.result, run.code ?? undefined)
    const ran = admin.session.derivationAnswers().filter(answer => !known.has(answer.keys.drvHash))
    assert.ok(ran.length > 0, 'the run is not among the answers')
    const reads = await Promise.all(ran.map(async ({ readsRoot }) => JSON.parse(new TextDecoder().decode(present(await admin.cas.get(parseCasRef(readsRoot))).bytes)) as { log?: Asked[] } | null))
    return reads.flatMap(read => read?.log ?? [])
  }
  for (const quiet of ['echo hi > /mnt/a; ls /mnt; id -un', 'sleep 5 & kill $!; ps -p $$; kill -0 77 2>/dev/null; true']) assert.deepEqual(await asks(quiet), [], quiet)
  for (const looks of ['ps -e > /dev/null', 'pgrep freedoom; ps aux; cat /proc/procs']) {
    assert.deepEqual((await asks(looks)).map(({ topic, query }) => [topic, (query as { query?: string } | null)?.query ?? null]).sort(), [['$topics', null], ['os/dev', 'processes']], looks)
  }
})

test('a shell in a terminal is one of the processes too: it lists and signals the others, and not itself', { timeout: 600_000 }, async t => {
  const { ada, bob, sync, game, proc, sh } = await (async () => {
    // The image's build where it is of this shell, else one made here
    const wasm = new Uint8Array(readFileSync(SHELL_WASM_PATH)), { source } = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'jobs.json'), 'utf8')).programs.sh
    const program = createHash('sha256').update(wasm).digest('hex') === source ? continuationProgram(join(PREINSTALLED_DIR, 'jobs/sh.continuation')) : await jobProgram(wasm, SHELL_LIMITS)
    const all = await machine(t, async cas => ({ sh: { descriptor: await putJobProgram(cas, program), argv: ['sh'] } }))
    return { ...all, ada: await all.join(), bob: await all.join() }
  })()
  const topic = await game(ada, 'played'), other = await game(bob, 'other'), shell = processTreeTopic('sh-1')
  await sync()
  const config = present(present(ada.session.authority).latest().registers.bindings.get('os/dev')).config as OsConfig
  await bindProcTree(ada, { rootPid: 'sh-1', descriptors: jobDescriptors(config) })
  await execOnOs(ada, { name: 'dev', argv: ['sh'], pid: 'sh-1', tty: { cols: 200, rows: 24 }, cwd: '/mnt', procs: 'proc-tree/' })
  /** Type a line; what the terminal shows until it waits for the next. */
  const type = async (line: string) => {
    const from = (await proc(ada, shell)).stdout.length
    await deliverToProc(ada, { topic: shell, pid: 'sh-1', kind: 'stdin', data: line + '\r', step: true })
    for (let i = 0; i < 64 && ['yielded', 'ready'].includes((await proc(ada, shell)).status); i++) await stepProc(ada, { topic: shell, pid: 'sh-1' })
    return (await proc(ada, shell)).stdout.slice(from).replace(/\x1b\[[0-9;?]*[A-Za-z]|\r/gu, '')
  }
  assert.match(await type('ps -e -o stat=,comm= | sort | uniq -c'), /2 S freedoom\n/u)
  await sync()
  assert.doesNotMatch(await type(`ps -e -o pid=,args= | grep '[0-9]\\{7\\} sh$'`), /[0-9]{7} sh\n/u)
  const listed = await listProcesses(bob), number = (of: string) => String(present(listed.find((p: OsProcess) => p.topic === of)).number)
  assert.equal(present(listed.find(p => p.topic === shell)).args, 'sh', 'the others see it')
  assert.match(await type(`kill ${number(other)}`), /Operation not permitted/u)
  assert.match(await type(`kill ${number(topic)}; echo status $?`), /status 0/u)
  await sync()
  assert.deepEqual([(await proc(bob, topic)).status, (await proc(bob, other)).status], ['killed', 'waiting'])
  assert.match(await type('ps -e -o stat=,comm= | sort | uniq -c'), /1 S freedoom\n/u, 'the next line sees the log as it is by then')
  // Its owner ends the shell from elsewhere: the process takes the signal in its next step
  assert.equal(await sh(ada, `kill -9 ${number(shell)}; echo $?`), '0\n')
  assert.equal((await proc(ada, shell)).status, 'killed')
})

test('a tree that says what it likes adds rows at most, and a signal goes to trees alone', () => {
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex'), rule = { signal: 'owner' }
  const states: Record<string, unknown> = {
    procs: { procs: { a: { pid: 'a', owner: 'ada', status: 'yielded', argv: ['x\n\x1b[2Jy'], permissions: rule }, 'tpl-python': { owner: 'root', status: 'waiting', argv: ['/pkg/python3/bin/python3.wasm'], permissions: { signal: 'admins' } },
      b: { owner: 'ada', status: 'waiting', parentPid: 'a', argv: [] }, gone: { owner: 'ada', status: 'exited' }, odd: null, none: {} } },
    'proc-tree/junk': 'text', 'proc-tree/null': { procs: null }, 'os/dev': { procs: { z: { owner: 'ada', status: 'waiting' } } },
  }
  const list = processesOf([...Object.keys(states), 'procs', 7, 'proc-tree/unknown'], { principal: 'ada', identity: 'member' }, { stateOf: topic => states[topic], accounts: { ada: { user: 'ada-l', uid: 1001 } }, sha256, principalOf: id => id })
  const by = Object.fromEntries(list.map(row => [row.pid, row]))
  assert.deepEqual(Object.keys(by).sort(), ['a', 'b', 'tpl-python'])
  assert.deepEqual([by.a!.args, by.a!.user, by.a!.state, by.a!.may], ['x??[2Jy', 'ada-l', 'R', true])
  assert.deepEqual([by.b!.args, by.b!.ppid, by.b!.may], ['b', by.a!.number, false])
  assert.deepEqual([by['tpl-python']!.args, by['tpl-python']!.may], ['[python3.wasm]', false])

  const to = (topic: unknown, signal: unknown = 'SIGTERM') => sendSignals([{ topic: 'chronolog/signals', commands: [{ command: 'signal', arguments: { topic, pid: 'a', signal } }] }])
  assert.deepEqual(to('procs'), [{ topic: 'procs', commands: [{ command: 'signal', arguments: { pid: 'a', signal: 'SIGTERM' } }] }])
  assert.deepEqual([to('vfs'), to('os/dev'), to('proc-tree/a/b'), to('procs', 'SIGSTOP')], [null, null, null, null])
})
