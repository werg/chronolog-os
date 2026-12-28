// SPDX-License-Identifier: MIT
// One command with network access, start to end: the OS's shell runs it as a job, this device steps it and answers
// what it asks of the network (network.ts), and the drive keeps what it wrote. `sandbox.exec` and the command line use it.
import type { OsEnvironment } from './converge.ts'
import { classifyEffectCommand } from './effect-jobs.ts'
import { execOnOs, PROCESS_TREE_PREFIX, processTreeTopic } from './jobs.ts'
import { networkOf, serveNetwork } from './network.ts'
import type { NetworkAccess, ServeNetworkOptions } from './network.ts'
import { createProcTreeDriver, signalProc } from './proc-tree.ts'
import type { DriverApp } from './proc-tree.ts'
import type { GatewayApp } from './http.ts'
import { followOutput } from './run-output.ts'
import type { FollowedOutput } from './run-output.ts'
import type { OsApp, ProcRecord } from './shapes.ts'

export interface RunOnlineOptions extends Omit<ServeNetworkOptions, 'topics' | 'drive' | 'owner' | 'adopts'> {
  cmd?: string
  argv?: readonly string[]
  cwd?: string
  env?: Record<string, string>
  stdin?: string
  writes?: readonly string[]
  domain?: string
  pid?: string
  operationId?: string
  signal?: AbortSignal
  /** What it writes, as it comes. */
  onOutput?: (text: string) => void
}
export interface OnlineRun {
  pid: string
  topic: string // its process tree
  exitCode: number
  /** What it wrote to either stream. */
  output: string
  fuelUsed: number
}

/**
 * What the OS lets this command use of the network, for a caller that said nothing about it; null: the command runs as any
 * other, since the OS asks a person each time or no program in it is known to use the network.
 */
export async function networkForCommand(app: Pick<OsApp, 'query'>, { name = 'dev', cmd, argv }: { name?: string, cmd?: string, argv?: readonly string[] }): Promise<NetworkAccess | null> {
  const access = await networkOf(app, { name })
  if (access === 'ask') return null
  const line = argv ? argv.map(word => /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replace(/'/gu, `'\\''`)}'`).join(' ') : cmd ?? ''
  const jobs = await app.query(`os/${name}`, { query: 'jobs', includeDescriptors: true }) as { name: string }[]
  const { mode, effects, program } = classifyEffectCommand(line, Object.fromEntries(jobs.map(job => [job.name, job])))
  return mode === 'job' && (effects.includes('http') || /^(?:python3?|ipython|perl)$/u.test(program ?? '')) ? access : null
}

/** `cmd` is a line for the shell, `argv` a program and its arguments. Both streams come as one, in the order of writing. */
export async function runOnline(app: DriverApp & GatewayApp, { cmd, argv, cwd = '/mnt', env = {}, stdin, writes, domain, name = 'dev', pid = `net-${globalThis.crypto.randomUUID().slice(0, 12)}`,
  operationId, signal, onOutput, access, ...network }: RunOnlineOptions): Promise<OnlineRun> {
  if ((cmd === undefined) === (argv === undefined)) throw new TypeError('NETWORK_COMMAND_REQUIRED: pass one of cmd and argv')
  signal?.throwIfAborted()
  // Where the OS keeps its processes: one topic, or one for each tree
  const place = (await app.query(`os/${name}`, { query: 'environment' }) as OsEnvironment | null)?.processes ?? 'procs'
  const topic = place === PROCESS_TREE_PREFIX ? processTreeTopic(pid) : place
  // Its input is over from the start, or once it has read `stdin`: nobody types here
  const line = stdin === undefined ? `{ ${cmd ?? '"$@"'}\n} </dev/null` : `printf %s "$0" | { ${cmd ?? '"$@"'}\n}`
  const failed: unknown[] = []
  let changed = (): void => {}
  const onError = network.onError ?? ((error: unknown) => { failed.push(error) })
  let served: ReturnType<typeof serveNetwork> | undefined
  const driver = createProcTreeDriver(app, { topic, ...(domain === undefined ? {} : { domain }), only: pid, onError: error => { onError(error, pid) }, onStep: () => { changed() } })
  const unsubscribe = app.onChange(change => { if (!change?.changedTopics || change.changedTopics.includes(topic)) changed() })
  try {
    await execOnOs(app, { name, argv: ['sh', '-c', line, stdin ?? 'sh', ...argv ?? []], pid, cwd, tty: { cols: 200, rows: 50 }, procs: topic, env: { CI: '1', NO_COLOR: '1', ...env },
      ...(writes ? { writes } : {}), ...(domain === undefined ? {} : { domain }), ...(operationId === undefined ? {} : { operationId }) })
    const started = await app.query(topic, { query: 'get', arguments: { pid } }) as ProcRecord | null
    // This device started it, whatever account and key the log knows the device by
    served = serveNetwork(app, { ...network, name, access: access ?? await networkOf(app, { name }), topics: [topic], drive: null, onError, ...(started ? { owner: started.owner } : {}), adopts: proc => proc.pid === pid })
    driver.start()
    let seen: FollowedOutput | null = null, output = '', told = 0
    for (;;) {
      if (signal?.aborted) {
        await signalProc(app, { topic, pid, signal: 'SIGKILL', ...(domain === undefined ? {} : { domain }) }).catch(() => null)
        signal.throwIfAborted()
      }
      const next = new Promise<void>(resolve => { changed = resolve; signal?.addEventListener('abort', () => { resolve() }, { once: true }) })
      const proc = await app.query(topic, { query: 'get', arguments: { pid } }) as ProcRecord | null
      if (!proc) throw new Error(`NETWORK_RUN_LOST:${pid}`)
      seen = followOutput(seen, proc)
      // The record keeps the end of a long output only; what has been read here stays
      output = seen.restart ? seen.text : output + seen.added
      const text = output.replace(/\r\n/gu, '\n')
      if (text.length > told && !text.endsWith('\r')) { onOutput?.(text.slice(told)); told = text.length }
      if (proc.status === 'exited' || proc.status === 'killed') {
        return { pid, topic, exitCode: proc.exitCode ?? 137, output: text, fuelUsed: Number(proc.fuelUsed ?? 0) }
      }
      await next
    }
  } catch (error) {
    if (failed.length && error instanceof Error && error.cause === undefined) error.cause = failed[0]
    throw error
  } finally {
    unsubscribe?.()
    driver.stop()
    served?.stop()
  }
}
