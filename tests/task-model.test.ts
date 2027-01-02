// SPDX-License-Identifier: MIT
// What a runner of standing tasks does next, in every order of events up to a bound, by the functions that it runs itself (packages/wasm-os/src/task-step.ts
// under verification/tla/TaskRunner*.tla.ts). Each rule is left out once, and then the property it is there for has to fail.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './temp-dir.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url)), CODE = 'packages/wasm-os/src/task-step.ts'
const CLI = join(dirname(createRequire(import.meta.url).resolve('tla-ts/package.json')), 'dist/cli.js')

interface Control { readonly name: string, readonly breaks: string, readonly from: string, readonly to: string, readonly in?: string
  /** An invariant that the same change breaks in fewer steps, and that is left out of the copy so that the one named is reached */
  readonly without?: string }

/** Checks a copy, since TLA-ts writes beside the model. */
async function check(t: test.TestContext, model: string, change?: Control): Promise<string> {
  const dir = tempDir(t, 'task-model-')
  for (const file of [model, CODE]) {
    let text = readFileSync(join(ROOT, file), 'utf8')
    if (change !== undefined && file === (change.in ?? CODE)) {
      assert.equal(text.split(change.from).length, 2, `a control has to change one place: ${change.from}`)
      text = text.replace(change.from, () => change.to)
    }
    if (change?.without !== undefined && file === model) {
      const rest = text.split('\n').filter(line => !line.startsWith(`export const ${change.without} = `))
      assert.equal(rest.length, text.split('\n').length - 1, `no invariant ${change.without}`)
      text = rest.join('\n')
    }
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, '-workers', '1', join(dir, model)], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    let said = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', part => { said += String(part) })
    child.on('error', reject)
    child.on('close', () => { resolve(said) })
  })
}

function models(model: string, least: number, controls: readonly Control[]) {
  test(`${model} holds`, { timeout: 600_000 }, async t => {
    const said = await check(t, model)
    assert.match(said, /No error has been found/u, said)
    assert.ok(Number(/([\d,]+) distinct states found/u.exec(said)?.[1]?.replaceAll(',', '')) > least, `it looked at too little:\n${said}`)
  })
  for (const control of controls) {
    test(`${model}: ${control.breaks} fails where ${control.name}`, { timeout: 600_000 }, async t => {
      const said = await check(t, model, control)
      assert.match(said, LIVELY.includes(control.breaks) ? /Temporal propert(?:y|ies)[^\n]* violated/u : new RegExp(`Invariant ${control.breaks} is violated`, 'u'), said)
    })
  }
}
/** What comes to pass at some time, and is no invariant. */
const LIVELY = ['aComes', 'cComes', 'isShown', 'isRun']

const RUNNER = 'verification/tla/TaskRunner.tla.ts', TIMER = 'verification/tla/TaskRunnerTimer.tla.ts', ROW = 'verification/tla/TaskRunnerRow.tla.ts', QUIET = 'verification/tla/TaskRunnerQuiet.tla.ts', ASK = 'verification/tla/TaskRunnerAsk.tla.ts'

