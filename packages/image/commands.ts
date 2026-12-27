// SPDX-License-Identifier: MIT
// The names under which the image has its shell, Python and Node.js on the terminal (jobs.json), and its programs ready to run (tool-builds.json).
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PYTHON_EXECUTABLE, PYTHON_FUEL, pythonEnv } from '../wasm-os/src/jobs.ts'
import { TOOL_BUILDS_DIR } from '../wasm-os/src/os.ts'
import { TOOL_BUILDS_FORMAT, toolBuildsIndex } from '../wasm-os/src/wasi-package.ts'

/**
 * One interpreter: `python` and `python3` run it on the terminal, `ipython` starts IPython's session, and `pip` fetches
 * through its owner's approval, so it is a job too. Each starts the interpreter by its path, as argv[0].
 */
export function pythonJobs(file: string, source: string) {
  const env = pythonEnv()
  const launcher = (...args: string[]) => ({ aliasOf: 'python3', argv: [PYTHON_EXECUTABLE, ...args], env, maxFuel: PYTHON_FUEL })
  return {
    python3: { file, source, argv: [PYTHON_EXECUTABLE], env, maxFuel: PYTHON_FUEL },
    python: launcher(),
    ipython: launcher('-m', 'chronolog_ipython'),
    pip: launcher('-m', 'pip'),
    pip3: launcher('-m', 'pip'),
  }
}

/** One program, which goes by the name it is started under. */
export function nodeJobs(file: string, source: string) {
  const alias = (name: string) => ({ aliasOf: 'node', argv: [name], maxFuel: PYTHON_FUEL })
  return { node: { file, source, argv: ['node'], maxFuel: PYTHON_FUEL }, npm: alias('npm'), npx: alias('npx') }
}

/** Bun is only there as a job. */
export function bunJobs(file: string, source: string) {
  const alias = (name: string) => ({ aliasOf: 'bun', argv: [name], maxFuel: PYTHON_FUEL })
  return { bun: { file, source, argv: ['bun'], maxFuel: PYTHON_FUEL }, bunx: alias('bunx') }
}

/** The shell's prompt, and whatever a line of it starts. */
export function shellJobs(file: string, source: string) {
  return { sh: { file, source, argv: ['sh'], maxFuel: PYTHON_FUEL }, bash: { aliasOf: 'sh', argv: ['bash'], maxFuel: PYTHON_FUEL } }
}

/** Puts what `prepare.ts tool` made of each program (`tools`: name to folder) below `out`/artifacts/ and gives tool-builds.json. */
export function toolBuilds(tools: Record<string, string>, out: string) {
  const programs: Record<string, object> = {}, dir = join(out, 'artifacts', TOOL_BUILDS_DIR)
  mkdirSync(dir, { recursive: true })
  for (const [tool, made] of Object.entries(tools)) {
    for (const [key, form] of Object.entries(JSON.parse(readFileSync(join(made, 'json'), 'utf8')) as Record<string, { root: string }>)) {
      programs[key] = { tool, ...form }
      const file = join(dir, `${form.root}.wasm`)
      if (!existsSync(file)) copyFileSync(join(made, 'wasm'), file)
    }
  }
  return toolBuildsIndex({ format: TOOL_BUILDS_FORMAT, dir: TOOL_BUILDS_DIR, programs: Object.fromEntries(Object.entries(programs).sort(([a], [b]) => a < b ? -1 : 1)) })!
}
