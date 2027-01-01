// SPDX-License-Identifier: MIT
// Browser/Worker/Node safe (zero `node:*` imports).
// Implements the open terminal agentic protocols:
//   - Program Status Protocol (OSC 7501): structured live program & agent states
//     (`idle`, `working`, `done`, `blocked` with `kind=permission|question|auth`, `error`, `clear`),
//     hierarchical `id` paths (`build/test`), base64 UTF-8 `msg`/`title`, feature probe (`?`),
//     and lifetime cleanup on `OSC 133;A` (shell prompt) or process exit.
//   - Program Resume Protocol (OSC 7577): opt-in trust-gated resume command hints across disconnects
//     or restarts (`argv`, `cwd`, `pid`, `time`, `token`).
//   - Shell Integration Prompt Markers (OSC 133;A/B/C/D).

export type ProgramStatusState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear'
export type ProgramBlockedKind = 'permission' | 'question' | 'auth'

export interface ProgramStatusRecord {
  /** Hierarchical record id (`""` for root record, `"build/test"` for nested). */
  readonly id: string
  readonly state: Exclude<ProgramStatusState, 'clear'>
  readonly kind?: ProgramBlockedKind
  readonly progress?: number
  readonly app?: string
  readonly title?: string
  readonly msg?: string
}

export interface ProgramStatusReport {
  readonly kind: 'report' | 'probe'
  readonly id: string
  readonly state?: ProgramStatusState
  readonly blockedKind?: ProgramBlockedKind
  readonly progress?: number
  readonly app?: string
  readonly title?: string
  readonly msg?: string
}

export interface ProgramResumeHint {
  readonly argv: readonly string[]
  readonly cwd?: string
  readonly pid?: number
  readonly time?: number
  readonly token?: string
}

export type ShellPromptEvent = 'prompt-start' | 'command-start' | 'command-executed' | 'command-finished'

export interface ProgramStatusSummary {
  /** Highest-priority active state across root and child records. */
  readonly state: Exclude<ProgramStatusState, 'clear'> | null
  /** The highest-priority record driving `state`. */
  readonly primary: ProgramStatusRecord | null
  /** All live records sorted deterministically (root first, then lexicographical). */
  readonly records: readonly ProgramStatusRecord[]
}

const MAX_REPORT_BYTES = 4096
const MAX_TITLE_BYTES = 256
const MAX_MSG_BYTES = 512
const MAX_ARGS = 64
const MAX_ARG_BYTES = 1024
const MAX_RECORDS = 64
const MAX_ID_SEGMENTS = 8
const ID_SEGMENT_RE = /^[A-Za-z0-9_.+-]{1,32}$/u
const KEY_RE = /^[a-z]+$/u
const VALUE_RE = /^[A-Za-z0-9_.,+/=-]*$/u
const APP_RE = /^[A-Za-z0-9_./+-]{1,64}$/u
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u

const VALID_STATES = new Set<ProgramStatusState>(['idle', 'working', 'done', 'blocked', 'error', 'clear'])
const VALID_KINDS = new Set<ProgramBlockedKind>(['permission', 'question', 'auth'])

const STATE_PRIORITY: Readonly<Record<Exclude<ProgramStatusState, 'clear'>, number>> = {
  blocked: 5,
  error: 4,
  working: 3,
  done: 2,
  idle: 1,
}

const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function decodeBase64Utf8(encoded: string, maxBytes = 1024): string | null {
  if (!encoded || encoded.length > Math.ceil(maxBytes / 3) * 4 + 4) return null
  const normalized = encoded.replace(/-/gu, '+').replace(/_/gu, '/')
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(normalized)) return null
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  try {
    const bin = atob(padded)
    if (bin.length > maxBytes) return null
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const decoded = UTF8_DECODER.decode(bytes)
    if (CONTROL_CHAR_RE.test(decoded)) return null
    return decoded
  } catch {
    return null
  }
}

/** `text` on one line, without control characters, and cut between two characters to what a reader takes. */
function oneLine(text: string, maxBytes: number): string {
  let out = ''
  let bytes = 0
  for (const char of text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replace(/\s+/gu, ' ').trim()) {
    bytes += UTF8_ENCODER.encode(char).length
    if (bytes > maxBytes) break
    out += char
  }
  return out
}

function encodeBase64Utf8(text: string): string {
  const bytes = UTF8_ENCODER.encode(text)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin).replace(/=+$/u, '')
}

