//! OpenSSH `ProxyCommand` Transport Bridge (`tendril ssh-proxy %h`).
//!
//! Splices `stdin`/`stdout` (standard OpenSSH `ProxyCommand` FD interface) onto:
//! - A local TCP or Unix-domain socket (`TendrilSshServer`), OR
//! - A Chronolog self-sovereign `ephemeral-shared` channel (enabling `ssh`, `scp`, `sftp`, `rsync`,
//!   and VS Code Remote-SSH over P2P WebRTC / WebSocket relays with zero custom SSH client!).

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
 * Bridge an OpenSSH `ProxyCommand` duplex pair (`stdin`/`stdout`) onto a Chronolog `ephemeral-shared`
 * channel (`channel.send({ kind: 'ssh-bytes', b64 })` / `channel.onFrame(...)`), so stock OpenSSH
 * runs natively over Chronolog P2P/relayed ephemeral channels!
 */
export function bridgeStreamToEphemeralChannel({ channel, sessionId = 'ssh-1', stdin, stdout }) {
  const unsub = channel.onFrame(frame => {
    const msg = frame?.data
    if (!msg || typeof msg !== 'object' || msg.sessionId !== sessionId) return
    if (msg.kind === 'ssh-s2c' && typeof msg.b64 === 'string') {
      stdout.write(Buffer.from(msg.b64, 'base64'))
    } else if (msg.kind === 'ssh-close') {
      stdout.end?.()
    }
  })

  stdin.on('data', chunk => {
    void channel.send({
      kind: 'ssh-c2s',
      sessionId,
      b64: Buffer.from(chunk).toString('base64'),
    })
  })
  stdin.on('end', () => {
    void channel.send({ kind: 'ssh-close', sessionId })
  })

  return {
    close() {
      unsub?.()
    },
  }
}

/**
 * Server-side complement: attach a `TendrilSshServer` directly to a Chronolog `ephemeral-shared`
 * channel so remote peers can `ssh -o ProxyCommand="tendril ssh-proxy %h"` over Chronolog ephemera!
 */
export function attachSshServerToEphemeralChannel({ sshServer, channel }) {
  const { PassThrough } = net.Socket ? { PassThrough: null } : { PassThrough: null }
  void PassThrough
  const sessions = new Map() // sessionId -> virtual duplex socket

  const createVirtualSocket = sessionId => {
    const handlers = new Map()
    const sock = {
      destroyed: false,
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
        void channel.send({
          kind: 'ssh-s2c',
          sessionId,
          b64: Buffer.from(chunk).toString('base64'),
        })
        return true
      },
      destroy() {
        if (sock.destroyed) return
        sock.destroyed = true
        void channel.send({ kind: 'ssh-close', sessionId })
        sessions.delete(sessionId)
        sock.emit('close')
      },
    }
    return sock
  }

  const unsub = channel.onFrame(frame => {
    const msg = frame?.data
    if (!msg || typeof msg !== 'object' || !msg.sessionId) return
    if (msg.kind === 'ssh-c2s' && typeof msg.b64 === 'string') {
      let sock = sessions.get(msg.sessionId)
      if (!sock) {
        sock = createVirtualSocket(msg.sessionId)
        sessions.set(msg.sessionId, sock)
        sshServer.handleStream(sock)
      }
      sock.emit('data', Buffer.from(msg.b64, 'base64'))
    } else if (msg.kind === 'ssh-close') {
      const sock = sessions.get(msg.sessionId)
      if (sock) sock.destroy()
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
