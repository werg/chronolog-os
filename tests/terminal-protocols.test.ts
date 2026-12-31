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