function isValidRecordId(id: string): boolean {
  if (!id) return true
  const segments = id.split('/')
  if (segments.length > MAX_ID_SEGMENTS) return false
  return segments.every(seg => seg !== '.' && seg !== '..' && ID_SEGMENT_RE.test(seg))
}

/**
 * Parse the payload of an `OSC 7501 ; <data> ST` sequence per the Program Status Protocol spec.
 * Returns `null` when malformed, oversized, containing invalid base64 or control characters,
 * or carrying an unrecognized `state` or malformed `id`.
 */
export function parseOsc7501(data: string): ProgramStatusReport | null {
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_REPORT_BYTES) return null
  const trimmed = data.trim()
  if (trimmed === '?') return { kind: 'probe', id: '' }

  const pairs = new Map<string, string>()
  for (const rawPair of trimmed.split(':')) {
    const eq = rawPair.indexOf('=')
    if (eq <= 0) continue
    const key = rawPair.slice(0, eq).trim()
    const value = rawPair.slice(eq + 1).trim()
    if (!KEY_RE.test(key)) continue
    if (!VALUE_RE.test(value)) {
      if (key === 'msg' || key === 'title' || key === 'id' || key === 'state') return null
      continue
    }
    pairs.set(key, value)
  }

  const rawState = pairs.get('state')
  if (!rawState || !VALID_STATES.has(rawState as ProgramStatusState)) return null
  const state = rawState as ProgramStatusState

  const id = pairs.get('id') ?? ''
  if (!isValidRecordId(id)) return null

  let title: string | undefined
  if (pairs.has('title')) {
    const decoded = decodeBase64Utf8(pairs.get('title') ?? '', MAX_TITLE_BYTES)
    if (decoded === null) return null
    title = decoded
  }

  let msg: string | undefined
  if (pairs.has('msg')) {
    const decoded = decodeBase64Utf8(pairs.get('msg') ?? '', MAX_MSG_BYTES)
    if (decoded === null) return null
    msg = decoded
  }

  let blockedKind: ProgramBlockedKind | undefined
  if (state === 'blocked') {
    const rawKind = pairs.get('kind')
    if (rawKind && VALID_KINDS.has(rawKind as ProgramBlockedKind)) {
      blockedKind = rawKind as ProgramBlockedKind
    }
  }

  let progress: number | undefined
  if (state === 'working' || state === 'blocked') {
    const rawProgress = pairs.get('progress')
    if (rawProgress !== undefined && /^\d{1,3}$/u.test(rawProgress)) {
      const n = Number(rawProgress)
      if (n >= 0 && n <= 100) progress = n
    }
  }

  const rawApp = pairs.get('app')
  const app = rawApp && APP_RE.test(rawApp) ? rawApp : undefined

  return {
    kind: 'report',
    id,
    state,
    ...(blockedKind ? { blockedKind } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(app ? { app } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(msg !== undefined ? { msg } : {}),
  }
}

/**
 * Encode an `OSC 7501` escape sequence for emission to a terminal (e.g. Rex, Ghostty, Chronolog Desktop).
 */
export function formatOsc7501(options: {
  readonly state: ProgramStatusState
  readonly id?: string
  readonly kind?: ProgramBlockedKind
  readonly progress?: number
  readonly app?: string
  readonly title?: string
  readonly msg?: string
}): string {
  const parts: string[] = [`state=${options.state}`]
  if (options.id && isValidRecordId(options.id)) parts.push(`id=${options.id}`)
  if (options.state === 'blocked' && options.kind && VALID_KINDS.has(options.kind)) {
    parts.push(`kind=${options.kind}`)
  }
  if ((options.state === 'working' || options.state === 'blocked') && typeof options.progress === 'number' && Number.isFinite(options.progress)) {
    parts.push(`progress=${Math.max(0, Math.min(100, Math.round(options.progress)))}`)
  }
  if (options.app && APP_RE.test(options.app)) parts.push(`app=${options.app}`)
  const title = oneLine(options.title ?? '', MAX_TITLE_BYTES)
  if (title) parts.push(`title=${encodeBase64Utf8(title)}`)
  const msg = oneLine(options.msg ?? '', MAX_MSG_BYTES)
  if (msg) parts.push(`msg=${encodeBase64Utf8(msg)}`)
  return `\x1b]7501;${parts.join(':')}\x1b\\`
}

/**
 * Parse an `OSC 7577 ; <data> ST` Program Resume Protocol report.
 */
export function parseOsc7577(data: string): ProgramResumeHint | null {
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_REPORT_BYTES) return null
  const pairs = new Map<string, string>()
  for (const rawPair of data.trim().split(':')) {
    const eq = rawPair.indexOf('=')
    if (eq <= 0) continue
    const key = rawPair.slice(0, eq).trim()
    const value = rawPair.slice(eq + 1).trim()
    if (!KEY_RE.test(key) || !VALUE_RE.test(value)) continue
    pairs.set(key, value)
  }
  const rawArgv = pairs.get('argv')
  if (!rawArgv) return null
  const encodedArgs = rawArgv.split(',')
  if (encodedArgs.length > MAX_ARGS) return null
  const argv: string[] = []
  for (const piece of encodedArgs) {
    // An argument may be empty; left out, it would make another command
    const decoded = piece === '' ? '' : decodeBase64Utf8(piece, MAX_ARG_BYTES)
    if (decoded === null) return null
    argv.push(decoded)
  }
  if (!argv[0]) return null
  let cwd: string | undefined
  if (pairs.has('cwd')) {
    const decoded = decodeBase64Utf8(pairs.get('cwd') ?? '', MAX_ARG_BYTES)
    if (decoded === null) return null
    cwd = decoded
  }
  const rawPid = pairs.get('pid')
  const pid = rawPid && /^\d{1,10}$/u.test(rawPid) ? Number(rawPid) : undefined
  const rawTime = pairs.get('time')
  const time = rawTime && /^\d{1,16}$/u.test(rawTime) ? Number(rawTime) : undefined
  const token = pairs.get('token')
  return {
    argv,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(time !== undefined ? { time } : {}),
    ...(token ? { token } : {}),
  }
}

