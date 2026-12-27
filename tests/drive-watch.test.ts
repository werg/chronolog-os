import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createDriveWatch } from '../packages/wasm-os/src/drive-watch.ts'
import type { DriveWatchOptions, Watching } from '../packages/wasm-os/src/drive-watch.ts'

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (done: () => boolean) => { for (let i = 0; i < 300 && !done(); i++) await pause(10); assert.ok(done(), 'it took too long') }

type Job = { pid: string, incarnation: number, step: number, status: string, watching?: Watching, seen: string[] }
/** A log with a drive and jobs that watch it, by the rules of Chronolog's docs/WASI_PROCESSES.md, "Changes by others". */
function fakeLog(watched: Record<string, string[]>) {
  const listeners = new Set<(change: object) => void>(), asked: string[] = [], ids: string[] = [], trees = new Map<string, Map<string, number>>()
  let files = new Map<string, number>(), refuse: string | null = null, failing = 0, writing = 0
  const root = () => { const name = 'cas:' + JSON.stringify([...files].sort()); trees.set(name, new Map(files)); return name }
  const jobs = new Map<string, Job>(Object.entries(watched).map(([pid, paths]) => [pid, { pid, incarnation: 1, step: 1, status: 'waiting', seen: [], ...(paths.length ? { watching: { drive: root(), paths } } : {}) }]))
  const done = new Map<string, object>(), tell = (...changedTopics: string[]) => queueMicrotask(() => { for (const listener of listeners) listener({ changedTopics }) })
  const differ = (since: string, paths: string[]) => {
    const was = trees.get(since)
    if (!was) return null
    const all = [...new Set([...was.keys(), ...files.keys()])].filter(path => was.get(path) !== files.get(path))
    return all.filter(path => paths.some(at => at.endsWith('/') ? path.startsWith(at) : path.slice(0, path.lastIndexOf('/')) === at))
  }
  const app = {
    logId: 'log',
    async query(topic: string, { query, arguments: args }: { query: string, arguments: { since: string, paths: string[], limit: number } }) {
      asked.push(query)
      if (failing > 0) { failing--; throw new Error('offline') }
      if (topic === 'procs') return { procs: structuredClone(Object.fromEntries(jobs)) }
      if (query === 'treeRoot') return root()
      const changed = differ(args.since, args.paths)
      return { treeRoot: root(), changed: changed?.slice(0, args.limit) ?? null, more: (changed?.length ?? 0) > args.limit }
    },
    onChange(listener: (change: object) => void) { listeners.add(listener); return () => listeners.delete(listener) },
    async submit({ operationId, updates }: { operationId: string, updates: { input: { command: string, arguments: { pid: string, wake: string } } }[] }) {
      ids.push(operationId)
      assert.deepEqual([updates[0]!.input.command, updates[0]!.input.arguments.wake], ['step', 'drive'])
      await pause(writing)
      if (!done.has(operationId)) {
        const job = jobs.get(updates[0]!.input.arguments.pid)!, reason = refuse
        if (!reason && job.watching && job.watching.drive !== root()) {
          job.seen.push(...differ(job.watching.drive!, job.watching.paths.map(path => path.slice(4))) ?? ['?'])
          job.watching = { ...job.watching, drive: root() }
          job.step++
        }
        const outcome = reason ? 'rejected' : 'accepted'
        done.set(operationId, { outcome, outcomes: [{ outcome, reason }], ...(reason ? { rejectionCode: reason } : {}) })
        tell('procs')
      }
      return { operationId, async materialized() { await pause(writing); return done.get(operationId) } }
    },
  }
  let version = 0
  return {
    app, asked, ids, jobs, tell,
    write(...paths: string[]) { for (const path of paths) files.set(path, ++version); tell('vfs') },
    remove(path: string) { files.delete(path); tell('vfs') },
    forget() { trees.clear() },
    refuse(reason: string | null) { refuse = reason },
    fail(times: number) { failing = times },
    slow(ms: number) { writing = ms },
    /** The queries since the last time. */
    cost: () => asked.splice(0),
  }
}
function watch(t: TestContext, log: ReturnType<typeof fakeLog>, options: Partial<DriveWatchOptions> = {}) {
  const errors: string[] = [], it = createDriveWatch(log.app as never, { mine: () => true, everyMs: 40, onError: error => errors.push((error as Error).message), ...options })
  t.after(() => it.stop())
  it.start()
  return { ...it, errors }
}

test('a change where a program watches wakes it, and one elsewhere costs two queries', async t => {
  const log = fakeLog({ p: ['/mnt/a'], q: ['/mnt/b/'], idle: [] }), it = watch(t, log)
  await it.idle()
  assert.deepEqual(log.cost(), ['list', 'treeRoot'])
  log.write('/c/x')
  await pause(20)
  await it.idle()
  assert.deepEqual(log.cost(), ['treeRoot', 'changed', 'changed'], 'one for the drive and one for each that watches')
  assert.equal(log.ids.length, 0)
  log.write('/a/x', '/a/deep/x')
  await until(() => log.jobs.get('p')!.seen.length > 0)
  await it.idle()
  assert.deepEqual([log.jobs.get('p')!.seen, log.jobs.get('q')!.seen, log.ids.length], [['/a/x'], [], 1])
  log.write('/b/deep/x')
  await until(() => log.jobs.get('q')!.seen.length > 0)
  await it.idle()
  assert.deepEqual([log.jobs.get('p')!.step, log.jobs.get('q')!.seen, it.errors], [2, ['/b/deep/x'], []])
})

