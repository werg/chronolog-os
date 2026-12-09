//! A bounded direct-Wasm command is a reducer invocation. The fact names the intent; its
//! attestation is reusable only for the exact bytes that the fold reads from the shared drive.
//! The same fact's VFS applyFrom part commits selected outputs atomically.
import { derive } from 'chronolog:derive'
import { get, put } from 'chronolog:cas'
import { vfsComponent } from 'chronolog/vfs'
import { base64Decode, base64Encode, utf8Encode } from '../../vm/src/machine-host/bytes.mjs'
import { createReducerContent, guestPath } from './content.mjs'

export const WASM_COMMAND_FORMAT = 'chronolog-wasm-command/v1'
export const WASM_RESULTS_KEPT = 32
const INPUT_FIELDS = new Set(['drive', 'args', 'env', 'stdin', 'stdinPath', 'inputPaths', 'outputs'])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const refuse = code => { throw new Error('WASM_COMMAND_' + code) }
const check = (ok, code = 'INVALID_INPUT') => { if (!ok) refuse(code) }

function absolute(path) {
  check(typeof path === 'string' && path.startsWith('/'), 'INVALID_PATH')
  guestPath(path.slice(1))
  return path
}

function string(value, limit = 4096) {
  check(typeof value === 'string' && !value.includes('\0') && utf8Encode(value).length <= limit)
  return value
}

function fileMap(value, maxFiles) {
  check(object(value) && Object.keys(value).length <= maxFiles)
  return Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([guest, path]) => [guestPath(guest), absolute(path)])
}

function limitsOf(config) {
  const limits = config?.limits
  check(object(limits) && Number.isSafeInteger(limits.maxInputBytes) && limits.maxInputBytes >= 0 &&
    limits.maxInputBytes <= 4 * 1024 * 1024 && Number.isSafeInteger(limits.maxPublishBytes) &&
    limits.maxPublishBytes >= 0 && limits.maxPublishBytes <= 4 * 1024 * 1024 &&
    Number.isSafeInteger(limits.maxFiles) && limits.maxFiles >= 0 && limits.maxFiles <= 32, 'INVALID_CONFIG')
  return limits
}

