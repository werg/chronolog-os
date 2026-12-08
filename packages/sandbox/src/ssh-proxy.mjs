//! OpenSSH `ProxyCommand` Transport Bridge (`tendril sandbox ssh-proxy %h`).
//!
//! Splices `stdin`/`stdout` (standard OpenSSH `ProxyCommand` FD interface) onto:
//! - A local TCP or mode-0600 Unix-domain socket (`TendrilSshServer`), OR
//! - A Chronolog post-quantum ML-DSA-65 signed + encrypted `app.signals` ephemeral channel
//!   (enabling remote `ssh`, `scp`, `sftp`, `rsync`, `ssh -L`, and VS Code Remote-SSH across
//!   machines with zero exposed TCP ports and `$admission`-enforced authorization!).

import net from 'node:net'

/**
 * Bridge a duplex stream (e.g. `process.stdin` / `process.stdout`) to a TCP or Unix socket endpoint.
 */
export function bridgeStdioToSocket({ host = '127.0.0.1', port = null, unixSocketPath = null, stdin = process.stdin, stdout = process.stdout }) {
  return new Promise((resolve, reject) => {
    const sock = unixSocketPath
      ? net.createConnection({ path: unixSocketPath })
      : net.createConnection({ host, port: Number(port) })
    sock.on('error', reject)
    sock.on('close', () => resolve({ closed: true }))
    stdin.pipe(sock)
    sock.pipe(stdout)
    stdin.on('end', () => sock.end())
  })
}

/**
 * Wrap a Chronolog `ApplicationSession` (`app.signals`) into an ephemeral SSH channel whose
 * frames are ML-DSA-65 signed by the sender and group-encrypted on private logs.
 */
export function createLogSignalsSshChannel({
  app,
  topic = 'sandbox/ssh',
  targetAuthor = null,
  signal = null,
}) {
  if (!app?.signals || typeof app.signals.send !== 'function' || typeof app.signals.subscribe !== 'function') {
    throw new Error('SIGNALS_UNAVAILABLE: session does not expose app.signals')
  }
  const listeners = new Set()
  const ac = new AbortController()
  const onOuterAbort = () => ac.abort()
  signal?.addEventListener('abort', onOuterAbort, { once: true })

  let started = false
  const ensureSubscribed = () => {
    if (started) return
    started = true
    void (async () => {
      try {
        for await (const sig of app.signals.subscribe({ topics: [topic], signal: ac.signal })) {
          const frame = {
            data: sig.payload,
            authorId: sig.authorId ?? sig.from ?? null,
            sentAtMs: sig.sentAtMs ?? Date.now(),
          }
          for (const fn of [...listeners]) {
            try { await fn(frame) } catch {}
          }
        }
      } catch {
        // Subscription ended on abort or close
      }
    })()
  }

  return {
    async send(data, { to = null } = {}) {
      const recipient = to ?? targetAuthor ?? null
      return app.signals.send(topic, data, {
        ...(recipient ? { to: recipient } : {}),
        signal: ac.signal,
      })
    },
    onFrame(fn) {
      listeners.add(fn)
      ensureSubscribed()
      return () => { listeners.delete(fn) }
    },
    close() {
      ac.abort()
      listeners.clear()
      signal?.removeEventListener('abort', onOuterAbort)
    },
  }
}

/**
 * Bridge an OpenSSH `ProxyCommand` duplex pair (`stdin`/`stdout`) onto a Chronolog ephemeral
 * channel (`channel.send(...)` / `channel.onFrame(...)`), so stock OpenSSH runs natively over
 * Chronolog P2P/relayed ML-DSA-65 signed ephemeral channels!
 */
