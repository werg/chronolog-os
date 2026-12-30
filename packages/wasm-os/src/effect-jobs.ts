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

import { MEMBER_MAX_FUEL } from './accounts.ts'
import { foregroundArgv, JOB_MAX_FUEL } from './jobs.ts'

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
 * The job programs of `@chronolog/wasm-os-tools` (`<program>.continuation.{wasm,json}`, scripts/build-tools-job.ts)
 * and the commands each one is. `maxFuel` is what one input may use at most.
 */
export const TOOL_JOBS = Object.freeze([
  Object.freeze({ program: 'chronolog-tools', commands: EXTERNAL_EFFECT_TOOL_JOBS, maxFuel: JOB_MAX_FUEL }),
  Object.freeze({ program: 'js', commands: NODE_JOBS, maxFuel: MEMBER_MAX_FUEL }),
])

/** Jobs of the image's Node.js (node-image.ts): an image that has `npx` has it, and its `node` is Node itself. */
const NODE_IMAGE_JOBS = new Set(['node', 'npm', 'npx'])
/** Bun is in the image as a job only. */
const BUN_IMAGE_JOBS = new Set(['bun', 'bunx'])

/** Built-in commands handled directly by `chronolog-shell` (exported so UIs do not hardcode a drifting list). */
export const SHELL_BUILTINS = Object.freeze([
  '.', ':', '[', '[[', 'alias', 'bg', 'break', 'builtin', 'cd', 'chronolog', 'command', 'continue',
  'declare', 'dirs', 'echo', 'eval', 'exec', 'exit', 'export', 'false', 'fg', 'getopts', 'hash',
  'help', 'jobs', 'kill', 'let', 'local', 'pkg', 'popd', 'printf', 'pushd', 'pwd', 'read',
  'readonly', 'return', 'set', 'shift', 'shopt', 'source', 'sudo', 'test', 'times', 'trap',
  'true', 'type', 'typeset', 'ulimit', 'umask', 'unalias', 'unset', 'wait',
])

const HELP_FLAGS = new Set(['-h', '--help', '-V', '--version', 'help'])
const NPM_NETWORK_SUBCMDS = new Set(['install', 'i', 'add'])
const GIT_NETWORK_SUBCMDS = new Set(['clone', 'fetch', 'push'])
const SQLITE_FLAGS_WITH_ARG = new Set(['-cmd', '-init', '-separator', '-newline', '-nullvalue', '-pagecache', '-lookaside', '-mmap', '-vfs', '-nonce', '-A'])

/** Whether a `sqlite3` invocation executes a non-interactive statement or flag and exits without reading stdin. */
function isNonInteractiveSqlite(rest: readonly string[]): boolean {
  let positionals = 0
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (arg === '-version' || arg === '--version' || arg === '-help' || arg === '--help') return true
    if (arg === '-cmd') return true
    if (SQLITE_FLAGS_WITH_ARG.has(arg)) { i++; continue }
    if (arg.startsWith('-')) continue
    positionals++
    if (positionals >= 2) return true
  }
  return false
}

/** Declared external effects for a registered job command name. */
export function effectsForJob(program: unknown): readonly string[] {
  const name = (typeof program === 'string' ? program : '').replace(/^\/pkg\//u, '')
  if (Object.hasOwn(EXTERNAL_EFFECT_TOOL_JOBS, name)) {
    const entry = (EXTERNAL_EFFECT_TOOL_JOBS as Record<string, { effects: readonly string[] }>)[name]
    if (entry) return entry.effects
  }
  if (name === 'pip' || name === 'pip3') return Object.freeze(['http', 'compute'])
  if (name === 'node' || name === 'npx' || name === 'bun' || name === 'bunx') return Object.freeze(['tty', 'http', 'compute'])
  if (name === 'python' || name === 'python3' || name === 'ipython') return Object.freeze(['tty', 'http', 'compute'])
  if (name === 'pytest') return Object.freeze(['compute'])
  return Object.freeze(['tty'])
}

/** Words of a shell line that are no commands themselves: a command can stand after them, or they run the one that does. */
const BEFORE_COMMAND = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'fi', 'done', 'esac', '}', 'time', 'env', 'exec', 'command', 'nohup'])

/**
 * The names a shell line starts programs by, as far as they are written out in it: the first word of each command, also
 * in a pipeline, a list or a subshell. A quoted name counts without its quotes. What only the shell can know (a name in a variable) is left out.
 */
