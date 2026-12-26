// SPDX-License-Identifier: MIT
// What the builders need from the machine, checked before the first of them starts: a run that
// compiles forty puzzles should not find out an hour in that Doom's compiler is missing.
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** The first `command` on `path`, or null. */
export function which(command: string, path: string = process.env.PATH ?? ''): string | null {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    try { accessSync(join(dir, command), constants.X_OK); return join(dir, command) } catch { /* next directory */ }
  }
  return null
}

const INSTALL_EMSDK = 'Install the pinned SDK: git clone https://github.com/emscripten-core/emsdk ~/emsdk && ' +
  'cd ~/emsdk && ./emsdk install PIN && ./emsdk activate PIN'

/**
 * Makes `emcc` available to the builders' child processes: already on PATH, or from ~/emsdk/emsdk_env.sh
 * (its environment is merged into `env`). Stops with what to install when neither exists, or when the
 * compiler is not the version the builders pin (`pin`, as `emcc --version` prints it after its name).
 */
export async function activateEmscripten({ env = process.env, home = homedir(), pin, exec = run }: { env?: NodeJS.ProcessEnv, home?: string, pin?: string, exec?: (file: string, args: string[], options?: { env?: NodeJS.ProcessEnv, encoding?: 'utf8', maxBuffer?: number }) => Promise<{ stdout: string, stderr?: string }> } = {}) {
  let via = 'PATH'
  if (!which('emcc', env.PATH)) {
    const script = join(home, 'emsdk/emsdk_env.sh')
    if (!existsSync(script)) {
      throw Error(`Emscripten is required (the puzzles and the Doom engine compile C), but emcc is not on PATH ` +
        `and ${script} does not exist. ${INSTALL_EMSDK.replaceAll('PIN', pin?.split(' ')[0] ?? '<version>')}`)
    }
    const { stdout } = await exec('bash', ['-c', 'source "$1" >/dev/null 2>&1 && env -0', 'activate', script],
      { env: { ...env, EMSDK_QUIET: '1' }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    for (const entry of stdout.split('\0').filter(Boolean)) {
      const equals = entry.indexOf('=')
      if (equals > 0) env[entry.slice(0, equals)] = entry.slice(equals + 1)
    }
    if (!which('emcc', env.PATH)) throw Error(`Sourcing ${script} did not put emcc on PATH`)
    via = script
  }
  const { stdout } = await exec('emcc', ['--version'], { env, encoding: 'utf8' })
  const found = stdout.split('\n')[0] ?? ''
  if (pin && !found.endsWith(pin)) {
    throw Error(`The builders pin Emscripten ${pin}, but ${via === 'PATH' ? 'the emcc on PATH' : via} gives "${found}". ` +
      INSTALL_EMSDK.replaceAll('PIN', pin.split(' ')[0] ?? pin))
  }
  return { via, version: found }
}

/** Tools every selected stage needs, missing ones named together. */
export function missingTools(tools: Iterable<string>, path: string = process.env.PATH ?? ''): string[] {
  return [...new Set(tools)].filter(tool => !which(tool, path))
}