function run(state, input, tx, ctx) {
  check(object(input) && Object.keys(input).every(k => INPUT_FIELDS.has(k)))
  check(ctx.can('writer', tx.author), 'WRITER_REQUIRED')
  const config = ctx.config
  const fn = config?.derive?.descriptors?.[0]
  check(typeof fn === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(fn), 'NO_DESCRIPTOR')
  check(typeof config.drive === 'string' && config.drive.length > 0, 'INVALID_CONFIG')
  check(input.drive === config.drive, 'DRIVE_MISMATCH')
  const limits = limitsOf(config)
  const args = input.args ?? []
  check(Array.isArray(args) && args.length <= 64)
  args.forEach(a => string(a))
  const env = input.env ?? {}
  check(object(env) && Object.keys(env).length <= 64)
  for (const [k, v] of Object.entries(env)) {
    check(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(k))
    string(v)
  }
  check(utf8Encode(JSON.stringify({ args, env })).length <= 16384)
  check(!(input.stdin !== undefined && input.stdinPath !== undefined), 'AMBIGUOUS_STDIN')
  const inputPaths = fileMap(input.inputPaths ?? {}, limits.maxFiles)
  const outputs = input.outputs ?? {}
  check(object(outputs) && Object.keys(outputs).every(k => ['stdout', 'stderr', 'files'].includes(k)))
  const outputFiles = fileMap(outputs.files ?? {}, limits.maxFiles)
  const streamPaths = ['stdout', 'stderr'].filter(k => outputs[k] !== undefined).map(k => [k, absolute(outputs[k])])
  const destinations = [...streamPaths, ...outputFiles].map(([, path]) => path)
  check(new Set(destinations).size === destinations.length &&
    !destinations.some(a => destinations.some(b => a !== b && b.startsWith(a + '/'))), 'OVERLAPPING_OUTPUTS')

  const drive = ctx.topic(config.drive)
  const captured = createReducerContent({ get, put }, { maxBytes: limits.maxInputBytes, maxFiles: limits.maxFiles })
  function readFile(path) {
    absolute(path)
    const stat = vfsComponent.query(drive, { query: 'stat', path })
    check(stat?.kind === 'file', 'INPUT_NOT_FILE')
    check(stat.label == null || stat.label === 'public', 'PRIVATE_INPUT_UNSUPPORTED')
    check(Number.isSafeInteger(stat.size) && stat.size >= 0 && stat.size <= captured.remaining(), 'INPUT_LIMIT')
    const range = vfsComponent.query(drive, { query: 'readRange', path, offset: 0, length: stat.size })
    if (typeof range?.base64 === 'string') {
      const bytes = base64Decode(range.base64)
      check(bytes.length === stat.size, 'INPUT_SIZE')
      return bytes
    }
    check(typeof range?.ref === 'string', 'INPUT_HAS_NO_CONTENT')
    const bytes = createReducerContent({ get, put }, { maxBytes: captured.remaining() }).readBlob(range.ref)
    check(bytes.length === stat.size, 'INPUT_SIZE')
    return bytes
  }
  let stdin
  if (input.stdinPath !== undefined) stdin = readFile(input.stdinPath)
  else {
    const encoded = input.stdin ?? ''
    check(typeof encoded === 'string' && encoded.length <= 4 * Math.ceil(captured.remaining() / 3), 'INPUT_LIMIT')
    stdin = base64Decode(encoded)
    check(base64Encode(stdin) === encoded, 'INVALID_STDIN')
  }
  const stdinRef = captured.putBlob(stdin)
  const files = Object.fromEntries(inputPaths.map(([guest, source]) => [guest, captured.putBlob(readFile(source))]))
  const filesRef = captured.putTree(files)
  const result = derive({
    fn,
    inputs: {
      inputs: { files: filesRef, stdin: stdinRef },
      params: { args, env, intentId: tx.opId, authorTimestampMs: tx.authorTimestampMs, pageRoots: [] },
    },
    // Every observable process input is in the invocation, so unrelated drive edits cost no run.
    context: null,
  })
  if (result.rejected !== undefined) return { ok: false, code: result.rejected }
  check(result.format === 'chronolog-wasi-process-result/v1', 'INVALID_RESULT')
  const published = createReducerContent({ get, put }, { maxBytes: limits.maxPublishBytes, maxFiles: limits.maxFiles })
  const resultFiles = outputFiles.length === 0 ? null : published.readTree(result.filesRef)
  const commands = []
  function write(path, ref) {
    commands.push({
      command: 'writeFile',
      arguments: { path, base64: base64Encode(published.readBlob(ref)), concurrency: 'strict-cas', label: 'public' },
    })
  }
  for (const [stream, path] of streamPaths) write(path, result[stream + 'Ref'])
  for (const [guest, path] of outputFiles) {
    check(Object.hasOwn(resultFiles, guest), 'OUTPUT_NOT_FOUND')
    write(path, resultFiles[guest])
  }
  return {
    ok: true,
    state: {
      format: WASM_COMMAND_FORMAT,
      commands: (state?.commands ?? 0) + 1,
      results: [...(state?.results ?? []), {
        operationId: tx.operationId, opId: tx.opId, factId: tx.factId ?? tx.opId, author: tx.author, result,
      }].slice(-WASM_RESULTS_KEPT),
      driveOutput: { opId: tx.opId, commands },
    },
  }
}

export default {
  reduce(state, tx, ctx) {
    const command = typeof tx.intent === 'string' ? tx.intent : tx.payload?.action
    if (command !== 'run') return { ok: false, code: 'wasm:unknown_command' }
    try { return run(state, tx.payload, tx, ctx) } catch (error) {
      if (typeof error?.message === 'string' && error.message.startsWith('WASM_COMMAND_')) {
        return { ok: false, code: 'wasm:' + error.message.slice('WASM_COMMAND_'.length).toLowerCase() }
      }
      if (error?.message === 'WASM_CONTENT_INVALID' || error?.message === 'BASE64_INVALID') {
        return { ok: false, code: 'wasm:invalid_content' }
      }
      throw error
    }
  },
  query(state, query) {
    if (query?.query === 'result') {
      if (typeof query.factId === 'string') return state?.results.find(r => r.factId === query.factId) ?? null
      if (typeof query.opId === 'string') return state?.results.find(r => r.opId === query.opId) ?? null
      return null
    }
    return state ?? null
  },
}
