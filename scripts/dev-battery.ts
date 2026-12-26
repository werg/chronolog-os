// SPDX-License-Identifier: MIT
// Runs the developer sessions of tests/dev-battery/cases.mjs in Chronolog OS and on this Linux machine, and says where
// the two differ and how long and how much fuel each step took.
//   node scripts/dev-battery.mjs [--case name]... [--json out.json] [--show]
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { openScratchLog } from '../packages/wasm-os/src/nix/smoke.ts'
import { ownedTempDir } from './owned-temp-dir.ts'
import { CASES } from '../tests/dev-battery/cases.ts'

const { values } = parseArgs({ options: { case: { type: 'string', multiple: true }, json: { type: 'string' }, show: { type: 'boolean' } } })
const chosen = values.case ? CASES.filter(c => values.case?.includes(c.name)) : CASES
if (!chosen.length) throw Error(`No such case. Cases: ${CASES.map(c => c.name).join(', ')}`)

export type Answer = { stdout: string, exitCode: number, stderr: string }

function onLinux(cmd: string, cwd: string): Answer {
  const run = spawnSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 1 << 26, env: { PATH: process.env.PATH, HOME: cwd, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } })
  return { stdout: run.stdout, stderr: run.stderr, exitCode: run.status ?? 128 }
}

const missing = (name: string) => spawnSync('sh', ['-c', `command -v ${name}`]).status !== 0
const results: { case: string; step: number; same: boolean; ms: number; wasmOps: number | null; code: string | null; cmd: string; want: Answer; got: { stdout: string; stderr: string; exitCode: number; }; }[] = []
const { app } = await openScratchLog(['vfs', 'os/dev', 'procs'])
try {
  const opening = performance.now()
  await createOs(app, { name: 'dev' })
  console.log(`The OS is made in ${Math.round(performance.now() - opening)} ms`)
  for (const { name, needs, steps } of chosen) {
    const absent = needs.filter(missing)
    if (absent.length) throw Error(`${name} needs ${absent.join(', ')} on this machine`)
    const linux = join(ownedTempDir('dev-battery-'), 'project')
    mkdirSync(linux)
    const guest = `/mnt/work/${name}`
    await runOnOs(app, { name: 'dev', cmd: `mkdir -p ${guest}` })
    for (const [index, cmd] of steps.entries()) {
      const want = onLinux(cmd, linux)
      const started = performance.now()
      let ran: Awaited<ReturnType<typeof runOnOs>> | undefined, failure: string | null = null
      try { ran = await runOnOs(app, { name: 'dev', cmd, cwd: guest }) } catch (error) { failure = String((error as Error)?.message ?? error) }
      const ms = Math.round(performance.now() - started)
      const got = { stdout: ran?.result?.stdout ?? '', stderr: failure ?? ran?.result?.stderr ?? '', exitCode: ran?.result?.exitCode ?? -1 }
      const same = got.stdout === want.stdout && got.exitCode === want.exitCode
      results.push({ case: name, step: index + 1, same, ms, wasmOps: ran?.result?.usage?.wasmOps ?? null, code: ran?.code ?? null, cmd, want, got })
      console.log(`${same ? 'same  ' : 'DIFFER'} ${name} ${index + 1}  ${ms} ms  ${ran?.result?.usage?.wasmOps ?? '-'} ops${ran?.code ? `  ${ran.code}` : ''}`)
      if (!same && values.show) {
        console.log(`  $ ${cmd.slice(0, 400).replaceAll('\n', '\n    ')}`)
        console.log(`  linux (${want.exitCode}): ${JSON.stringify(want.stdout.slice(0, 900))}`)
        console.log(`  os    (${got.exitCode}): ${JSON.stringify(got.stdout.slice(0, 900))}\n  stderr: ${JSON.stringify(got.stderr.slice(0, 500))}`)
      }
    }
  }
} finally {
  await app.close()
}
const differ = results.filter(r => !r.same)
console.log(`${results.length - differ.length} of ${results.length} steps answer as Linux does`)
if (values.json) writeFileSync(values.json, JSON.stringify(results, null, 1))
process.exitCode = differ.length ? 1 : 0
