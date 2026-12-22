import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { resolve } from 'node:path'

const cwd = import.meta.dirname
const library = /** @type {Partial<Record<NodeJS.Platform, string>>} */ ({ linux: 'libchronolog_wasi_jet.so', darwin: 'libchronolog_wasi_jet.dylib' })[process.platform]
if (!library) throw new Error('WASI_JET_PLATFORM_UNSUPPORTED')
const env = { ...process.env }
if (process.platform === 'darwin') env.RUSTFLAGS = (env.RUSTFLAGS ?? '') + ' -C link-arg=-undefined -C link-arg=dynamic_lookup'
execFileSync('cargo', ['build', '--release', '--locked'], { cwd, env, stdio: 'inherit' })
copyFileSync(resolve(cwd, env.CARGO_TARGET_DIR ?? 'target', 'release', library),
  resolve(cwd, 'wasmtime-' + process.platform + '-' + process.arch + '.node'))
