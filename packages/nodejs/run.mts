// run.mts <program.wasm> [-p name=folder]… [-e K=V]… [-m MiB] [-f fuel] [-i file as standard input] [-n times] [-P program=commands] -- arguments: one run of a program on
// Chronolog's kernel, for whoever works on the port. A folder is the package /pkg/<name>/lib, and /pkg/<name> starts the program itself.
// -P program.wasm=sh,ls,…: the commands of the OS's shell, in /bin.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { executeWasiProcV3 } from '@chronolog/materializer'
import { casRef, ContentAddressedStore, MemoryBytesStore, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/records'
const argv = process.argv.slice(2), file = argv.shift()!, pkgs: [string, string][] = [], commands: [string, string][] = [], env: Record<string, string> = { UID: '0', HOME: '/tmp', USER: 'me', PATH: '/usr/bin' }
let mem = 1024, fuel = 20_000_000_000, stdin = '', times = 1
while (argv.length && argv[0] !== '--') { const o = argv.shift(), v = argv.shift()!; if (o === '-p') pkgs.push(v.split('=') as [string, string]); if (o === '-e') { const i = v.indexOf('='); env[v.slice(0, i)] = v.slice(i + 1) } if (o === '-m') mem = +v; if (o === '-f') fuel = +v; if (o === '-P') commands.push(v.split('=') as [string, string]); if (o === '-n') times = +v; if (o === '-i') stdin = readFileSync(v, 'utf8') }
argv.shift()
const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxChunkBytes: 64 << 20 }), t0 = performance.now()
const bytes = new Uint8Array(readFileSync(file)), program = casRef((await putBlobDag(cas, bytes, 'public')).hash)
const packages: Record<string, string> = {}
for (const [name, dir] of pkgs) {
  const files: Record<string, Uint8Array> = {}
  const walk = (at: string) => { for (const n of readdirSync(join(dir, at))) { const p = at ? `${at}/${n}` : n; if (statSync(join(dir, p)).isDirectory()) walk(p); else files[p] = new Uint8Array(readFileSync(join(dir, p))) } }
  walk('')
  const { ref: libRoot } = await putTreeDag(cas, files, 'public')
  const names = name === 'node' ? ['node', 'npm', 'npx'] : [name]
  const { ref } = await putPackageDag(cas, { runtime: 'wasi-proc-v3', files: { [`bin/${name}.wasm`]: bytes }, tool: { bin: Object.fromEntries(names.map(command => [command, `bin/${name}.wasm`])), libRoot, limits: { maxMemoryBytes: mem * 1048576 } } } as never, 'public')
  for (const command of names) packages[command] = ref
}
for (const [file, names] of commands) for (const name of names.split(',')) {
  packages[name] = (await putPackageDag(cas, { runtime: 'wasi-proc-v3', files: { 'bin/sh.wasm': new Uint8Array(readFileSync(file)) }, tool: { bin: { [name]: 'bin/sh.wasm' }, limits: { maxMemoryBytes: 64 << 20 } } } as never, 'public')).ref
}
// The same store: the two packages only declare it apart
const run = () => executeWasiProcV3({ cas: cas as unknown as Parameters<typeof executeWasiProcV3>[0]['cas'], partition: 'public', context: {}, inputs: { args: ['node', ...argv], cwd: '/tmp', env, ...(stdin ? { stdin } : {}) },
  descriptor: { format: 'chronolog-wasi-process-descriptor/v4', profile: 'wasi-proc-v3', program, packages, maxMemoryBytes: mem * 1048576, maxFuel: fuel, processes: 'posix-processes-v1' } as never })
// Runs before the last only say how long they took: what a page that has the program already waits for
for (; times > 1; times--) { const t = performance.now(); await run(); console.error(`run ${(performance.now() - t).toFixed(0)} ms`) }
const t1 = performance.now(), { output } = await run()
const o = output as Record<string, unknown>
if (o.stdoutRef) { const { readBlobDag } = await import('@chronolog/records'); process.stdout.write(Buffer.from(await readBlobDag(cas, String(o.stdoutRef).replace('cas:sha256-', '') as never, 'public' as never) as Uint8Array)) } else process.stdout.write(String(o.stdout ?? '')); process.stderr.write(String(o.stderr ?? ''))
const { stdout, stderr, commands: _, ...rest } = o
process.exitCode = o.rejected ? 1 : Number(o.exitCode ?? 1)
console.error(`[${o.exitCode ?? o.rejected}] put ${(t1 - t0).toFixed(0)} ms, run ${(performance.now() - t1).toFixed(0)} ms`, JSON.stringify(rest).slice(0, 600))
