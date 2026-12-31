// SPDX-License-Identifier: MIT
// Browser/Worker/Node safe (zero `node:*` imports).
// Programmatic terminal screen/scrollback capture and structured wait conditions for agents
// interacting with Chronolog OS `proc-tree` jobs (no fragile screen-scraping required).

import { processLiveStatus } from './proc-coprocessor.ts'
import { followOutput } from './run-output.ts'
import type { ProcRecord } from './shapes.ts'
import { scanTerminalProtocols, type ProgramResumeHint, type ProgramStatusSummary } from './terminal-protocols.ts'

export interface TerminalCaptureOptions {
  /** Maximum trailing lines to include (default 120, max 2000). */
  readonly lines?: number
  /** Preserve raw ANSI escape codes instead of stripping them (default false). */
  readonly ansi?: boolean
}

export interface TerminalCapture {
  readonly pid: string | null
  readonly argv: readonly string[]
  readonly liveState: string
  readonly exitCode: number | null
  readonly step: number | null
  readonly programStatus: ProgramStatusSummary
  readonly resumeHint: ProgramResumeHint | null
  readonly text: string
  readonly totalLines: number
  readonly truncated: boolean
}

export interface TerminalWaitCondition {
  /** Wait until process exits, enters a status state (`blocked`, `done`, `error`, `idle`), or matches a pattern. */
  readonly until?: 'exit' | 'blocked' | 'done' | 'error' | 'idle' | 'any-attention'
  /** Optional substring or regex pattern to match against stripped terminal text. */
  readonly pattern?: string
}

const ANSI_CLEAN_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/gu

/** Strip ANSI CSI/OSC/ESC sequences and normalize CRLF to LF for clean agent consumption. */
export function stripTerminalEscapes(raw: string): string {
  return String(raw ?? '')
    .replace(ANSI_CLEAN_RE, '')
    .replace(/\r\n/gu, '\n')
    .replace(/\r/gu, '\n')
}

/**
 * Capture clean terminal text, live `chronolog/proc-tree` execution state, `OSC 7501` program
 * status, and `OSC 7577` resume hint from a `ProcRecord` (or raw text buffer).
 */
export function captureProcessOutput(
  proc: ProcRecord | null | undefined,
  options: TerminalCaptureOptions & { readonly extraText?: string } = {},
): TerminalCapture {
  const maxLines = Math.max(1, Math.min(2000, Math.trunc(options.lines ?? 120)))
  const raw = options.extraText !== undefined
    ? options.extraText
    : (proc ? followOutput(null, proc).text : '')
  const { status: programStatus, resume: resumeHint } = scanTerminalProtocols(raw)
  const live = processLiveStatus(proc)
  const rendered = options.ansi ? raw : stripTerminalEscapes(raw)
  const split = rendered.length ? rendered.split('\n') : []
  const totalLines = split.length
  const truncated = totalLines > maxLines
  const text = truncated ? split.slice(totalLines - maxLines).join('\n') : rendered

  // Reflect process termination in OSC 7501 lifetime if the process already exited
  const exited = live.state === 'exited' || live.state === 'killed'
  const effectiveRecords = exited
    ? programStatus.records.filter(r => r.state !== 'working' && r.state !== 'blocked')
    : programStatus.records
  const effectiveStatus: ProgramStatusSummary = exited
    ? {
        state: effectiveRecords[0]?.state ?? null,
        primary: effectiveRecords[0] ?? null,
        records: effectiveRecords,
      }
    : programStatus

  const procExit = proc && typeof (proc as { exitCode?: unknown }).exitCode === 'number'
    ? (proc as { exitCode: number }).exitCode
    : null

  return {
    pid: typeof proc?.pid === 'string' ? proc.pid : null,
    argv: Array.isArray(proc?.argv) ? proc.argv.map(String) : [],
    liveState: live.state,
    exitCode: procExit,
    step: live.step ?? null,
    programStatus: effectiveStatus,
    resumeHint,
    text,
    totalLines,
    truncated,
  }
}

/**
 * Evaluate whether a captured terminal state satisfies a `tendril os wait` condition.
 */
export function matchesWaitCondition(
  capture: TerminalCapture,
  condition: TerminalWaitCondition = {},
): { readonly matched: boolean; readonly reason: string | null } {
  const until = condition.until ?? 'exit'
  const exited = capture.liveState === 'exited' || capture.liveState === 'killed' || capture.liveState === 'missing'

  if (condition.pattern) {
    try {
      const re = new RegExp(condition.pattern, 'u')
      if (re.test(capture.text)) return { matched: true, reason: `pattern:${condition.pattern}` }
    } catch {
      if (capture.text.includes(condition.pattern)) return { matched: true, reason: `pattern:${condition.pattern}` }
    }
  }

  if (until === 'exit') {
    return exited ? { matched: true, reason: `process:${capture.liveState}` } : { matched: false, reason: null }
  }
  if (until === 'any-attention') {
    if (capture.programStatus.state === 'blocked' || capture.programStatus.state === 'error' || capture.programStatus.state === 'done') {
      return { matched: true, reason: `osc7501:${capture.programStatus.state}` }
    }
    if (capture.liveState === 'waiting-http' || capture.liveState === 'waiting-writer' || capture.liveState === 'waiting-input') {
      return { matched: true, reason: `process:${capture.liveState}` }
    }
    if (exited) return { matched: true, reason: `process:${capture.liveState}` }
    return { matched: false, reason: null }
  }
  if (capture.programStatus.state === until) {
    return { matched: true, reason: `osc7501:${until}` }
  }
  if (until === 'blocked' && (capture.liveState === 'waiting-http' || capture.liveState === 'waiting-writer' || capture.liveState === 'waiting-input')) {
    return { matched: true, reason: `process:${capture.liveState}` }
  }
  if (exited) {
    return { matched: true, reason: `process:${capture.liveState}` }
  }
  return { matched: false, reason: null }
}
