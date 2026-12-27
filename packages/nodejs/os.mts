// os.mts [-a <origin>]… [-t <seconds>] [-v steps|counts] -- <command line>…: a whole OS from this checkout's image, with network, and each line run in its shell as a person
// types it: a job whose requests this process sends (outside.ts), one after the other over one drive. For whoever works on the port: run.mts has the
// kernel alone, so nobody there answers a request. Sites must be named with -a; npm's registry is.
import { existsSync } from 'node:fs'
import { perfCounters } from '@chronolog/peer-session'
import { createOutside } from '../wasm-os/src/outside.ts'
import { openJobOs } from '../../tests/job-helpers.ts'
const argv = process.argv.slice(2), sites = new Set(['https://registry.npmjs.org'])
let limit = 100, steps = false, counts = false
while (argv.length && argv[0] !== '--') { const option = argv.shift(), value = argv.shift() ?? ''; if (option === '-a') sites.add(value); else if (option === '-t') limit = Number(value); else if (option === '-v') { counts = value === 'counts'; steps = counts || value === 'steps' } else throw new Error(`no option ${option}`) }
argv.shift()
if (!existsSync(new URL('../nix-autoport/node.json', import.meta.url))) throw new Error('no Node.js in the image here: scripts/build-node-image.ts --from <the folder of build.sh>, then scripts/build-job-programs.ts --changed')
const ended: (() => unknown)[] = [], from = Date.now(), seconds = () => `${((Date.now() - from) / 1000).toFixed(1)} s`
const os = await openJobOs({ after: run => { ended.push(run) } }, () => ({}), { os: {} })
let sent = 0, bytes = 0
const outside = createOutside(os.app, { owner: 'alice', submitOptions: { attest: true },
  approve: ({ origin }) => { if (sites.has(origin)) return 'origin'; console.error(`refused: ${origin} (-a ${origin})`); return 'denied' },
  onDone: done => { sent++; bytes += done.bytes; if (done.error !== null) console.error(`request ${done.url}: ${done.error}`) }, onError: error => console.error('request:', error) })
outside.start()
let code = 0
for (const [index, line] of argv.entries()) {
  const pid = `line${index}`, started = Date.now(), before = [sent, bytes] as const
  let row = await os.exec(['bash', '-c', line], pid, { permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' } })
  let shown = 0, last = row, at = started, counted = perfCounters()
  console.error(`$ ${line}   (${seconds()})`)
  for (;;) {
    const out = String(row?.stdout ?? '') + String(row?.stderr ?? '')
    if (out.length > shown) { process.stdout.write(out.slice(shown)); shown = out.length }
    if (steps && row?.step !== last?.step) {
      console.error(`${((Date.now() - started) / 1000).toFixed(1)} s step ${String(row?.step)}: ${Date.now() - at} ms, ${((Number(row?.fuelUsed) - Number(last?.fuelUsed)) / 1e6).toFixed(0)} M fuel, then ${String(row?.status)} ${String(row?.waitReason ?? '')}`)
      if (counts) {
        const now = perfCounters(), more = Object.entries(now).map(([name, n]) => [name, n - (counted[name] ?? 0)] as const).filter(([, n]) => n > 0)
        console.error(`  ${more.map(([name, n]) => `${name} ${Number.isInteger(n) ? n : n.toFixed(0)}`).join(', ')}`)
        counted = now
      }
      last = row; at = Date.now()
    }
    if (!row || row.status === 'exited' || row.status === 'killed') break
    if (Date.now() - started > limit * 1000) { console.error(`still ${row.status} (${String(row.waitReason)}) after ${limit} s`); break }
    // Another delivery may have come first: then this step is refused, and the next look finds what it did
    if (row.status === 'yielded' || row.status === 'ready' || Number.isSafeInteger(row.nextDeadlineMs) && Number(row.nextDeadlineMs) <= Date.now()) await os.step(pid).catch(() => null)
    else await new Promise(resolve => setTimeout(resolve, 5))
    row = await os.proc(pid)
  }
  code = row?.status === 'exited' ? row.exitCode ?? 1 : 1
  console.error(`[${code}] ${((Date.now() - started) / 1000).toFixed(1)} s, ${sent - before[0]} requests, ${String(row?.step)} steps, ${((bytes - before[1]) / 1e6).toFixed(1)} MB, fuel ${String(row?.fuelUsed)}`)
}
outside.stop()
for (const run of ended.reverse()) await run()
process.exit(code)
