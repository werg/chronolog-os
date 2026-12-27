#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// How many ordinary commands have a run that Wasm-native proofs can show, and why the others have none.
//   node scripts/provable-commands.ts record <folder> [<kind>...]   runs the commands in one system and keeps their runs with the content they need (about 1 GB)
//   node scripts/provable-commands.ts check <folder> --chronolog <checkout> [--only <text>]
// `check` takes each run through the recorder of that checkout (packages/materializer) and its reference (proofs/system), both built from source. A command counts
// if both give the run the same name. It makes no proof. Recorded once, the runs serve for later checkouts as long as the format of a run's inputs stays.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { COMMANDS, SETUP } from './provable-commands-list.ts'

const { positionals: [mode, folder, ...kinds], values } = parseArgs({ allowPositionals: true, options: { chronolog: { type: 'string' }, only: { type: 'string' }, part: { type: 'string' }, reference: { type: 'string' } } })
if (folder === undefined || (mode !== 'record' && mode !== 'check') || (mode === 'check' && values.chronolog === undefined)) {
  console.error('usage: node scripts/provable-commands.ts record <folder> [<kind>...] | check <folder> --chronolog <checkout> [--only <text>]')
  process.exit(2)
}
const dir = resolve(folder), nodes = join(dir, 'nodes'), runs = join(dir, 'runs')
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300)

async function record(): Promise<void> {
  const { createLog, createLogIdentity, LogApplicationSession, LogService } = await import('@chronolog/peer-session')
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel')
  const { claimOsAccount, createOs, runOnOs } = await import('../packages/wasm-os/src/os.ts')
  const { recordsOf } = await import('../packages/wasm-os/src/run-record.ts')
  const { quickSettlement } = await import('../tests/helpers.ts')
  mkdirSync(nodes, { recursive: true })
  mkdirSync(runs, { recursive: true })
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }), identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity, creatorAccountId: 'owner', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }] })
  const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' }, attest: 'all' } })
  await app.sync()
  await createOs(app, { name: 'dev' })
  await claimOsAccount(app, { name: 'dev', accountName: 'ada' })
  const { cas } = app
  const saved = new Set<string>()
  async function run(kind: string, i: number, cmd: string): Promise<void> {
    const id = `${kind}-${String(i).padStart(2, '0')}`, operationId = `provable.${id}`
    let said: string
    try {
      const done = await runOnOs(app, { name: 'dev', cmd, operationId, ephemeral: 'never', maxFuel: 60_000_000_000 })
      said = `exit ${done.result?.exitCode ?? done.code}`
      if (kind === 'setup') return
      const kept = await app.query('os/dev', { query: 'result', operationId }) as { factId?: string, opId?: string } | null
      const records = kept?.factId === undefined ? [] : await recordsOf(app, { factId: kept.factId, ...(kept.opId === undefined ? {} : { intentId: kept.opId }) })
      said += `, ${records.length} run${records.length === 1 ? '' : 's'}`
      for (const [k, made] of records.entries()) writeFileSync(join(runs, `${id}${k > 0 ? `.${k}` : ''}.json`), JSON.stringify({ cmd, record: made.record }))
      for (const hash of cas.listKnownHashes()) {
        if (saved.has(hash)) continue
        const node = existsSync(join(nodes, hash)) ? undefined : await cas.get(hash, 'any')
        if (node === null) continue
        saved.add(hash)
        if (node === undefined) continue
        const count = Buffer.alloc(4)
        count.writeUInt32LE(node.links.length)
        writeFileSync(join(nodes, hash), Buffer.concat([count, Buffer.from(node.links.join(''), 'hex'), node.bytes]))
      }
    } catch (error) { said = message(error) }
    console.log(`${id}: ${said} | ${cmd.slice(0, 100)}`)
  }
  for (const [i, cmd] of SETUP.entries()) await run('setup', i, cmd)
  for (const kind of kinds.length > 0 ? kinds : Object.keys(COMMANDS)) for (const [i, cmd] of (COMMANDS[kind] ?? []).entries()) await run(kind, i, cmd)
  await app.close()
}

interface Checked { readonly id: string, readonly cmd: string, readonly why: string | null }
const OTHER_NAME = 'THE REFERENCE GIVES IT ANOTHER NAME'

