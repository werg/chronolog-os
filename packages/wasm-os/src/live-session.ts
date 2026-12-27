/**
 * A page's side of a process that runs live: who takes a seat, and the run itself (Chronolog docs/LIVE_TOPICS.md). The process stands in a tree and goes on
 * there by one command for each stretch (live-tree.ts); in between it runs on every device that has it open, in a worker (live-process.ts).
 */
import { openLiveTopic, type LiveTopic, type LiveTopicOptions, type LogApplicationSession } from '@chronolog/peer-session'
import { LIVE_NONE } from './live-lines.ts'
import { LIVE_PROCESS, processProgram, type LivePicture, type LiveProcessArgs } from './live-process.ts'
import type { LiveTree } from './live-tree.ts'
import { observeOperation } from './operation.ts'
import { submissionError } from './proc-tree.ts'

export type { LivePicture, LiveTopic, LiveTree }
export type LiveSessionOptions = Omit<LiveTopicOptions, 'neutral' | 'command' | 'named' | 'program'> & {
  /** The process ended in the log, by itself or by a signal (128 and its number). The run is closed. */
  readonly onEnd?: (exitCode: number) => void
}

const ENDED = /^LIVE_PROCESS_ENDED:(\d*)$/u

/** Open a run of the live process of the tree `topic`. An input is a short word of the program's own (live-lines.ts). Without a `worker` it runs in this thread. */
export function openLiveSession(app: LogApplicationSession, given: LiveSessionOptions): Promise<LiveTopic<LivePicture>> {
  const { onEnd, ...options } = given, { topic, worker, signal, onFault } = options, domain = app.session.domainOfTopic(topic)
  if (domain === undefined) throw new Error(`UNKNOWN_TOPIC:${topic}`)
  const args: LiveProcessArgs = { self: app.id, partition: app.session.getEngine(domain).label === 'public' ? 'public' : 'private' }
  const over = new AbortController()
  const fault = (error: Error): void => {
    const ended = ENDED.exec(error.message)
    if (ended === null) { onFault?.(error); return }
    if (over.signal.aborted) return
    over.abort()
    onEnd?.(Number(ended[1]))
  }
  return openLiveTopic<LivePicture>(app, { ...options, onFault: fault, signal: signal === undefined ? over.signal : AbortSignal.any([signal, over.signal]), neutral: LIVE_NONE, named: true, program: worker === undefined ? processProgram(args, app.cas) : { name: LIVE_PROCESS, args } })
}

/** The tree's live process: its tick, digest and seats, or null while none runs live. */
export const liveTree = (app: Pick<LogApplicationSession, 'query'>, topic: string): Promise<LiveTree | null> => app.query<LiveTree | null>(topic, { query: 'live', arguments: {} })

async function say(app: LogApplicationSession, topic: string, command: string, args: object): Promise<void> {
  const operation = await app.write(topic, command, { command, arguments: args }), done = await observeOperation(operation)
  if (done.outcome !== 'accepted') throw submissionError(done.outcome === 'rejected', done.rejectionCode, operation.operationId)
}
/** Let the process `pid`, which speaks the live protocol, run by ticks. Its owner's to say. `tick` is where it is, if it goes on from another one's checkpoint. */
export const openLiveProcessIn = (app: LogApplicationSession, topic: string, live: { readonly pid: string, readonly seats: number, readonly tick?: number }): Promise<void> => say(app, topic, 'openLive', live)
/** Sit down: on `slot`, or the first free seat. One of somebody who has been away for a while is free. */
export const takeSeat = (app: LogApplicationSession, topic: string, slot?: number): Promise<void> => say(app, topic, 'seat', slot === undefined ? {} : { slot })
export const leaveSeat = (app: LogApplicationSession, topic: string, slot?: number): Promise<void> => say(app, topic, 'seat', { leave: true, ...(slot === undefined ? {} : { slot }) })
