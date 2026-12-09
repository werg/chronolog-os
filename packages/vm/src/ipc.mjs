//! IPC between the log's machines and members, beyond the shared drive and the SQL database:
//!
//! - **Queues** (`queue/<name>` topics): durable, ordered work lists. `push` appends an item;
//!   `take` hands the oldest untaken item to exactly one taker (the sequencer settles races);
//!   `done` removes it. Items a taker never finishes return after `leaseMs`.
//! - **Channels** (`ipc/<name>` live signals): fire-and-forget messages between whoever is
//!   present, never stored. A receiver buffers what arrives (`ChannelInbox`) and reads it when it
//!   asks, so a machine reading a channel never waits inside its file system.

import { bytesToHex, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'

export const QUEUE_FORMAT = 'chronolog-queue/v1'
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u
export const queueTopic = name => {
  if (!NAME_RE.test(String(name))) throw new Error(`QUEUE_NAME_INVALID:${name}`)
  return `queue/${name}`
}
export const channelTopic = name => {
  if (!NAME_RE.test(String(name))) throw new Error(`CHANNEL_NAME_INVALID:${name}`)
  return `ipc/${name}`
}

export const QUEUE_SOURCE = `const FORMAT = ${JSON.stringify(QUEUE_FORMAT)};
const MAX_ITEMS = 10000;
const MAX_TAKES = 1024;
const fail = (code, detail) => ({ ok: false, code: 'queue:' + code, detail: String(detail || code) });
const empty = () => ({ format: FORMAT, nextSeq: 1, items: {}, takes: {} });
const size = v => JSON.stringify(v === undefined ? null : v).length;
export default {
  reduce(state, tx) {
    const s = state && state.format === FORMAT ? JSON.parse(JSON.stringify(state)) : empty();
    const input = tx.payload || {};
    const at = tx.authorTimestampMs;
    if (tx.intent === 'push') {
      if (size(input.data) > 65536) return fail('too_large', 'an item is at most 64 KiB of JSON');
      if (Object.keys(s.items).length >= MAX_ITEMS) return fail('full', 'the queue holds ' + MAX_ITEMS + ' items');
      const seq = s.nextSeq++;
      s.items[seq] = { seq, data: input.data === undefined ? null : input.data, author: tx.author, atMs: at, takenBy: null, until: 0 };
      return { ok: true, state: s, events: [{ type: 'queue.pushed', payload: { seq } }] };
    }
    if (tx.intent === 'take') {
      if (!tx.operationId) return fail('invalid', 'take needs an operation id (the taker reads its item by it)');
      if (s.takes[tx.operationId] !== undefined) return { ok: true, state: s };
      const leaseMs = Number.isSafeInteger(input.leaseMs) && input.leaseMs > 0 ? Math.min(input.leaseMs, 86400000) : 300000;
      const free = Object.values(s.items).filter(i => !i.takenBy || i.until <= at).sort((a, b) => a.seq - b.seq)[0];
      if (free) { free.takenBy = tx.author; free.until = at + leaseMs; }
      s.takes[tx.operationId] = free ? free.seq : 0;
      const ops = Object.keys(s.takes);
      for (const op of ops.slice(0, Math.max(0, ops.length - MAX_TAKES))) delete s.takes[op];
      return { ok: true, state: s };
    }
    if (tx.intent === 'done') {
      const item = s.items[input.seq];
      if (!item) return { ok: true, state: s };
      if (item.takenBy !== tx.author) return fail('not_yours', 'item ' + input.seq + ' is taken by someone else');
      delete s.items[input.seq];
      return { ok: true, state: s, events: [{ type: 'queue.done', payload: { seq: input.seq } }] };
    }
    return fail('unknown_command', tx.intent);
  },
  query(state, input) {
    const s = state && state.format === FORMAT ? state : empty();
    const q = input && input.query;
    const args = (input && input.arguments) || {};
    if (q === 'taken') {
      const seq = s.takes[args.operationId];
      if (seq === undefined) return null;
      return { seq, item: seq ? s.items[seq] || null : null };
    }
    if (q === 'peek') return Object.values(s.items).sort((a, b) => a.seq - b.seq).slice(0, Math.min(Number(args.limit) || 20, 200));
    if (q === 'length') return Object.keys(s.items).length;
    return s;
  },
};`

/** Bind `queue/<name>` unless it is bound already. */
export async function ensureQueue(app, name, { domain = 'os' } = {}) {
  const topic = queueTopic(name)
  try {
    await app.query(topic, { query: 'length' })
    return topic
  } catch (e) {
    if (!String(e?.message ?? e).includes('UNKNOWN_TOPIC')) throw e
  }
  await app.sync()
  try {
    await app.query(topic, { query: 'length' })
    return topic
  } catch {}
  const module = `cas:sha256-${await app.cas.put(utf8(QUEUE_SOURCE), [], 'public')}`
  const bound = await app.session.bindTopic({ domain, topic, module, initialState: null })
  if (!bound.ok && bound.code !== 'already_bound') throw new Error(`QUEUE_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  return topic
}

export async function queuePush(app, name, data) {
  const topic = await ensureQueue(app, name)
  const op = await app.write(topic, 'push', { data })
  const outcome = await op.materialized()
  if (outcome.outcome !== 'accepted') throw new Error(`QUEUE_PUSH_REJECTED:${outcome.rejectionCode}`)
  return { ok: true, queue: name }
}

/** Take the oldest free item (`{ seq, data, author }`), or null when none is free. Settled by the sequencer. */
export async function queueTake(app, name, { leaseMs = null, operationId = null } = {}) {
  const topic = await ensureQueue(app, name)
  const id = operationId ?? `take:${bytesToHex(sha256Sync(utf8(`${topic}:${Date.now()}:${Math.random()}`))).slice(0, 40)}`
  const op = await app.write(topic, 'take', leaseMs ? { leaseMs } : {}, { operationId: id })
  const outcome = await op.finalized()
  if (outcome.outcome !== 'accepted') throw new Error(`QUEUE_TAKE_REJECTED:${outcome.rejectionCode}`)
  await app.sync()
  const taken = await app.query(topic, { query: 'taken', arguments: { operationId: id } })
  const item = taken?.item
  return item ? { seq: item.seq, data: item.data, author: item.author } : null
}

export async function queueDone(app, name, seq) {
  const op = await app.write(queueTopic(name), 'done', { seq })
  const outcome = await op.finalized()
  if (outcome.outcome !== 'accepted') throw new Error(`QUEUE_DONE_REJECTED:${outcome.rejectionCode}`)
  return { ok: true }
}

/** Messages that arrived on channels this inbox listens to, kept until read (at most `max` per channel). */
export class ChannelInbox {
  constructor(app, { max = 1024 } = {}) {
    this.app = app
    this.max = max
    this.channels = new Map() // name -> { messages, ac }
  }

  listen(name) {
    const topic = channelTopic(name)
    if (this.channels.has(name)) return this.channels.get(name)
    const entry = { messages: [], dropped: 0, ac: new AbortController() }
    this.channels.set(name, entry)
    void (async () => {
      try {
        for await (const sig of this.app.signals.subscribe({ topics: [topic], signal: entry.ac.signal })) {
          entry.messages.push({ from: sig.authorId, atMs: sig.sentAtMs, data: sig.payload?.data ?? null })
          if (entry.messages.length > this.max) { entry.messages.shift(); entry.dropped += 1 }
        }
      } catch {}
    })()
    return entry
  }

  /** What arrived since the last read (and starts listening on first use). */
  read(name, { max = 100 } = {}) {
    const entry = this.listen(name)
    const messages = entry.messages.splice(0, Math.max(1, Math.min(max, 1000)))
    const dropped = entry.dropped
    entry.dropped = 0
    return { messages, dropped, listening: true }
  }

  async send(name, data, { to = null } = {}) {
    await this.app.signals.send(channelTopic(name), { data }, to ? { to } : {})
    return { ok: true }
  }

  close() {
    for (const { ac } of this.channels.values()) ac.abort()
    this.channels.clear()
  }
}