/**
 * Encode an `OSC 7577` Program Resume hint sequence. The command and its directory go as they are; what a
 * reader would refuse or read as another command throws `OSC7577_INVALID:<argv|cwd|token|size>`.
 */
export function formatOsc7577(hint: ProgramResumeHint): string {
  const invalid = (what: string) => new Error(`OSC7577_INVALID:${what}`)
  const carries = (text: string) => !CONTROL_CHAR_RE.test(text) && text.isWellFormed() && UTF8_ENCODER.encode(text).length <= MAX_ARG_BYTES
  if (!hint.argv[0] || hint.argv.length > MAX_ARGS || !hint.argv.every(carries)) throw invalid('argv')
  if (hint.cwd && !carries(hint.cwd)) throw invalid('cwd')
  if (hint.token && !VALUE_RE.test(hint.token)) throw invalid('token')
  const parts: string[] = []
  if (hint.pid !== undefined) parts.push(`pid=${Math.trunc(hint.pid)}`)
  if (hint.time !== undefined) parts.push(`time=${Math.trunc(hint.time)}`)
  parts.push(`argv=${hint.argv.map(encodeBase64Utf8).join(',')}`)
  if (hint.cwd) parts.push(`cwd=${encodeBase64Utf8(hint.cwd)}`)
  if (hint.token) parts.push(`token=${hint.token}`)
  const data = parts.join(':')
  if (data.length > MAX_REPORT_BYTES) throw invalid('size')
  return `\x1b]7577;${data}\x1b\\`
}

/**
 * Opt-in trust gate for `OSC 7577` resume commands: whether `argv[0]`, as it stands, is in an
 * explicit allowlist (never auto-executes arbitrary commands). A program on the list by its name is
 * trusted as the one `PATH` finds; `/tmp/nvim` is another program, and only its whole path can list it.
 */
export function isResumeTrusted(
  hint: ProgramResumeHint | null | undefined,
  trustedPrograms: ReadonlySet<string> | readonly string[],
): boolean {
  if (!hint || !Array.isArray(hint.argv) || hint.argv.length === 0) return false
  const bin = hint.argv[0]
  if (typeof bin !== 'string' || !bin) return false
  const allowed = trustedPrograms instanceof Set ? trustedPrograms : new Set(trustedPrograms)
  return allowed.has(bin)
}

/** Parse `OSC 133 ; A|B|C|D` shell prompt integration markers. */
export function parseOsc133(data: string): ShellPromptEvent | null {
  if (typeof data !== 'string' || data.length === 0) return null
  const code = data.split(';')[0]?.trim()
  if (code === 'A') return 'prompt-start'
  if (code === 'B') return 'command-start'
  if (code === 'C') return 'command-executed'
  if (code === 'D') return 'command-finished'
  return null
}

/** What a set of records says together. */
export function summarizeProgramStatus(live: Iterable<ProgramStatusRecord>): ProgramStatusSummary {
  // In the order of the code units, which is the same in every locale; the root record's id is empty
  const records = [...live].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  let primary: ProgramStatusRecord | null = null
  for (const rec of records) {
    if (!primary || STATE_PRIORITY[rec.state] > STATE_PRIORITY[primary.state]) primary = rec
  }
  return { state: primary?.state ?? null, primary, records }
}

