#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Runs a command with its own temporary directory, removed when the command ends.
//
//   node scripts/private-tmp.ts [--strict] <command> [args...]
//
// The command (and every process it starts) sees TMPDIR, TMP and TEMP set to a fresh
// `chronolog-os-run-<pid>-*` directory under the system's (scripts/owned-temp-dir.ts
// `privateTmpdir`), so whatever it or the tools it runs leave there (a killed test's directories,
// mutation copies, cargo test scratch) goes with the run. The directory goes however this process
// ends; one killed outright (SIGKILL, an OOM kill) is removed by the next run once its process is
// gone. Node's compile cache keeps its place outside the run; build caches live in the checkout.
//
// With --strict, anything still in the directory when the command ends is listed and fails the
// run, even when the command passed.
import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { privateTmpdir } from './owned-temp-dir.ts'

export const RUN_PREFIX = 'chronolog-os-run-'

async function main(argv: string[]): Promise<number> {
  const strict = argv[0] === '--strict'
  const command = strict ? argv.slice(1) : argv
  const [cmd, ...cmdArgs] = command
  if (!cmd) {
    console.error('usage: node scripts/private-tmp.ts [--strict] <command> [args...]')
    return 2
  }
  const dir = privateTmpdir(RUN_PREFIX)
  const child = spawn(cmd, cmdArgs, { stdio: 'inherit' })
  for (const signal of (['SIGINT', 'SIGTERM', 'SIGHUP'] as const)) process.on(signal, () => child.kill(signal))
  const code = await new Promise<number>(resolve => {
    child.once('error', error => { console.error(error.message); resolve(127) })
    child.once('exit', (status, signal) => resolve(status ?? (signal ? 128 : 1)))
  })
  const left = strict ? readdirSync(dir) : []
  if (left.length > 0) {
    console.error('\n' + command.join(' ') + ' left ' + left.length + (left.length === 1 ? ' entry' : ' entries') + ' in its temporary directory:')
    for (const name of left.sort()) console.error('  ' + name)
    return code === 0 ? 1 : code
  }
  return code
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2))