models(RUNNER, 1_000, [
  { name: 'a slot is run whose beat is made', breaks: 'notAgain', from: "  if (s.closed) return 'leave'\n", to: '' },
  { name: 'a result on disk is not looked at', breaks: 'notAgain', from: "  if (s.kept) return 'leave'\n", to: '' },
  { name: 'nobody waits until a slot is due', breaks: 'notEarly', from: "  if (s.now < s.begins) return 'wait'\n", to: '' },
  { name: 'the beat of an earlier seat is not looked at', breaks: 'notNeedless', from: "  if (s.earlier) return 'leave'\n", to: '' },
  { name: 'a seat goes on into the next one’s time', breaks: 'notLate', from: "  if (s.now >= s.until) return 'leave'\n", to: '' },
  { name: 'what comes after the beat is kept', breaks: 'nothingLeft', from: 'boolean => !closed', to: 'boolean => closed || !closed' },
  { name: 'a beat that the log has is said for ever', breaks: 'cComes', from: "  if (b.said) return 'over'\n", to: '' },
  { name: 'a later beat goes first', breaks: 'inOrder', without: 'nothingLeft', from: "  if (b.older) return 'wait'\n", to: '' },
  { name: 'a beat on disk is not looked at', breaks: 'aComes', from: "  if (b.made) return 'say'\n", to: '' },
  { name: 'a beat is made before its period is over', breaks: 'notEarly', from: "  if (b.now < b.ends) return 'wait'\n", to: '' },
  { name: 'a beat does not wait for what still runs', breaks: 'whole', from: "  if (b.open > 0) return 'wait'\n", to: '' },
  { name: 'a beat with nothing in it is made', breaks: 'neverEmpty', from: "  if (b.kept === 0) return 'over'\n", to: '' },
  // A rule of the runner and not of a function: the file of a beat is on disk whole before it is said
  { name: 'a beat is put together anew after a crash', breaks: 'oneOutput', in: RUNNER, from: "  trouble += 1\n  flying = 'none'\n", to: "  trouble += 1\n  flying = 'none'\n  if (filed.a > 0) filed = { ...filed, a: trouble + 1 }\n" },
])

models(TIMER, 500, [
  { name: 'what is due earlier does not come first', breaks: 'soon', from: 'owed === null || due < owed ? due : owed', to: 'owed === null ? due : owed' },
  { name: 'a look takes no rest', breaks: 'neverSpins', from: 'Math.max(due, restsUntil)', to: 'due' },
  { name: 'rests do not grow', breaks: 'seldom', from: 'least * 2 ** vain)', to: 'least)' },
  { name: 'rests have no end', breaks: 'again', from: 'Math.min(most, least * 2 ** vain)', to: 'least * 2 ** vain' },
])

models(ROW, 200, [
  { name: 'an ended task is still looked after', breaks: 'notAfterEnd', from: "  if (r.over) return 'leave'\n", to: '' },
  { name: 'nobody asks whether anything is new', breaks: 'onlyNews', from: "  if (r.noticed === null) return 'leave'\n", to: "  if (r.noticed === null) return 'show'\n" },
  { name: 'a standby does not wait', breaks: 'oneShows', from: "  if (r.now < r.noticed + r.seat * r.graceMs) return 'wait'\n", to: '' },
  { name: 'what was shown stays noticed', breaks: 'onlyNews', from: 'was ?? now : null', to: 'was ?? now : was' },
  { name: 'each look begins to wait anew', breaks: 'isShown', from: 'was ?? now : null', to: 'now : null' },
  { name: 'the next change counts from the one before', breaks: 'oneShows', from: 'moved ? now : was ?? now', to: 'was ?? now' },
])

models(QUIET, 20, [
  { name: 'a standby goes by its own clock', breaks: 'notNeedless', from: 'seat === 0 ? now : Math.min(now, final)', to: 'now' },
  { name: 'nobody is asked to close the log', breaks: 'isRun', from: 'boolean => now >= begins', to: 'boolean => now < 0' },
  { name: 'they are asked before it has passed', breaks: 'askedInTime', from: 'boolean => now >= begins', to: 'boolean => now >= 0' },
])

models(ASK, 20, [
  { name: 'what may have been sent is sent again', breaks: 'paidOnce', from: "  if (a.sent && !a.safe) return 'unknown'\n", to: '' },
  { name: 'nobody counts what a run asks', breaks: 'withinTask', from: "  if (a.before >= a.most) return 'deny'\n", to: '' },
  { name: 'nobody counts what a day had', breaks: 'withinDay', from: "  if (a.today >= a.perDay) return 'deny'\n", to: '' },
  // Rules of the runner and not of a function: what goes out is marked and counted on disk before
  { name: 'a request is not marked before it goes out', breaks: 'paidOnce', in: ASK, from: '    marked[ask] = true\n', to: '' },
  { name: 'a request is not counted before it goes out', breaks: 'withinDay', in: ASK, from: '    counted += 1\n', to: '' },
])
