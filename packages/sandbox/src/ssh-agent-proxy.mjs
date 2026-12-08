//! Policy-Filtered `SSH_AUTH_SOCK` Agent Proxy (RFC `draft-miller-ssh-agent`) over `virtio-vsock` (CID 2 port 2022).
//!
//! Private Ed25519 keys stay strictly on the host (NEVER enter rewindable Linux VM RAM or CAS snapshots!).
//! Every `SSH_AGENTC_REQUEST_IDENTITIES` and `SSH_AGENTC_SIGN_REQUEST` is evaluated against an explicit
//! host policy (per-key allowlist, per-host/per-repo approval hook, or Chronolog `$admission` check).

import crypto from 'node:crypto'

const SSH_AGENT_FAILURE = 5
const SSH_AGENTC_REQUEST_IDENTITIES = 11
const SSH_AGENT_IDENTITIES_ANSWER = 12
const SSH_AGENTC_SIGN_REQUEST = 13
const SSH_AGENT_SIGN_RESPONSE = 14

function writeSshString(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  const out = Buffer.allocUnsafe(4 + b.length)
  out.writeUInt32BE(b.length, 0)
  b.copy(out, 4)
  return out
}

function readSshString(buf, off) {
  if (off + 4 > buf.length) throw new Error('SSH_TRUNCATED_STRING_LEN')
  const len = buf.readUInt32BE(off)
  const end = off + 4 + len
  if (end > buf.length) throw new Error('SSH_TRUNCATED_STRING_BODY')
  return { value: buf.subarray(off + 4, end), nextOff: end }
}

function frameAgentMessage(type, payload = Buffer.alloc(0)) {
  const out = Buffer.allocUnsafe(5 + payload.length)
  out.writeUInt32BE(1 + payload.length, 0)
  out[4] = type
  payload.copy(out, 5)
  return out
}

/** Encode a Node Ed25519 `KeyObject` public key into OpenSSH `ssh-ed25519` wire blob format. */
export function encodeOpenSshEd25519PublicKey(publicKey) {
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  // Ed25519 SPKI DER is always 44 bytes: 12-byte ASN.1 prefix + 32-byte raw public key
  const raw32 = spki.subarray(spki.length - 32)
  return Buffer.concat([writeSshString('ssh-ed25519'), writeSshString(raw32)])
}

export class FilteredSshAgentProxy {
  /**
   * @param {object} opts
   * @param {Array<{ id: string, comment?: string, privateKey: crypto.KeyObject, publicKey?: crypto.KeyObject, allowed?: boolean }>} opts.keys
   * @param {(req: { keyId: string, comment: string, data: Buffer, flags: number }) => boolean | Promise<boolean>} [opts.authorizeSign]
   */
  constructor({ keys = [], authorizeSign = null } = {}) {
    this._keys = []
    this._authorizeSign = authorizeSign
    this.auditLog = []
    for (const k of keys) this.addKey(k)
  }

  addKey({ id, comment = id, privateKey, publicKey = null, allowed = true }) {
    const pub = publicKey ?? crypto.createPublicKey(privateKey)
    const blob = encodeOpenSshEd25519PublicKey(pub)
    this._keys.push({ id, comment, privateKey, publicKey: pub, blob, allowed })
  }

  /** Attach to a `VsockStream` or `net.Socket` speaking the OpenSSH agent wire protocol. */
  handleStream(stream) {
    let rx = Buffer.alloc(0)
    let queue = Promise.resolve()

    const processFrame = async frame => {
      if (frame.length === 0) return
      const msgType = frame[0]
      const body = frame.subarray(1)

      if (msgType === SSH_AGENTC_REQUEST_IDENTITIES) {
        const visible = this._keys.filter(k => k.allowed)
        const parts = [Buffer.alloc(4)]
        parts[0].writeUInt32BE(visible.length, 0)
        for (const k of visible) {
          parts.push(writeSshString(k.blob), writeSshString(k.comment))
        }
        stream.write(frameAgentMessage(SSH_AGENT_IDENTITIES_ANSWER, Buffer.concat(parts)))
        return
      }

      if (msgType === SSH_AGENTC_SIGN_REQUEST) {
        try {
          const { value: keyBlob, nextOff: o1 } = readSshString(body, 0)
          const { value: data, nextOff: o2 } = readSshString(body, o1)
          const flags = o2 + 4 <= body.length ? body.readUInt32BE(o2) : 0
          const match = this._keys.find(k => k.allowed && k.blob.equals(keyBlob))
          if (!match) {
            this.auditLog.push({ op: 'sign', allowed: false, reason: 'key_not_allowed' })
            stream.write(frameAgentMessage(SSH_AGENT_FAILURE))
            return
          }
          if (this._authorizeSign) {
            const ok = await this._authorizeSign({ keyId: match.id, comment: match.comment, data, flags })
            if (!ok) {
              this.auditLog.push({ op: 'sign', keyId: match.id, allowed: false, reason: 'policy_denied' })
              stream.write(frameAgentMessage(SSH_AGENT_FAILURE))
              return
            }
          }
          const rawSig = crypto.sign(null, data, match.privateKey)
          const sigBlob = Buffer.concat([writeSshString('ssh-ed25519'), writeSshString(rawSig)])
          this.auditLog.push({ op: 'sign', keyId: match.id, allowed: true, dataBytes: data.length })
          stream.write(frameAgentMessage(SSH_AGENT_SIGN_RESPONSE, writeSshString(sigBlob)))
        } catch {
          stream.write(frameAgentMessage(SSH_AGENT_FAILURE))
        }
        return
      }

      stream.write(frameAgentMessage(SSH_AGENT_FAILURE))
    }

    stream.on('data', chunk => {
      rx = Buffer.concat([rx, Buffer.from(chunk)])
      while (rx.length >= 4) {
        const len = rx.readUInt32BE(0)
        if (len > 256 * 1024) { stream.close?.(); stream.destroy?.(); return }
        if (rx.length < 4 + len) break
        const frame = rx.subarray(4, 4 + len)
        rx = rx.subarray(4 + len)
        queue = queue.then(() => processFrame(frame))
      }
    })
  }
}