/**
 * Stateful per-terminal `OSC 7501` tracker enforcing hierarchical clear, `app` inheritance,
 * bounded record count, and `OSC 133;A` / process-exit lifetime semantics.
 */
export function createProgramStatusTracker() {
  const records = new Map<string, ProgramStatusRecord>()

  function inheritedApp(id: string): string | undefined {
    const parts = id ? id.split('/') : []
    for (let len = parts.length - 1; len >= 0; len--) {
      const parentId = parts.slice(0, len).join('/')
      const parent = records.get(parentId)
      if (parent?.app) return parent.app
    }
    return undefined
  }

  function clearSubtree(id: string): void {
    if (!id) {
      records.clear()
      return
    }
    const prefix = `${id}/`
    for (const key of [...records.keys()]) {
      if (key === id || key.startsWith(prefix)) records.delete(key)
    }
  }

  function applyReport(report: ProgramStatusReport): ProgramStatusSummary {
    if (report.kind !== 'report' || !report.state) return summary()
    if (report.state === 'clear') {
      clearSubtree(report.id)
      return summary()
    }
    if (!records.has(report.id) && records.size >= MAX_RECORDS) {
      const oldest = records.keys().next().value
      if (oldest !== undefined) records.delete(oldest)
    }
    const app = report.app ?? inheritedApp(report.id)
    records.set(report.id, {
      id: report.id,
      state: report.state,
      ...(report.blockedKind ? { kind: report.blockedKind } : {}),
      ...(report.progress !== undefined ? { progress: report.progress } : {}),
      ...(app ? { app } : {}),
      ...(report.title !== undefined ? { title: report.title } : {}),
      ...(report.msg !== undefined ? { msg: report.msg } : {}),
    })
    return summary()
  }

  function applyOsc7501(data: string): { summary: ProgramStatusSummary; probe: boolean; changed: boolean } {
    const parsed = parseOsc7501(data)
    if (!parsed) return { summary: summary(), probe: false, changed: false }
    if (parsed.kind === 'probe') return { summary: summary(), probe: true, changed: false }
    return { summary: applyReport(parsed), probe: false, changed: true }
  }

  /** Lifetime rule: drop `working` and `blocked` (and optionally `idle`) on prompt start or exit; keep `done` & `error`. */
  function onPromptOrExit(options: { readonly dropIdle?: boolean } = {}): ProgramStatusSummary {
    for (const [id, rec] of [...records.entries()]) {
      if (rec.state === 'working' || rec.state === 'blocked' || (options.dropIdle && rec.state === 'idle')) {
        records.delete(id)
      }
    }
    return summary()
  }

  /** User returned to / interacted with the terminal: clear sticky `done` and `error` notices. */
  function acknowledge(): ProgramStatusSummary {
    for (const [id, rec] of [...records.entries()]) {
      if (rec.state === 'done' || rec.state === 'error') records.delete(id)
    }
    return summary()
  }

  function reset(): ProgramStatusSummary {
    records.clear()
    return summary()
  }

  const summary = (): ProgramStatusSummary => summarizeProgramStatus(records.values())

  return {
    applyReport,
    applyOsc7501,
    onPromptOrExit,
    acknowledge,
    reset,
    summary,
  }
}

const OSC_PROTOCOL_RE = /\x1b\](7501|7577|133);([^\x07\x1b]*)(?:\x07|\x1b\\)/gu

/**
 * Scan raw terminal output for `OSC 7501`, `OSC 7577`, and `OSC 133` sequences and compute the
 * resulting program status summary and latest resume hint without needing xterm.js.
 */
export function scanTerminalProtocols(raw: string): {
  readonly status: ProgramStatusSummary
  readonly resume: ProgramResumeHint | null
} {
  const tracker = createProgramStatusTracker()
  let resume: ProgramResumeHint | null = null
  const text = String(raw ?? '')
  OSC_PROTOCOL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = OSC_PROTOCOL_RE.exec(text)) !== null) {
    const code = match[1]
    const body = match[2] ?? ''
    if (code === '7501') {
      tracker.applyOsc7501(body)
    } else if (code === '7577') {
      const hint = parseOsc7577(body)
      if (hint) resume = hint
    } else if (code === '133') {
      if (parseOsc133(body) === 'prompt-start') tracker.onPromptOrExit()
    }
  }
  return { status: tracker.summary(), resume }
}