test('while nobody watches, or only what is not of this device, the drive is not asked', async t => {
  const log = fakeLog({ idle: [], other: ['/mnt/a'] }), it = watch(t, log, { mine: proc => proc.pid !== 'other' })
  await it.idle()
  for (let i = 0; i < 5; i++) { log.write('/a/x'); await pause(5) }
  assert.deepEqual([log.cost(), log.ids], [['list'], []])
  // One that begins to watch is found by the change of its record
  Object.assign(log.jobs.get('idle')!, { watching: { drive: log.jobs.get('other')!.watching!.drive, paths: ['/mnt/a/'] } })
  log.tell('procs')
  await until(() => log.jobs.get('idle')!.seen.length > 0)
})

test('many changes wake a program once in a while, and the last one always does', async t => {
  const log = fakeLog({ p: ['/mnt/a/'] }), it = watch(t, log, { everyMs: 100 }), begun = Date.now()
  for (let i = 0; i < 60; i++) { log.write(`/a/${i}`); await pause(5) }
  const most = Math.ceil((Date.now() - begun) / 100) + 1
  await until(() => log.jobs.get('p')!.seen.includes('/a/59'))
  await it.idle()
  const { seen } = log.jobs.get('p')!
  assert.deepEqual([seen.length, new Set(seen).size], [60, 60])
  assert.ok(log.ids.length > 1 && log.ids.length <= most, `${log.ids.length} of at most ${most}`)
})

test('a change while the wake is under way is not lost', async t => {
  const log = fakeLog({ p: ['/mnt/a'] }), it = watch(t, log)
  log.slow(30)
  log.write('/a/1')
  // The step is made, and this device does not know yet
  await until(() => log.jobs.get('p')!.seen.length === 1)
  log.write('/a/2')
  await until(() => log.jobs.get('p')!.seen.length === 2)
  await it.idle()
  assert.deepEqual(log.jobs.get('p')!.seen, ['/a/1', '/a/2'])
})

test('two pages write one operation, and a tree that comes back is news', async t => {
  const log = fakeLog({ p: ['/mnt/a'] }), one = watch(t, log), two = watch(t, log)
  await Promise.all([one.idle(), two.idle()])
  for (const change of [() => log.write('/a/x'), () => log.remove('/a/x'), () => log.write('/a/y'), () => log.remove('/a/y')]) {
    const { step } = log.jobs.get('p')!
    change()
    await until(() => log.jobs.get('p')!.step > step)
    await Promise.all([one.idle(), two.idle()])
  }
  assert.deepEqual(log.jobs.get('p')!.seen, ['/a/x', '/a/x', '/a/y', '/a/y'])
  assert.deepEqual([log.jobs.get('p')!.step, new Set(log.ids).size], [5, 4])
})

test('wakes to be safe where the drive knows the older tree no more', async t => {
  const log = fakeLog({ p: ['/mnt/a'] }), it = watch(t, log)
  await it.idle()
  log.forget()
  log.write('/elsewhere')
  await until(() => log.jobs.get('p')!.step === 2)
  await it.idle()
  assert.equal(log.ids.length, 1)
})

test('a refusal and a failed query are tried again later, and an ended program is not', async t => {
  const log = fakeLog({ p: ['/mnt/a'] }), it = watch(t, log)
  await it.idle()
  log.refuse('proc:compute_denied')
  log.write('/a/x')
  await until(() => it.errors.length === 1)
  log.write('/a/y')
  await pause(100)
  assert.deepEqual([log.ids.length, it.errors], [1, ['DRIVE_WAKE_REFUSED:proc:compute_denied']])
  log.refuse(null)
  await until(() => log.jobs.get('p')!.seen.length === 2)
  log.fail(1)
  log.write('/a/z')
  await until(() => log.jobs.get('p')!.seen.length === 3)
  assert.deepEqual([it.errors.slice(1), new Set(log.ids).size], [['offline'], 3])
  await it.idle()
  log.refuse('proc:terminated')
  log.write('/a/last')
  await until(() => log.ids.length === 4)
  await pause(150)
  assert.deepEqual([log.ids.length, it.errors.length], [4, 2])
})

test('after stop it does nothing any more', async t => {
  const log = fakeLog({ p: ['/mnt/a'] }), it = watch(t, log)
  await it.idle()
  log.cost()
  it.stop()
  log.write('/a/x')
  await pause(80)
  await it.tick()
  assert.deepEqual([log.cost(), log.ids], [[], []])
})
