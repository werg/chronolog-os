//! The drive as a value: the `vfs` topic at one exact state, read and written without the live log.
//!
//! A machine command that every follower folds must see the same drive on every follower: the
//! drive as of the command, not whatever a device has synced. `DriveView` holds one `vfs` state
//! (`{ format, nextIno, treeRoot }`), answers the topic's queries against it with the topic's own
//! program (`LogSession.queryAtSnapshot`), and folds writes onto it with the same program's reducer,
//! so the next read sees them. The live log never sees any of it: the writes come out as a list of
//! `vfs` updates (`writes`) for whoever settles the command to submit.

const NO_USAGE_METER = Object.freeze({ remaining: 1e12, charge() {} })

const UNKNOWN_HEADS = Object.freeze({ topics: new Map(), authors: new Map(), known: false })

export class DriveView {
  /**
   * The drive at `state` (default: the `vfs` state this device holds now). Other topics read through
   * `query` answer as of the same captured snapshot.
   */
  static open(app, { state = undefined, topic = 'vfs', author = null, timeMs = 0 } = {}) {
    const snapshot = app.session.captureSnapshot()
    const domain = snapshot.topicToDomain.get(topic)
    if (!domain) throw new Error(`DRIVE_TOPIC_UNKNOWN:${topic}`)
    const dom = snapshot.domains.get(domain)
    const program = dom.programs.get(topic)
    if (!program) throw new Error(`DRIVE_PROGRAM_MISSING:${topic}`)
    return new DriveView({
      app, snapshot, domain, topic, program,
      state: state === undefined ? dom.states.get(topic) ?? null : state,
      author: author ?? app.publicKeyHex,
      timeMs,
    })
  }

  constructor({ app, snapshot, domain, topic, program, state, author, timeMs }) {
    this.app = app
    this.snapshot = snapshot
    this.domain = domain
    this.topic = topic
    this.program = program
    this.state = state
    this.author = author
    this.timeMs = timeMs
    this.writes = [] // the vfs updates folded onto the view, in order
    this._folds = 0
  }

  /** The captured snapshot with the drive at this view's state. */
  _snapshot() {
    const dom = this.snapshot.domains.get(this.domain)
    const states = new Map(dom.states)
    states.set(this.topic, this.state)
    return { ...this.snapshot, domains: new Map([...this.snapshot.domains, [this.domain, { ...dom, states }]]) }
  }

  /** A query of `topic` (default the drive) as of this view. */
  query(topicOrInput, maybeInput) {
    const [topic, input] = maybeInput === undefined ? [this.topic, topicOrInput] : [topicOrInput, maybeInput]
    const domain = this.snapshot.topicToDomain.get(topic)
    if (!domain) return Promise.reject(new Error(`UNKNOWN_TOPIC:${topic}`))
    return this.app.session.queryAtSnapshot(this._snapshot(), domain, topic, input)
  }

  /**
   * Fold `updates` (`[{ topic, input: { command, arguments } }]`, as the 9P bridge submits them) onto
   * the drive, all or nothing. Returns `{ ok, code }`.
   */
  async apply(updates) {
    let state = this.state
    const dom = this.snapshot.domains.get(this.domain)
    const fold = this._folds++
    for (let i = 0; i < updates.length; i++) {
      const u = updates[i]
      if (u.topic !== this.topic) return { ok: false, code: `drive:topic_not_writable:${u.topic}` }
      const id = (fold * 1_000_003 + i).toString(16).padStart(64, '0')
      const ctx = {
        label: 'public',
        authorHex: this.author,
        author: new Uint8Array(0),
        intentId: id,
        commandId: id,
        factId: id,
        effectiveTimeMs: this.timeMs,
        updates: updates.map(x => ({ topic: x.topic, command: x.input?.command ?? 'update', input: x.input })),
        updateIndex: i,
        domain: this.domain,
        topic: this.topic,
        settled: true,
        meter: NO_USAGE_METER,
        readableTopics: () => Object.fromEntries([...dom.states, [this.topic, state]]),
        topicPrograms: () => new Map([...dom.programs].filter(([, p]) => p).map(([t, p]) => [t, p.hash])),
        authorityGrants: () => this.snapshot.authorityGrants,
        importLocalView: () => undefined,
        can: () => true,
        readTopic: t => (t === this.topic ? state : dom.states.get(t)),
        // A view keeps no write history: every last-write lookup is unknown, never "never wrote"
        foldHeads: () => UNKNOWN_HEADS,
      }
      try {
        const out = await this.program.reduce(state, u.input?.command ?? 'update', u.input, ctx)
        state = out.state
      } catch (e) {
        return { ok: false, code: e?.code ?? e?.message ?? 'drive:rejected' }
      }
    }
    this.state = state
    this.writes.push(...updates)
    return { ok: true }
  }

  /**
   * What the 9P bridge needs of a session, answered from this view: reads of the drive (and of other
   * topics, as of the snapshot), writes folded onto the view.
   */
  asBridgeApp({ intentId = 'fold' } = {}) {
    const view = this
    const accepted = { outcome: 'accepted', opId: intentId }
    return {
      cas: this.app.cas,
      logId: this.app.logId,
      identity: null,
      session: null,
      revision: { stateRoot: intentId },
      async readView() {
        return { query: (topic, input) => view.query(topic, input), release() {} }
      },
      query: (topic, input) => view.query(topic, input),
      async submit({ updates }) {
        const r = await view.apply(updates)
        const outcome = r.ok ? accepted : { outcome: 'rejected', rejectionCode: r.code }
        return { finalized: async () => outcome, materialized: async () => outcome }
      },
      async sync() {},
    }
  }
}
