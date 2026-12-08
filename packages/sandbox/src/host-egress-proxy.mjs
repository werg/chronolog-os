//! Capability-Gated Host Egress Proxy (`HTTP_PROXY` / `HTTPS_PROXY`) with Wire-Level Secret Injection.
//!
//! - Default-deny outbound egress: checks `allowDomains` / custom `authorizeEgress({ host, port, method })`
//!   (compatible with Chronolog Datalog `$admission` rules like `egress:api.github.com`).
//! - Secret injection on the wire: any header containing `chronolog-secret://<name>` is replaced
//!   by the host proxy with the real secret value BEFORE leaving the host — long-lived API keys
//!   and OAuth tokens NEVER enter rewindable Linux VM RAM or CAS snapshots!

import http from 'node:http'
import net from 'node:net'

const SECRET_TOKEN_RE = /chronolog-secret:\/\/([a-zA-Z0-9._-]+)/g

export class HostEgressProxy {
  /**
   * @param {object} opts
   * @param {string[]} [opts.allowDomains]
   * @param {Record<string, string>} [opts.secrets]
   * @param {(req: { host: string, port: number, method: string, url?: string }) => boolean | Promise<boolean>} [opts.authorizeEgress]
   */
  constructor({ allowDomains = [], secrets = {}, authorizeEgress = null } = {}) {
    this._allowDomains = new Set(allowDomains.map(d => d.toLowerCase()))
    this._secrets = new Map(Object.entries(secrets))
    this._authorizeEgress = authorizeEgress
    this._server = null
    this.port = 0
    this.auditLog = []
  }

  async _isAllowed(reqInfo) {
    const host = String(reqInfo.host || '').toLowerCase()
    let allowed = this._allowDomains.has('*') || this._allowDomains.has(host)
    if (!allowed) {
      for (const d of this._allowDomains) {
        if (d.startsWith('*.') && host.endsWith(d.slice(1))) {
          allowed = true
          break
        }
      }
    }
    if (this._authorizeEgress) {
      allowed = Boolean(await this._authorizeEgress(reqInfo))
    }
    this.auditLog.push({ ...reqInfo, allowed, at: Date.now() })
    return allowed
  }

  _injectSecrets(headers) {
    const out = {}
    let injected = []
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'proxy-connection') continue
      if (typeof v === 'string') {
        out[k] = v.replace(SECRET_TOKEN_RE, (_m, name) => {
          if (this._secrets.has(name)) {
            injected.push(name)
            return this._secrets.get(name)
          }
          return _m
        })
      } else {
        out[k] = v
      }
    }
    return { headers: out, injected }
  }

  async start({ host = '127.0.0.1', port = 0 } = {}) {
    if (this._server) return { host, port: this.port }
    this._server = http.createServer(async (req, res) => {
      try {
        const target = new URL(req.url)
        const portNum = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
        const ok = await this._isAllowed({ host: target.hostname, port: portNum, method: req.method, url: req.url })
        if (!ok) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'EGRESS_DENIED', host: target.hostname, port: portNum }))
          return
        }
        const { headers } = this._injectSecrets(req.headers)
        headers.host = target.host
        const up = http.request(
          {
            hostname: target.hostname,
            port: portNum,
            path: `${target.pathname}${target.search}`,
            method: req.method,
            headers,
          },
          upRes => {
            res.writeHead(upRes.statusCode || 502, upRes.headers)
            upRes.pipe(res)
          },
        )
        up.on('error', err => {
          if (!res.headersSent) res.writeHead(502)
          res.end(`UPSTREAM_ERROR: ${err.message}`)
        })
        req.pipe(up)
      } catch (err) {
        res.writeHead(400)
        res.end(`BAD_PROXY_REQUEST: ${err.message}`)
      }
    })

    this._server.on('connect', async (req, clientSock, head) => {
      const [hostname, portStr] = String(req.url || '').split(':')
      const portNum = Number(portStr || 443)
      const ok = await this._isAllowed({ host: hostname, port: portNum, method: 'CONNECT' })
      if (!ok) {
        clientSock.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        clientSock.destroy()
        return
      }
      const upstream = net.connect(portNum, hostname, () => {
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head?.length) upstream.write(head)
        upstream.pipe(clientSock)
        clientSock.pipe(upstream)
      })
      upstream.on('error', () => {
        try { clientSock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch {}
        clientSock.destroy()
      })
      clientSock.on('error', () => upstream.destroy())
    })

    await new Promise(resolve => {
      this._server.listen(port, host, () => {
        this.port = this._server.address().port
        resolve()
      })
    })
    return { host, port: this.port }
  }

  async close() {
    if (!this._server) return
    const srv = this._server
    this._server = null
    await new Promise(r => srv.close(r))
  }
}
