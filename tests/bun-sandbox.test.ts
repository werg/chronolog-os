// SPDX-License-Identifier: MIT
// The image's Bun in a terminal of an OS: programs in TypeScript, child processes and a server, the tests it runs, and an error's exit code.
import assert from 'node:assert/strict'
import test from 'node:test'
import { preinstalledJobs } from '../packages/wasm-os/src/os.ts'
import { openJobOs, plain } from './job-helpers.ts'
import { present } from './present.ts'

type Proc = import('../packages/wasm-os/src/shapes.ts').ProcRecord

test('Bun runs TypeScript, WebAssembly, child processes, a server and tests', { timeout: 900_000 }, async t => {
  // The image as people have it: Bun as a job, and as the command that its child processes are
  const g = await openJobOs(t, preinstalledJobs, { os: {} })
  let n = 0
  const bun = async (...args: string[]) => {
    const pid = `bun-${n++}`, end = present(await g.settle(pid, await g.exec(['bun', ...args], pid) as Awaited<ReturnType<typeof g.proc>> | null)) as unknown as Proc
    return { status: end.status, exitCode: end.exitCode, stdout: plain(end.stdout).trim() }
  }
  const ended = (stdout: string) => ({ status: 'exited', exitCode: 0, stdout })

  assert.deepEqual(await bun('-e', 'console.log(6 * 7)'), ended('42'))

  // Decorators need a file of Bun's own, and the answer is the smallest module that exports a function
  assert.deepEqual(await bun('-e', "console.log(await Bun.write('/mnt/answer.wasm', Buffer.from('AGFzbQEAAAABBQFgAAF/AwIBAAcFAQFhAAAKBgEEAEEqCw==', 'base64')))"), ended('34'))
  await g.writeFile('/tsconfig.json', '{ "compilerOptions": { "experimentalDecorators": true } }')
  await g.writeFile('/app.ts', `
import source answer from './answer.wasm'
const loud = (_: object, __: string, d: PropertyDescriptor) => ({ ...d, value() { return d.value.call(this) + '!' } })
class Greeting { @loud hello(): string { return 'hello' } }
const server = Bun.serve({ port: 0, fetch: async request => new Response((await request.text()).toUpperCase()) })
const served = await (await fetch(server.url, { method: 'POST', body: 'served' })).text()
await server.stop(true)
const child = Bun.spawn([process.execPath, '-e', 'console.log("child of", process.ppid === ' + process.pid + ')'])
console.log(new Greeting().hello(), (new WebAssembly.Instance(answer).exports.a as () => number)(), served, (await child.stdout.text()).trim(), await child.exited)
`)
  assert.deepEqual(await bun('/mnt/app.ts'), ended('hello! 42 SERVED child of true 0'))

  await g.writeFile('/sum.test.ts', "import { expect, test } from 'bun:test'\ntest('adds', () => { expect(1 + 1).toBe(2) })\ntest('fails', () => { expect(1 + 1).toBe(3) })\n")
  const failed = await bun('test', '/mnt/sum.test.ts')
  assert.deepEqual([failed.status, failed.exitCode], ['exited', 1])
  assert.match(failed.stdout, /\n 1 pass \n 1 fail \n/u)
})