export function commandNames(line: string): string[] {
  const names: string[] = []
  // Arithmetic expansion `$((...))` contains expressions, never commands; strip it while keeping the surrounding word.
  const cleaned = line.replace(/\$\(\((?:[^()]|\([^()]*\))*\)\)/gu, '$0')
  // A word with its quotes, a comment, or an operator. After `<` and `>` stands a file, no command
  const parts = cleaned.matchAll(/(?<file>[0-9&]*(?:<<<|<<-?|>>|>\||<>|[<>])&?\s*(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\|&;()<>])*)|(?<word>(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\|&;()<>])+)|(?<end>[|&;()\n]+)/gsu)
  let start = true
  for (const { groups } of parts) {
    if (groups?.end !== undefined) start = true
    const word = groups?.word
    if (word?.startsWith('#')) break
    if (word === undefined || !start) continue
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(word) || BEFORE_COMMAND.has(word)) continue
    start = false
    const name = word.replace(/['"\\]/gu, '')
    if (name && !name.includes('$') && !name.includes('`')) names.push(name)
  }
  return names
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
 * On an image whose shell is a job too (`sh`), a line that needs the shell runs live as well when one of its commands is a
 * program that can ask for the network, a file (`./build.sh`, `~/.local/bin/tool`), or a name that is none of the OS's:
 * `commands` says which it has. What a person installed for themselves is so started live, whatever it is.
 */
export interface EffectCommand {
  mode: 'oneshot' | 'job'
  effects: string[]
  program: string | null
  argv: string[] | null
  reason: string | null
  terminal?: true // a one-shot run that may turn out to want the terminal: run `argv` with `terminal: true`, and as a job once that is refused as `os:needs_terminal`
}
export function classifyEffectCommand(line: string, availableJobs: Set<string> | readonly string[] | Record<string, unknown> | null = [], { parseArgv = foregroundArgv, commands = null }: { parseArgv?: (line: string) => string[] | null, commands?: ReadonlySet<string> | null } = {}): EffectCommand {
  const argv = parseArgv(line)
  const first = argv?.[0]
  const jobs = availableJobs instanceof Set
    ? availableJobs
    : new Set(Array.isArray(availableJobs) ? availableJobs : Object.keys(availableJobs ?? {}))
  const own = (name: string) => name.includes('/') ? !/^\/(?:pkg|bin|usr\/bin)\/[^/]+$/u.test(name) : commands !== null && !commands.has(name) && !jobs.has(name)
  if (jobs.has('sh')) {
    const live = argv && first !== undefined ? [first].find(own)
      : commandNames(line).find(name => own(name) || (jobs.has(name) && (NODE_IMAGE_JOBS.has(name) || BUN_IMAGE_JOBS.has(name) || effectsForJob(name).includes('http'))))
    if (live !== undefined) return { mode: 'job', effects: ['tty', 'http', 'compute'], program: live, argv: ['sh', '-c', line], reason: `${live} runs on the terminal and can ask for the network.` }
  }
  if (!argv || first === undefined) {
    return { mode: 'oneshot', effects: [], program: null, argv: null, reason: null }
  }
  const prog = first.replace(/^\/pkg\//u, '')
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
        reason: 'Git over HTTPS uses the network.',
      }
    }
    return { mode: 'oneshot', effects: [], program: prog, argv, reason: null }
  }

  if (BUN_IMAGE_JOBS.has(prog) && jobs.has(prog)) {
    return { mode: 'job', effects: ['tty', 'http', 'compute'], program: prog, argv, reason: `${prog} runs as a job, and can ask for the network.` }
  }

  // Node.js in a terminal: its output comes as it is written, it hears the person, and it may ask for the network.
  if (NODE_IMAGE_JOBS.has(prog) && jobs.has('npx') && jobs.has(prog)) {
    if (isHelpOnly) return { mode: 'oneshot', effects: [], program: prog, argv, reason: null }
    return { mode: 'job', effects: ['tty', 'http', 'compute'], program: prog, argv, reason: `${prog} runs on the terminal and can ask for the network.` }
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
        reason: 'npm install uses the network.',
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
        reason: `${prog} uses the network.`,
      }
    }
    return { mode: 'oneshot', effects: [], program: prog, argv, reason: null }
  }

  // `sqlite3 db "SELECT ..."` / `sqlite3 -cmd ...` / `sqlite3 --version` run non-interactively and stay oneshot.
  if (prog === 'sqlite3' && isNonInteractiveSqlite(rest)) {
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
        ? `${prog} can ask for the network.`
        : `${prog} runs interactively on the terminal.`,
    }
  }

  return { mode: 'oneshot', effects: [], program: prog, argv, reason: null }
}

/** Short plain-language description of a job's effect requirements for UI status bars. */
export function describeJobEffects(effects: readonly string[] = []) {
  const list = Array.isArray(effects) ? effects : []
  if (list.includes('http')) return 'May use the network (you are asked per site, unless you allowed it).'
  if (list.includes('tty')) return 'Interactive terminal process (Ctrl+C or Back to shell to detach).'
  if (list.includes('compute')) return 'Cooperative multi-step process (interruptible with Ctrl+C).'
  return 'Background process.'
}
