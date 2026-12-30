// SPDX-License-Identifier: MIT
// A program that a terminal starts itself, with no shell between, begins in the terminal's directory: every run
// begins in `/`, and its first program goes where PWD says (start-directory.c, `start_directory` of chronolog-proc-sdk).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.ts'
import { jobProgram } from '../packages/image/program.ts'
import { openJobOs, plain } from './job-helpers.ts'
import { present } from './present.ts'

const toolPaths: Record<string, string> = {
  js: new URL('../packages/wasm-os-tools/artifacts/js.wasm', import.meta.url).pathname,
  jq: resolve(PREINSTALLED_DIR, 'artifacts/jq/bin/jq'),
  sqlite3: resolve(PREINSTALLED_DIR, 'artifacts/sqlite/bin/sqlite3'),
}
const tool = (name: string) => jobProgram(new Uint8Array(readFileSync(present(toolPaths[name]))))

test('a program started by a terminal finds the files of its directory by their short names', { timeout: 240_000 }, async t => {
  const g = await openJobOs(t, async cas => Object.fromEntries(await Promise.all(Object.entries({ js: 'js', sqlite3: 'sqlite3', jq: 'jq' })
    .map(async ([command, name]) => [command, { descriptor: await putJobProgram(cas, await tool(name)), argv: [command] }]))))
  const made = await (await g.app.submit({ updates: [{ topic: 'vfs', command: 'mkdir', input: { command: 'mkdir', arguments: { path: '/work' } } }] })).materialized()
  assert.equal(made.outcome, 'accepted', made.rejectionCode ?? undefined)
  await g.writeFile('/work/a.json', '{"n":7}')
  const says = async (argv: string[], pid: string) => {
    const proc = present(await g.settle(pid, await g.exec(argv, pid, { cwd: '/mnt/work' }) as Awaited<ReturnType<typeof g.proc>>))
    return [proc.status, plain(proc.stdout).trim()]
  }
  assert.deepEqual(await says(['js', '-p', "process.cwd() + ' ' + require('fs').readFileSync('a.json', 'utf8')"], 'j'), ['exited', '/mnt/work {"n":7}'])
  assert.deepEqual(await says(['jq', '.n', 'a.json'], 'q'), ['exited', '7'])
  assert.deepEqual(await says(['sqlite3', '-list', 'a.db', 'create table t(n); insert into t values(8); select n from t'], 's'), ['exited', '8'])
  assert.equal(present(await g.file('/work/a.db')).size! > 0, true)
})
