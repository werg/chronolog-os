// SPDX-License-Identifier: MIT
// Browser-safe external-effect job classification and affordances.
//
// In Chronolog OS, a command runs in one of two deterministic execution lanes:
//   - `oneshot` (`os/<name> run`): runs start-to-finish inside a single atomic fact.
//     Zero checkpoint overhead, ideal for pure/local commands, but cannot suspend for
//     interactive TTY input or owner-approved HTTP egress (`http:unavailable`).
//   - `job` (`os/<name> exec` -> `procs` resumable continuation): a pausable, checkpointed
//     process that suspends cleanly when awaiting external effects (`tty`, `http`, or
//     multi-quantum `compute`) and resumes deterministically across every replica.

import { MEMBER_MAX_FUEL } from './accounts.mjs'
import { foregroundArgv, JOB_MAX_FUEL } from './jobs.mjs'

export const JOB_EFFECTS = Object.freeze(['tty', 'http', 'compute'])

/**
 * External-effect commands backed by the directly-compiled `chronolog-tools` continuation
 * (`packages/wasm-os-tools/artifacts/chronolog-tools.continuation.{wasm,json}`).
 */
export const EXTERNAL_EFFECT_TOOL_JOBS = Object.freeze({
  curl: Object.freeze({ argv: Object.freeze(['curl']), effects: Object.freeze(['http']) }),
  wget: Object.freeze({ argv: Object.freeze(['wget']), effects: Object.freeze(['http']) }),
  npm: Object.freeze({ argv: Object.freeze(['npm']), effects: Object.freeze(['http', 'compute']) }),
  'git-https': Object.freeze({ argv: Object.freeze(['git-https']), effects: Object.freeze(['http']) }),
})

/** `node` on a terminal: its prompt, and programs that read what a person types. */
export const NODE_JOBS = Object.freeze({
  node: Object.freeze({ argv: Object.freeze(['node']), effects: Object.freeze(['tty']) }),
  js: Object.freeze({ argv: Object.freeze(['js']), effects: Object.freeze(['tty']) }),
})

/**
 * The job programs of `@chronolog/wasm-os-tools` (`<program>.continuation.{wasm,json}`, scripts/build-tools-job.mjs)
 * and the commands each one is. `maxFuel` is what one input may use at most.
 */
export const TOOL_JOBS = Object.freeze([
  Object.freeze({ program: 'chronolog-tools', commands: EXTERNAL_EFFECT_TOOL_JOBS, maxFuel: JOB_MAX_FUEL }),
  Object.freeze({ program: 'js', commands: NODE_JOBS, maxFuel: MEMBER_MAX_FUEL }),
])

const HELP_FLAGS = new Set(['-h', '--help', '-V', '--version', 'help'])
const NPM_NETWORK_SUBCMDS = new Set(['install', 'i', 'add'])
const GIT_NETWORK_SUBCMDS = new Set(['clone', 'fetch', 'push'])

