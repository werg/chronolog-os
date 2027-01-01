// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createProgramStatusTracker,
  formatOsc7501,
  formatOsc7577,
  isResumeTrusted,
  parseOsc133,
  parseOsc7501,
  parseOsc7577,
  scanTerminalProtocols,
} from '../packages/wasm-os/src/terminal-protocols.ts'
import { captureProcessOutput, matchesWaitCondition, stripTerminalEscapes } from '../packages/wasm-os/src/terminal-capture.ts'
import type { ProcRecord } from '../packages/wasm-os/src/shapes.ts'

describe('OSC 7501 Program Status & OSC 7577 Program Resume protocols', () => {
  it('parses and formats OSC 7501 reports including base64 msg/title and probe', () => {
    assert.deepEqual(parseOsc7501('?'), { kind: 'probe', id: '' })

    const seq = formatOsc7501({
      state: 'blocked',
      kind: 'permission',
      app: 'terraform',
      progress: 40,
      title: 'Deploy staging',
      msg: 'Apply 3 to add, 1 to change?',
    })
    assert.ok(seq.startsWith('\x1b]7501;') && seq.endsWith('\x1b\\'))
    const payload = seq.slice('\x1b]7501;'.length, -2)
    const parsed = parseOsc7501(payload)
    assert.deepEqual(parsed, {
      kind: 'report',
      id: '',
      state: 'blocked',
      blockedKind: 'permission',
      progress: 40,
      app: 'terraform',
      title: 'Deploy staging',
      msg: 'Apply 3 to add, 1 to change?',
    })
  })

  it('rejects malformed state, invalid id, invalid base64, and control chars in msg', () => {
    assert.equal(parseOsc7501('state=unknown'), null)
    assert.equal(parseOsc7501('state=working:id=../evil'), null)
    assert.equal(parseOsc7501('state=working:msg=%%%bad%%%'), null)
    // "hello\nworld" base64 -> contains newline control char
    const withNewline = Buffer.from('hello\nworld', 'utf8').toString('base64')
    assert.equal(parseOsc7501(`state=working:msg=${withNewline}`), null)
  })

  it('enforces hierarchical id clear, app inheritance, priority ordering, and OSC 133 A lifetime', () => {
    const tracker = createProgramStatusTracker()
    tracker.applyOsc7501('state=working:app=cargo:id=build:progress=20')
    tracker.applyOsc7501('state=blocked:kind=question:id=build/test')
    let sum = tracker.summary()
    assert.equal(sum.state, 'blocked')
    assert.equal(sum.primary?.id, 'build/test')
    assert.equal(sum.primary?.app, 'cargo') // inherited from parent `build`

    tracker.applyOsc7501('state=done:id=lint')
    // OSC 133;A drops working & blocked, preserves done & error
    sum = tracker.onPromptOrExit()
    assert.equal(sum.state, 'done')
    assert.equal(sum.records.length, 1)
    assert.equal(sum.records[0]?.id, 'lint')

    // User acknowledgment clears sticky done/error
    sum = tracker.acknowledge()
    assert.equal(sum.state, null)
    assert.equal(sum.records.length, 0)

    // Subtree clear
    tracker.applyOsc7501('state=working:id=a')
    tracker.applyOsc7501('state=error:id=a/b')
    tracker.applyOsc7501('state=done:id=c')
    sum = tracker.applyOsc7501('state=clear:id=a').summary
    assert.deepEqual(sum.records.map(r => r.id), ['c'])
  })

  it('parses, formats, and trust-gates OSC 7577 resume hints', () => {
    const seq = formatOsc7577({
      pid: 4210,
      time: 1795543200,
      argv: ['nvim', '-S', '/mnt/session.vim'],
      cwd: '/mnt/project',
      token: 'abc123',
    })
    const payload = seq.slice('\x1b]7577;'.length, -2)
    const parsed = parseOsc7577(payload)
    assert.deepEqual(parsed, {
      pid: 4210,
      time: 1795543200,
      argv: ['nvim', '-S', '/mnt/session.vim'],
      cwd: '/mnt/project',
      token: 'abc123',
    })
    assert.equal(isResumeTrusted(parsed, ['nvim', 'pi']), true)
    assert.equal(isResumeTrusted(parsed, ['pi']), false)
    // Another program of the same name is not the one that is trusted
    assert.equal(isResumeTrusted({ argv: ['/tmp/nvim'] }, ['nvim']), false)
    assert.equal(isResumeTrusted({ argv: ['/opt/nvim'] }, ['nvim', '/opt/nvim']), true)
  })

  it('carries a command as it is, and refuses one it cannot carry', () => {
    const through = (hint: Parameters<typeof formatOsc7577>[0]) => parseOsc7577(formatOsc7577(hint).slice('\x1b]7577;'.length, -2))
    const argv = ['grep', '-e', 'two  spaces', ' led', '', 'ünï']
    assert.deepEqual(through({ argv, cwd: '/mnt/my  files ' }), { argv, cwd: '/mnt/my  files ' })
    assert.throws(() => formatOsc7577({ argv: ['sh', '-c', 'a\nb'] }), /OSC7577_INVALID:argv/u)
    assert.throws(() => formatOsc7577({ argv: [] }), /OSC7577_INVALID:argv/u)
    assert.throws(() => formatOsc7577({ argv: ['vi'], cwd: '/a\x1bb' }), /OSC7577_INVALID:cwd/u)
    assert.throws(() => formatOsc7577({ argv: ['vi'], token: 'x:argv=ZXZpbA' }), /OSC7577_INVALID:token/u)
    assert.throws(() => formatOsc7577({ argv: ['cat', ...Array(5).fill('x'.repeat(1000))] }), /OSC7577_INVALID:size/u)
  })

  it('cuts a long title and message where the reader takes them, between characters', () => {
    const seq = formatOsc7501({ state: 'working', title: '漢'.repeat(200), msg: `a\x1b\x07${'😀'.repeat(200)}` })
    const parsed = parseOsc7501(seq.slice('\x1b]7501;'.length, -2))
    assert.equal(parsed?.title, '漢'.repeat(85))
    assert.equal(parsed?.msg, `a ${'😀'.repeat(127)}`)
    assert.equal(parseOsc7501(formatOsc7501({ state: 'idle', msg: ' \n ' }).slice('\x1b]7501;'.length, -2))?.state, 'idle')
  })

  it('sums up an ended process by its most urgent record, and lists records in one order everywhere', () => {
    const stdout = [
      formatOsc7501({ state: 'done' }), formatOsc7501({ state: 'error', id: 'b' }),
      formatOsc7501({ state: 'working', id: 'a' }), formatOsc7501({ state: 'done', id: 'B' }),
    ].join('')
    const { programStatus } = captureProcessOutput({ pid: 'p', argv: ['x'], status: 'exited', exitCode: 1, step: 1, stdout } as unknown as ProcRecord)
    assert.equal(programStatus.state, 'error')
    assert.equal(programStatus.primary?.id, 'b')
    assert.deepEqual(programStatus.records.map(r => r.id), ['', 'B', 'b'])
  })

  it('strips charset, keypad, private and device control sequences', () => {
    assert.equal(stripTerminalEscapes('\x1b(B\x1b7\x1b=a\x1b[>4;2mb\x1b[38:2:1:2:3mc\x1bP1$r0m\x1b\\d\x1b_Gi=1;AAAA\x1b\\e\x1b8'), 'abcde')
  })

  it('scans raw streams and captures clean terminal output + wait predicates', () => {
    assert.equal(parseOsc133('A'), 'prompt-start')
    const raw = [
      '\x1b[32mBuilding...\x1b[0m\r\n',
      formatOsc7501({ state: 'working', progress: 50, app: 'pytest' }),
      formatOsc7501({ state: 'blocked', kind: 'permission', msg: 'Approve deploy?' }),
      formatOsc7577({ argv: ['pi', '--resume', 's1'] }),
      'Waiting for approval\r\n',
    ].join('')
    const scanned = scanTerminalProtocols(raw)
    assert.equal(scanned.status.state, 'blocked')
    assert.equal(scanned.status.primary?.msg, 'Approve deploy?')
    assert.deepEqual(scanned.resume?.argv, ['pi', '--resume', 's1'])
    assert.equal(stripTerminalEscapes(raw).trim(), 'Building...\nWaiting for approval')

    const fakeProc = {
      pid: 'p1',
      argv: ['pytest'],
      status: 'yielded',
      step: 4,
      stdout: raw,
    } as unknown as ProcRecord
    const cap = captureProcessOutput(fakeProc, { lines: 10 })
    assert.equal(cap.pid, 'p1')
    assert.equal(cap.programStatus.state, 'blocked')
    assert.equal(matchesWaitCondition(cap, { until: 'blocked' }).matched, true)
    assert.equal(matchesWaitCondition(cap, { until: 'exit' }).matched, false)
    assert.equal(matchesWaitCondition(cap, { until: 'exit', pattern: 'Waiting for approval' }).matched, true)
  })
})
