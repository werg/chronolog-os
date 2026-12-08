// Per-operation TendrilMachine latency benchmark (real Linux + Alpine; native daemon Jet).
// Usage: node tests/sandbox-bench.mjs [riscv64|arm64] [--no-golden]
import { performance } from 'node:perf_hooks'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { createOsTestSession } from './helpers.mjs'

const arch = process.argv[2] ?? 'riscv64'
const useGoldenCache = !process.argv.includes('--no-golden')
const { app } = await createOsTestSession()
const vm = new TendrilMachine({ id: `bench-${arch}`, app, arch, timeWarp: process.argv.includes('--warp') })
const stats = { arch, timeWarp: process.argv.includes('--warp') }
const timed = async (name, fn) => {
  const t = performance.now()
  const r = await fn()
  stats[name] = Math.round(performance.now() - t)
  return r
}
try {
  const boot = await timed('startMs', () => vm.start({ useGoldenCache }))
  stats.goldenCacheHit = Boolean(boot.goldenCacheHit)
  await timed('execTrueMs', () => vm.exec({ cmd: 'true' }))
  await timed('execTrue2Ms', () => vm.exec({ cmd: 'true' }))
  await timed('execVfsWriteMs', () => vm.exec({ cmd: 'echo hi > /mnt/bench.txt && cat /mnt/bench.txt' }))
  await timed('execPythonMs', () => vm.exec({ argv: ['python3', '-c', 'print(sum(range(10**5)))'] }))
  await timed('execSleep1Ms', () => vm.exec({ cmd: 'sleep 1' }))
  const cp = await timed('checkpointMs', () => vm.checkpoint({ label: 'bench' }))
  await timed('rewindMs', () => vm.rewind(cp.checkpointRoot))
  await timed('hibernateMs', () => vm.hibernate())
  await timed('wakeExecMs', () => vm.exec({ cmd: 'true' }))
  const f = await timed('forkMs', () => vm.fork({ id: 'bench-fork', branchId: 'b' }))
  await timed('forkExecMs', () => f.machine.exec({ cmd: 'true' }))
  await f.machine.close()
} finally {
  await vm.close()
  await app.close()
}
const total = Object.entries(stats).filter(([k]) => k.endsWith('Ms')).reduce((s, [, v]) => s + v, 0)
console.log(JSON.stringify({ ...stats, totalMs: total }))
