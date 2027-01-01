// SPDX-License-Identifier: MIT
// `step` of packages/wasm-os/src/executor-step.ts as tables for RunExecutor.tla: in each state that can be reached, for each
// event, what the function itself answers. And the controls: the same with one rule left out, where the model has to fail.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import type * as Code from '../../packages/wasm-os/src/executor-step.ts'

type Step = Pick<typeof Code, 'step' | 'IDLE'>

const SOURCE = new URL('../../packages/wasm-os/src/executor-step.ts', import.meta.url)

/** The module with one piece of its text replaced: as it is, where none is given. */
async function load(change?: readonly [from: string, to: string]): Promise<Step> {
  let text = await readFile(SOURCE, 'utf8')
  if (change !== undefined) {
    assert.equal(text.split(change[0]).length, 2, 'A control has to change one place: ' + change[0])
    text = text.replace(change[0], () => change[1])
  }
  return await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(text)).toString('base64')) as Step
}

// The request is `own`. `other` stands for an answer that belongs to another one.
const words: Record<string, Code.RunWord> = {
  claim: { kind: 'claim', said: 'own' }, wrong: { kind: 'claim', said: 'other' }, unopened: { kind: 'unopened' },
  busy: { kind: 'refuse', code: 'busy' }, incomplete: { kind: 'refuse', code: 'incomplete' },
}
const events: Record<string, Code.RunEvent> = {
  'asked none': { type: 'asked', request: 'own', kept: null },
  ...Object.fromEntries(Object.entries(words).map(([name, kept]): [string, Code.RunEvent] => ['asked ' + name, { type: 'asked', request: 'own', kept }])),
  'ran own': { type: 'ran', request: 'own', said: 'own' }, 'ran other': { type: 'ran', request: 'other', said: 'other' },
  unopened: { type: 'unopened', request: 'own' }, failed: { type: 'failed', request: 'own', code: 'incomplete' }, hitch: { type: 'hitch', request: 'own' },
  kept: { type: 'kept' }, unkept: { type: 'unkept' }, sent: { type: 'sent' }, unsent: { type: 'unsent' }, past: { type: 'past' },
}

const wordName = (word: Code.RunWord): string => {
  const name = Object.keys(words).find(key => JSON.stringify(words[key]) === JSON.stringify(word))
  assert.ok(name, 'A word that the model lacks: ' + JSON.stringify(word))
  return name
}
const stateName = (state: Code.RunState): string =>
  state.phase === 'running' ? `running ${state.tries}` : 'word' in state ? `${state.phase} ${wordName(state.word)}` : state.phase
const effectName = (effect: Code.RunEffect | null): string => effect === null ? 'none' : effect.do === 'run' ? 'run' : `${effect.do} ${wordName(effect.word)}`

/** `Then`, `Does` and `Phase` of the model, as constants of its configuration. */
function tables({ step, IDLE }: Step): string {
  const lines: string[] = [], phases = new Map<string, string>()
  for (const role of ['executor', 'checker'] as const) {
    const seen = new Map([[stateName(IDLE), IDLE]])
    for (const [name, state] of seen) {
      assert.ok(seen.size < 100, 'The states of the executor have no end')
      phases.set(name, state.phase)
      for (const [event, value] of Object.entries(events)) {
        const [next, effect] = step(state, value, role)
        if (!seen.has(stateName(next))) seen.set(stateName(next), next)
        lines.push(`Then("${role}", "${name}", "${event}") = "${stateName(next)}"`, `Does("${role}", "${name}", "${event}") = "${effectName(effect)}"`)
      }
    }
  }
  for (const [name, phase] of phases) lines.push(`Phase("${name}") = "${phase}"`)
  return '\nCONSTANTS\n' + lines.join('\n') + '\n'
}

export const runExecutor = async (): Promise<string> => tables(await load())

/** A variant in which the property `breaks` has to fail. `config`: text of the configuration to replace. */
export interface Control { readonly name: string, readonly breaks: string, readonly observed: string, readonly config?: readonly [from: string, to: string] }

export async function runExecutorControls(): Promise<Control[]> {
  const without = async (name: string, breaks: string, from: string, to: string): Promise<Control> => ({ name, breaks, observed: tables(await load([from, to])) })
  return [
    await without('the word on disk is not looked at', 'OneWord', 'if (event.kept !== null) return', 'if (false) return'),
    await without('a word is sent before it is on disk', 'OneWord',
      "return [{ phase: 'keeping', request, word }, { do: 'keep', word }]", "return [{ phase: 'sending', request, word }, { do: 'send', word }]"),
    await without('an answer for another request is taken', 'OwnRun', 'if (event.request !== state.request) return [state, null]', ''),
    await without('an executor keeps silent', 'Answers', "if (role === 'checker') return [OVER, null]", 'return [OVER, null]'),
    await without('a checker that could not run says something', 'CheckerKnows', "if (role === 'checker') return [OVER, null]",
      "if (role === 'checker') return keep(state.request, { kind: 'unopened' })"),
    await without('what was not sent is not sent again', 'Ends', "if (event.type === 'unsent') return [state, { do: 'send', word: state.word }]", ''),
    await without('the deadline is not heeded', 'PastIsOver', "if (event.type === 'past') return [OVER, null]", ''),
    { name: 'the desk shows what is not final', breaks: 'BeginsWhenFinal', observed: await runExecutor(), config: ['DeskWaits = TRUE', 'DeskWaits = FALSE'] },
  ]
}