/** Why a run counts for nothing, short enough to be counted: without paths and keys. */
const reasonOf = (text: string): string => text.replace(/^(?:Error: "?|HOST_FAULT: )/u, '').replace(/((?:large_answer|answer_order)):.*/su, '$1').replace(/\/(?:pkg|mnt|usr|bin|etc)\/\S+/gu, '<path>').split('\n')[0]!.slice(0, 140)

/** One part of the check, in a process of its own: one line of JSON for each run. */
async function checkPart(part: number, parts: number, reference: string): Promise<void> {
  // Bundled from that checkout's sources, whose types are not this repository's
  const { runWasiProcessForProof, readWasiProcV3Descriptor, ContentAddressedStore, MemoryBytesStore, canonicalJson } = await import(pathToFileURL(join(dir, 'recorder.mjs')).href)
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  /** Bring a kept node into the store. */
  const pull = (hash: string): boolean => {
    if (cas.getSyncView(hash, 'any') !== null) return true
    const file = join(nodes, hash)
    if (!existsSync(file)) return false
    const bytes = readFileSync(file), end = 4 + 32 * bytes.readUInt32LE(0)
    const links = Array.from({ length: (end - 4) / 32 }, (_, i) => bytes.subarray(4 + 32 * i, 36 + 32 * i).toString('hex'))
    cas.putSync(new Uint8Array(bytes.subarray(end)), links, 'public')
    return true
  }
  const store: object = new Proxy(cas, {
    get(target, key) {
      if (key === 'ensureLoaded') return async (hash: string) => pull(hash)
      if (key === 'ensureLoadedMany') return async (hashes: readonly string[]) => hashes.map(pull)
      if (key === 'readAhead') return async () => 0
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value !== 'function') return value
      return (...args: unknown[]): unknown => {
        const [asked] = args
        if (key === 'getMany') for (const one of asked as Iterable<string | { hash: string }>) pull(typeof one === 'string' ? one : one.hash)
        else if ((key === 'getSync' || key === 'getSyncView' || key === 'get') && typeof asked === 'string') pull(asked)
        return Reflect.apply(value, target, args)
      }
    },
  })
  const modules = join(dir, 'modules'), files = readdirSync(runs).filter(name => name.includes(values.only ?? '')).sort().filter((_, i) => i % parts === part)
  for (const file of files) {
    const { cmd, record } = JSON.parse(readFileSync(join(runs, file), 'utf8'))
    let why: string | null = null
    try {
      const answers = new Map(record.answers.map(({ topic, query, ...said }: { topic: string, query: unknown }) => [canonicalJson([topic, query]), said]))
      const run = await runWasiProcessForProof({
        cas: store, descriptor: await readWasiProcV3Descriptor(store, record.fn, 'any'), inputs: record.inputs, context: record.context, partition: 'public',
        queryTopic: async (topic: string, query: unknown) => {
          const answer = answers.get(canonicalJson([topic, query]))
          if (answer === undefined) throw new Error(`no recorded answer of ${topic}`)
          return answer
        },
        moduleName(ref: string, bytes: Uint8Array) {
          const name = ref.slice(-64)
          if (!existsSync(join(modules, name))) writeFileSync(join(modules, name), bytes)
          return `../modules/${name}`
        },
      })
      const request = join(dir, 'requests', file)
      writeFileSync(request, JSON.stringify(run.input))
      const said = spawnSync(reference, [request], { encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 28 })
      if (said.error !== undefined) why = `reference: ${said.error.message}`
      else if (said.status !== 0) why = `reference: ${reasonOf((said.stderr || said.stdout).trim())}`
      else if (said.stdout.trim() !== Buffer.from(run.journal).toString('hex')) why = OTHER_NAME
    } catch (error) { why = reasonOf(message(error)) }
    console.log(JSON.stringify({ id: file.replace('.json', ''), cmd, why } satisfies Checked))
  }
}

async function check(checkout: string): Promise<void> {
  const from = (path: string) => JSON.stringify(join(checkout, 'packages', path))
  const entry = join(dir, 'recorder-entry.ts')
  for (const name of ['modules', 'requests']) mkdirSync(join(dir, name), { recursive: true })
  writeFileSync(entry, [
    `export { runWasiProcessForProof } from ${from('materializer/src/wasi-process-run.ts')}`, `export { readWasiProcV3Descriptor } from ${from('materializer/src/wasi-proc-v3.ts')}`,
    `export { ContentAddressedStore, MemoryBytesStore } from ${from('records/src/index.ts')}`, `export { canonicalJson } from ${from('protocol/src/index.ts')}`, '',
  ].join('\n'))
  execFileSync(join(checkout, 'node_modules/.bin/esbuild'), [entry, '--bundle', '--platform=node', '--format=esm', '--target=node24', `--outfile=${join(dir, 'recorder.mjs')}`, '--log-level=warning', '--loader:.wasm=file',
    '--banner:js=import{createRequire as __r}from"node:module";const require=__r(import.meta.url);'], { stdio: 'inherit' })
  const cwd = join(checkout, 'proofs/system'), build = ['build', '--release', '-p', 'chronolog-wasi-proof-core', '--features', 'reference', '--bin', 'run']
  execFileSync('cargo', build, { cwd, stdio: 'inherit' })
  const { target_directory: target } = JSON.parse(execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], { cwd, encoding: 'utf8', maxBuffer: 1 << 26 })) as { target_directory: string }
  const parts = 4, started = performance.now()
  const outputs = await Promise.all(Array.from({ length: parts }, (_, part) => new Promise<string>((done, failed) => {
    const child = spawn(process.execPath, [import.meta.filename, 'check', dir, '--chronolog', checkout, '--part', `${part}/${parts}`, '--reference', join(target, 'release/run'), ...(values.only === undefined ? [] : ['--only', values.only])],
      { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => { out += text })
    child.on('error', failed).on('close', code => { if (code === 0) done(out); else failed(new Error(`part ${part} ended with ${code}`)) })
  })))
  const rows = outputs.flatMap(out => out.split('\n').filter(Boolean).map(line => JSON.parse(line) as Checked)).sort((a, b) => (a.id < b.id ? -1 : 1))
  writeFileSync(join(dir, 'checked.json'), JSON.stringify(rows, null, 1) + '\n')
  const shown = rows.filter(row => row.why === null), reasons = Map.groupBy(rows.filter(row => row.why !== null), row => row.why!)
  console.log(`${shown.length} of ${rows.length} runs have one name by runtime and reference (${Math.round((performance.now() - started) / 1000)} s; each in ${join(dir, 'checked.json')})`)
  for (const [why, of] of [...reasons].sort(([, a], [, b]) => b.length - a.length)) console.log(`${String(of.length).padStart(4)}  ${why}: ${of.slice(0, 4).map(row => row.cmd.slice(0, 50)).join(' ;; ')}`)
  // A refusal is a limit. Two names for one run are a fault
  if (rows.some(row => row.why === OTHER_NAME)) process.exitCode = 1
}

if (mode === 'record') await record()
else if (values.part !== undefined) {
  const [part, parts] = values.part.split('/').map(Number) as [number, number]
  await checkPart(part, parts, values.reference!)
} else await check(resolve(values.chronolog!))
process.exit()