/** Declared external effects for a registered job command name. */
/** @param {unknown} program @returns {readonly string[]} */
export function effectsForJob(program) {
  const name = String(program ?? '').replace(/^\/pkg\//u, '')
  if (Object.hasOwn(EXTERNAL_EFFECT_TOOL_JOBS, name)) return /** @type {Record<string, { effects: readonly string[] }>} */ (EXTERNAL_EFFECT_TOOL_JOBS)[name].effects
  if (name === 'pip' || name === 'pip3') return Object.freeze(['http', 'compute'])
  if (name === 'python' || name === 'python3' || name === 'ipython') return Object.freeze(['tty', 'http', 'compute'])
  if (name === 'pytest') return Object.freeze(['compute'])
  return Object.freeze(['tty'])
}

/**
 * Decide whether a shell command line should execute as an instant one-shot reducer run or as a
 * resumable external-effect `procs` job (`os/<name> exec`).
 *
 * Pure/offline invocations of dual-mode tools (`npm --help`, `npm run`, `npm test`, `curl --help`,
 * local `git status`/`commit`/`diff`) stay on the fast `oneshot` lane, while network-bearing
 * invocations (`curl https://...`, `wget ...`, `npm install ...`, `git clone https://...`) and
 * interactive/long-running jobs route cleanly to the pausable `procs` lane.
 *
 * @typedef {object} EffectCommand
 * @property {'oneshot' | 'job'} mode
 * @property {string[]} effects
 * @property {string | null} program
 * @property {string[] | null} argv
 * @property {string | null} reason
 * @property {true} [terminal] a one-shot run that may turn out to want the terminal: run `argv` with
 *   `terminal: true`, and as a job once that is refused as `os:needs_terminal`
 *
 * @param {string} line
 * @param {Set<string> | readonly string[] | Record<string, unknown> | null} [availableJobs] job names
 * @param {{ parseArgv?: (line: string) => string[] | null }} [options]
 * @returns {EffectCommand}
 */
export function classifyEffectCommand(line, availableJobs = [], { parseArgv = foregroundArgv } = {}) {
  const argv = parseArgv(line)
  if (!argv || argv.length === 0) {
    return { mode: 'oneshot', effects: [], program: null, argv: null, reason: null }
  }
  const jobs = availableJobs instanceof Set
    ? availableJobs
    : new Set(Array.isArray(availableJobs) ? availableJobs : Object.keys(availableJobs ?? {}))
  const prog = argv[0].replace(/^\/pkg\//u, '')
  const rest = argv.slice(1)
  const isHelpOnly = rest.length > 0 && rest.every(arg => HELP_FLAGS.has(arg))

  // `git clone/fetch/push https://...` -> external HTTP job (`git-https`); local/Tendril git stays oneshot.
  if (prog === 'git') {
    const sub = rest[0] ?? ''
    const hasHttpsUrl = rest.slice(1).some(arg => /^https?:\/\//u.test(arg))
    if (GIT_NETWORK_SUBCMDS.has(sub) && hasHttpsUrl && jobs.has('git-https')) {
      return {
        mode: 'job',
        effects: ['http'],
        program: 'git-https',
        argv: ['git-https', ...rest],
        reason: 'HTTPS Git remote requires owner-approved HTTP egress.',
      }
    }
    return { mode: 'oneshot', effects: [], program: prog, argv, reason: null }
  }

  // `npm install|i|add ...` -> external HTTP job; `npm --help`, `npm init`, `npm run`, `npm test`, `npm ls` stay oneshot.
  if (prog === 'npm') {
    const sub = rest[0] ?? ''
    const hasHelp = rest.some(arg => HELP_FLAGS.has(arg))
    if (NPM_NETWORK_SUBCMDS.has(sub) && !hasHelp && jobs.has('npm')) {
      return {
        mode: 'job',
        effects: ['http', 'compute'],
        program: 'npm',
        argv,
        reason: 'npm install fetches packages through owner-approved HTTP egress.',
      }
    }
    return { mode: 'oneshot', effects: [], program: prog, argv, reason: null }
  }

  // `curl` / `wget` with a target -> external HTTP job; `--help` stays oneshot.
  if (prog === 'curl' || prog === 'wget') {
    if (rest.length > 0 && !isHelpOnly && jobs.has(prog)) {
      return {
        mode: 'job',
        effects: ['http'],
        program: prog,
        argv,
        reason: `${prog} fetches over owner-approved HTTP egress.`,
      }
    }
    return { mode: 'oneshot', effects: [], program: prog, argv, reason: null }
  }

  // `node` alone is its prompt. Whether a script reads the terminal shows only as it runs, and as a job
  // it is slower and its calls nest less deep.
  const script = rest.findIndex(arg => !arg.startsWith('-'))
  const options = script < 0 ? rest : rest.slice(0, script)
  if (Object.hasOwn(NODE_JOBS, prog) && jobs.has(prog) && rest.length > 0 && !options.includes('-i') && !options.includes('--interactive')) {
    return { mode: 'oneshot', effects: [], program: prog, argv, reason: null, ...(isHelpOnly ? {} : { terminal: true }) }
  }

  // All other registered foreground/effect jobs (nano, sqlite3, bc, python3, pip, less, etc.).
  if (jobs.has(prog)) {
    const effects = [...effectsForJob(prog)]
    return {
      mode: 'job',
      effects,
      program: prog,
      argv,
      reason: effects.includes('http')
        ? `${prog} can pause for owner-approved HTTP egress.`
        : `${prog} runs interactively on the terminal.`,
    }
  }

  return { mode: 'oneshot', effects: [], program: prog, argv, reason: null }
}

/** Short plain-language description of a job's effect requirements for UI status bars. */
export function describeJobEffects(/** @type {readonly string[]} */ effects = []) {
  const list = Array.isArray(effects) ? effects : []
  if (list.includes('http')) return 'May request network access (asks the owner once per site with a signed receipt).'
  if (list.includes('tty')) return 'Interactive terminal process (Ctrl+C or Back to shell to detach).'
  if (list.includes('compute')) return 'Cooperative multi-step process (interruptible with Ctrl+C).'
  return 'Background process.'
}
