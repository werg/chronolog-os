// SPDX-License-Identifier: MIT
// fs.watchFile hears of a change and doesn't look by the clock: bun watch-file.ts, in a job (os.mts), whose last line says how many
// steps it took. Waiting 10 s at the end is one of them.
import { mkdirSync, renameSync, rmSync, symlinkSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'

const wrong: string[] = []
const wait = (ms: number): Promise<void> => new Promise(done => { setTimeout(done, ms) })
/** What a watch of `path` says while `does` runs: sizes before and after, 0 for a file that isn't there. */
async function said(path: string, does: (() => void)[], interval = 100): Promise<string> {
  const heard: string[] = [], listener = (now: { size: number }, before: { size: number }): void => { heard.push(`${before.size}>${now.size}`) }
  watchFile(path, { interval }, listener)
  for (const step of [() => {}, ...does]) { step(); await wait(400) }
  unwatchFile(path, listener)
  return heard.join(' ')
}
async function check(what: string, got: Promise<string>, expected: string): Promise<void> { const text = await got; if (text !== expected) wrong.push(`${what}: ${text}`) }

for (const dir of ['/mnt/watched', '/tmp/watched']) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir)
  const file = `${dir}/file`, write = (path: string, text: string) => () => { writeFileSync(path, text) }
  writeFileSync(file, '1')
  await check(`${dir} written`, said(file, [write(file, '22'), write(file, '333')]), '1>2 2>3')
  await check(`${dir} replaced and removed`, said(file, [() => { writeFileSync(`${dir}/new`, '4444'); renameSync(`${dir}/new`, file) }, () => { rmSync(file) }]), '3>4 4>0')
  await check(`${dir} not there yet`, said(`${dir}/a/b/c`, [() => { mkdirSync(`${dir}/a/b`, { recursive: true }) }, write(`${dir}/a/b/c`, '1')]), '0>0 0>1')
  symlinkSync(`${dir}/a/b/c`, `${dir}/link`)
  await check(`${dir} through a link`, said(`${dir}/link`, [write(`${dir}/a/b/c`, '22')]), '1>2')
  await check(`${dir} another file`, said(file, [write(`${dir}/other`, '1')]), '0>0')
}
watchFile('/mnt/watched/a/b/c', { interval: 100 }, () => { wrong.push('nothing changed') })
await wait(10_000)
unwatchFile('/mnt/watched/a/b/c')
console.log(wrong.length === 0 ? 'watch-file ok' : wrong.join('\n'))
process.exitCode = wrong.length === 0 ? 0 : 1