export function bridgeStreamToEphemeralChannel({ channel, sessionId = 'ssh-1', stdin, stdout, to = null }) {
  let closed = false
  let resolveDone
  const done = new Promise(r => { resolveDone = r })

  const finish = () => {
    if (closed) return
    closed = true
    unsub?.()
    resolveDone?.({ closed: true })
  }

  const unsub = channel.onFrame(frame => {
    const msg = frame?.data
    if (!msg || typeof msg !== 'object' || msg.sessionId !== sessionId) return
    if (msg.kind === 'ssh-s2c' && typeof msg.b64 === 'string') {
      stdout.write(Buffer.from(msg.b64, 'base64'))
    } else if (msg.kind === 'ssh-close') {
      stdout.end?.()
      finish()
    }
  })

  stdin.on('data', chunk => {
    if (closed) return
    void channel.send(
      {
        kind: 'ssh-c2s',
        sessionId,
        b64: Buffer.from(chunk).toString('base64'),
      },
      to ? { to } : undefined,
    )
  })
  stdin.on('end', () => {
    if (closed) return
    void channel.send({ kind: 'ssh-close', sessionId }, to ? { to } : undefined)
    finish()
  })

  return {
    done,
    close() {
      finish()
    },
  }
}

/**
 * Server-side complement: attach a `TendrilSshServer` directly to a Chronolog ephemeral channel
 * so remote peers can `ssh <slug>.tendril` over Chronolog PQ-encrypted ephemera, authorized by
 * Chronolog `$admission` (`authorizeAuthor(authorId)`).
 */
export function attachSshServerToEphemeralChannel({ sshServer, channel, authorizeAuthor = null }) {
  const sessions = new Map() // sessionId -> virtual duplex socket

  const createVirtualSocket = (sessionId, peerAuthor = null) => {
    const handlers = new Map()
    const sock = {
      destroyed: false,
      chronologActor: peerAuthor,
      on(ev, fn) {
        let list = handlers.get(ev)
        if (!list) { list = []; handlers.set(ev, list) }
        list.push(fn)
        return sock
      },
      emit(ev, ...args) {
        for (const fn of handlers.get(ev) ?? []) fn(...args)
      },
      write(chunk) {
        if (sock.destroyed) return false
        void channel.send(
          {
            kind: 'ssh-s2c',
            sessionId,
            b64: Buffer.from(chunk).toString('base64'),
          },
          peerAuthor ? { to: peerAuthor } : undefined,
        )
        return true
      },
      destroy() {
        if (sock.destroyed) return
        sock.destroyed = true
        void channel.send(
          { kind: 'ssh-close', sessionId },
          peerAuthor ? { to: peerAuthor } : undefined,
        )
        sessions.delete(sessionId)
        sock.emit('close')
      },
    }
    return sock
  }

  const unsub = channel.onFrame(async frame => {
    const msg = frame?.data
    const peerAuthor = frame?.authorId ?? null
    if (!msg || typeof msg !== 'object' || !msg.sessionId) return
    if (msg.kind === 'ssh-c2s' && typeof msg.b64 === 'string') {
      let sock = sessions.get(msg.sessionId)
      if (!sock) {
        if (authorizeAuthor) {
          const allowed = Boolean(await authorizeAuthor(peerAuthor))
          if (!allowed) {
            void channel.send(
              { kind: 'ssh-close', sessionId: msg.sessionId, reason: 'ADMISSION_DENIED' },
              peerAuthor ? { to: peerAuthor } : undefined,
            )
            return
          }
        }
        sock = createVirtualSocket(msg.sessionId, peerAuthor)
        sessions.set(msg.sessionId, sock)
        sshServer.handleStream(sock)
      } else if (sock.chronologActor && peerAuthor && sock.chronologActor !== peerAuthor) {
        return // Reject session hijacking from another ML-DSA-65 identity
      }
      sock.emit('data', Buffer.from(msg.b64, 'base64'))
    } else if (msg.kind === 'ssh-close') {
      const sock = sessions.get(msg.sessionId)
      if (sock && (!sock.chronologActor || !peerAuthor || sock.chronologActor === peerAuthor)) {
        sock.destroy()
      }
    }
  })

  return {
    close() {
      unsub?.()
      for (const s of [...sessions.values()]) s.destroy()
      sessions.clear()
    },
  }
}
