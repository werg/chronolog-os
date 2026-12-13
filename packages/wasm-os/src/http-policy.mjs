// SPDX-License-Identifier: MIT
// Portable: runs unchanged in a browser tab, a Worker and Node. The owner's own
// approval decides whether a request leaves; this module only checks its shape.
import { canonicalJson } from '@chronolog/peer-session/browser'

export const HTTP_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
export const validId = id => typeof id === 'string' && idPattern.test(id) && !Object.hasOwn(Object.prototype, id)
const fields = ['format', 'id', 'url', 'secret']
const v2Fields = [...fields, 'method', 'body', 'bodyRef']
export const casRefPattern = /^cas:sha256-[0-9a-f]{64}$/u
const encoder = new TextEncoder()
const withinBytes = (value, max) => {
  try { return encoder.encode(canonicalJson(value, { maxBytes: max })).length <= max } catch { return false }
}

/**
 * The lower-cased `https://host[:port]` prefix of a request URL: the origin a
 * person approves. `chronolog/proc-tree` derives the same string to check the
 * `origin` a receipt records.
 */
export function httpRequestOrigin(url) {
  const m = typeof url === 'string' ? /^https:\/\/([^/?#\\]+)/u.exec(url) : null
  return m ? 'https://' + m[1].toLowerCase() : null
}

/**
 * Check a `chronolog-http/v1` or `/v2` request. Only `https:` without user
 * information, and only when the URL parser agrees with the displayed origin,
 * so the origin a person approves is the one the request reaches.
 * http: stays refused: a page served over https cannot fetch it directly, and a
 * plaintext response is not worth recording as an observation for every replica.
 */
export function checkHttpRequest(payload) {
  const v1 = payload?.format === 'chronolog-http/v1'
  const method = v1 ? 'GET' : payload?.method
  if ((!v1 && payload?.format !== 'chronolog-http/v2') || !validId(payload.id) ||
      typeof payload.url !== 'string' || payload.url.length > 4096 || /[\s\\#\u0000-\u001f]/u.test(payload.url) ||
      !HTTP_METHODS.includes(method) || Object.keys(payload).some(k => !(v1 ? fields : v2Fields).includes(k)) ||
      (payload.secret !== undefined && (typeof payload.secret !== 'string' ||
        !payload.secret.startsWith('secret:') || !validId(payload.secret.slice(7)))) ||
      (payload.bodyRef !== undefined && (typeof payload.bodyRef !== 'string' || !casRefPattern.test(payload.bodyRef))) ||
      (Object.hasOwn(payload, 'body') && payload.bodyRef !== undefined) ||
      (method === 'GET' && ('body' in payload || 'bodyRef' in payload)) || !withinBytes(payload, 8192)) throw new Error('HTTP_INVALID')
  let url
  try { url = new URL(payload.url) } catch { throw new Error('HTTP_INVALID') }
  const origin = httpRequestOrigin(payload.url)
  if (url.protocol !== 'https:' || url.username || url.password || url.origin !== origin) throw new Error('HTTP_INVALID')
  return { url, method, origin }
}

// Only explicit leaf selections. Never copy an entire object when a formerly
// scalar field grows nested data. Paths are $.field.subfield or bare field names.
function projectFields(raw, paths) {
  const root = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  const out = Object.create(null)
  for (const path of paths) {
    if (typeof path !== 'string' || !/^(?:\$\.)?[a-zA-Z_][a-zA-Z0-9_-]*(?:\.[a-zA-Z_][a-zA-Z0-9_-]*)*$/u.test(path)) {
      throw new Error('HTTP_PROJECTION_INVALID')
    }
    const parts = path.replace(/^\$\./u, '').split('.')
    let value = root
    for (const key of parts) {
      if (Object.hasOwn(Object.prototype, key) || !value || !Object.hasOwn(value, key)) throw new Error('HTTP_PROJECTION_INVALID')
      value = value[key]
    }
    if (value !== null && typeof value === 'object') throw new Error('HTTP_PROJECTION_INVALID')
    let dest = out
    for (const key of parts.slice(0, -1)) dest = dest[key] ??= Object.create(null)
    dest[parts.at(-1)] = value
  }
  return encoder.encode(canonicalJson(out))
}

function contains(haystack, needle) {
  const bytes = encoder.encode(needle)
  outer: for (let i = 0; i + bytes.length <= haystack.length; i++) {
    for (let j = 0; j < bytes.length; j++) if (haystack[i + j] !== bytes[j]) continue outer
    return true
  }
  return false
}

/**
 * Resolve a symbolic `secret:<name>` handle the owner's device holds. The
 * token goes only to the bound host, and only the projected fields enter the
 * recorded receipt, never the token.
 */
export async function credentialHeaders(binding, hostname, signal) {
  const header = binding?.header?.toLowerCase() ?? 'authorization'
  if (binding?.hostname !== hostname || !['authorization', 'x-api-key'].includes(header) ||
      !(typeof binding.project === 'function' || (Array.isArray(binding.fields) && binding.fields.length))) {
    throw new Error('HTTP_HANDLE_DENIED')
  }
  let token
  try {
    const current = await binding.resolve({ signal })
    token = typeof current === 'string' ? current
      : Number.isFinite(current.expiresAtMs) && current.expiresAtMs > Date.now() + 30000
        ? current.accessToken : (await binding.refresh({ signal })).accessToken
  } catch { throw new Error('HTTP_HANDLE_DENIED') }
  if (typeof token !== 'string' || !/^[!-~]+$/u.test(token)) throw new Error('HTTP_HANDLE_DENIED')
  const headers = new Headers({ [header]: header === 'authorization' ? 'Bearer ' + token : token })
  return {
    headers,
    async project(raw, status) {
      try {
        const projected = binding.project ? await binding.project(raw, status) : projectFields(raw, binding.fields)
        const bytes = typeof projected === 'string' ? encoder.encode(projected) : new Uint8Array(projected)
        if (contains(bytes, token) || contains(bytes, JSON.stringify(token).slice(1, -1))) throw new Error()
        return bytes
      } catch { throw new Error('HTTP_PROJECTION_DENIED') }
    },
  }
}
