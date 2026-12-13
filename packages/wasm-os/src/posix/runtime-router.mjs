import { fail } from './common.mjs'

const WASI = 'wasi-proc-v3'
/** Package runtime (registry `runtime`) -> execution backend. */
export const RUNTIME_BACKENDS = Object.freeze({ 'wasi-proc-v3': WASI, 'linux-rv64-static': 'linux-rv64' })
export function backendForRuntime(runtime) {
  if (!Object.hasOwn(RUNTIME_BACKENDS, runtime)) throw new Error(`RUNTIME_UNSUPPORTED:${runtime}`)
  return RUNTIME_BACKENDS[runtime]
}
export function executionPolicy(value = 'auto') {
  if (!['auto', 'wasm-only', 'linux-rv64', 'linux-arm64'].includes(value)) fail('EINVAL')
  return value
}

export function inspectBinaryFormat(bytes) {
  if (bytes[0] === 0 && bytes[1] === 97 && bytes[2] === 115 && bytes[3] === 109) return { format: 'wasm' }
  if (bytes[0] === 127 && bytes[1] === 69 && bytes[2] === 76 && bytes[3] === 70) {
    if (bytes.length < 20 || bytes[4] !== 2 || bytes[5] !== 1) fail('ENOEXEC')
    const machine = bytes[18] | bytes[19] << 8
    if (machine !== 243 && machine !== 183) fail('ENOEXEC')
    return { format: 'elf', arch: machine === 243 ? 'rv64' : 'arm64' }
  }
  if (bytes[0] === 35 && bytes[1] === 33) {
    const line = new TextDecoder().decode(bytes.subarray(2, 258)).split('\n')[0].trim()
    if (!line || line.includes('\0')) fail('ENOEXEC')
    const parts = line.split(/[ \t]+/u)
    if (parts[0] === '/usr/bin/env') parts.shift()
    if (!parts.length) fail('ENOEXEC')
    return { format: 'script', interpreter: parts[0], args: parts.slice(1) }
  }
  fail('ENOEXEC')
}

export function resolveExecutionBackend({ bytes, policy = 'auto', requiresKernel = false, kernelArch = 'rv64' }) {
  executionPolicy(policy)
  const { format, arch } = inspectBinaryFormat(bytes)
  if (format === 'script') fail('ENOEXEC') // resolve the interpreter first
  if (policy === 'wasm-only' && (arch || requiresKernel)) fail('EACCES')
  if (policy.startsWith('linux-')) {
    if (arch && policy !== 'linux-' + arch) fail('ENOEXEC')
    return { backend: policy, reason: 'policy' }
  }
  if (arch) return { backend: 'linux-' + arch, reason: 'elf' }
  if (requiresKernel) {
    if (!['rv64', 'arm64'].includes(kernelArch)) fail('EINVAL')
    return { backend: 'linux-' + kernelArch, reason: 'kernel-required' }
  }
  return { backend: WASI, reason: 'native-wasi' }
}

/** Dispatch to the already bound OS or VM topic. Paths must name files in
 * the same mounted namespace on that backend. No host PATH or shell eval. */
export function createUnifiedLauncher({ app, vfs, runOnOs, runOnMachine, names = {}, env = {},
  policy = env.CHRONOLOG_EXECUTION_BACKEND, kernelArch = 'rv64' }) {
  const selected = executionPolicy(policy)
  function find(command, requiresKernel) {
    const explicit = command.includes('/')
    const paths = explicit ? [command] : (env.PATH ?? '/bin:/usr/bin').split(':').map(dir => dir + '/' + command)
    const linux = selected.startsWith('linux-') ? selected : requiresKernel ? 'linux-' + kernelArch : null
    let fallback
    for (const path of paths) {
      if (!vfs.has(path)) continue
      const bytes = vfs.read(path, 0, 258)
      const info = inspectBinaryFormat(bytes)
      const candidate = { path, bytes, info }
      if (explicit || info.format === 'script' || (linux ? linux === 'linux-' + info.arch : info.format === 'wasm')) return candidate
      fallback ??= candidate
    }
    return fallback ?? fail('ENOENT')
  }
  return async function launch({ argv, requiresKernel = false, operationId, authorTimeMs, stdin, cwd }) {
    if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string') ||
        typeof operationId !== 'string' || !operationId || !Number.isSafeInteger(authorTimeMs)) fail('EINVAL')
    const seen = new Set()
    let target
    for (;;) {
      const { path, bytes, info } = find(argv[0], requiresKernel)
      if (seen.has(path) || seen.size >= 8) fail('ELOOP')
      seen.add(path)
      if (info.format !== 'script') {
        argv = [path, ...argv.slice(1)]
        target = resolveExecutionBackend({ bytes, policy: selected, requiresKernel, kernelArch })
        break
      }
      argv = [info.interpreter, ...info.args, path, ...argv.slice(1)]
    }
    const run = target.backend === WASI ? runOnOs : runOnMachine
    if (!run) fail('ENOTSUP')
    const name = names[target.backend] ?? target.backend
    const outcome = await run(app, { name, operationId, authorTimeMs, argv, stdin, env, cwd })
    if (!outcome.result) throw new Error(outcome.code ?? 'EXECUTION_NOT_SETTLED')
    const { stdout, stderr, exitCode } = outcome.result
    return { ...target, stdout, stderr, exitCode, receipt: outcome.receipt ?? { operationId, name, result: outcome.result } }
  }
}
