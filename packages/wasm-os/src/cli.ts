#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { open as openFile, readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises'
import { parseArgs, isDeepStrictEqual } from 'node:util'
import { resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

export type Session = import('./shapes.ts').Session
/** a manifest that asks for a signed Core preset */
export type CoreManifest = import('./env.ts').EnvManifest & { corePreset?: string, requireCore?: boolean }

const help = `chronolog env init [--preset web|python|coding|data|systems|full|minimal] [--channel core]
  [--execution-policy auto|wasm-only]
chronolog env search [word...]                     what can be added: converted nixpkgs packages and built-in tools
chronolog env add <package...> [--apply --session host.mjs]
  figlet or nixpkgs:figlet, pypi:rich, npm:nanoid, starter:rg, oci://...; writes the manifest and the lock
chronolog env remove <package...> [--apply --session host.mjs]
chronolog env list
chronolog env apply --session host.mjs [--os dev] [--prune]   (locks a new or changed manifest itself)
chronolog env diff --session host.mjs [--os dev] [--prune]    (what apply would change)
chronolog env lock [--session host.mjs] [--precompile]
chronolog pkg import <oci://...|pypi:name==version|npm:name@range> --name mount [--session host.mjs]
chronolog pkg publish --name starterMount --channel core --session host.mjs
chronolog pkg convert <nixpkgs attr> [--target wasi|wasi-posix] [--channel core --session host.mjs]   (needs Nix)
chronolog pkg check <nixpkgs attr>...                    (a guess without a build; needs Nix and a Chronolog OS checkout)
chronolog pkg attest <release name> --channel core --session host.mjs   (rebuild, compare, say so)
chronolog os network [ask | any | <site>...] --session host.mjs [--os dev]   (which sites everybody's programs may use: npm,
  pypi, github, dev-registries, a host, *.a.host; ask: whoever started the program is asked; without one: what holds now)
chronolog os stopped --session host.mjs                  the commands the page stands still at, and who may take them back
chronolog os take-back <fact id> --session host.mjs [--yes]   (drops that command for everyone; cannot be undone)
chronolog run export <operation id> --session host.mjs [--os dev] [--out run.json]   (all that one command's run needs)
chronolog run check <run.json> [--fuel N] [--session host.mjs]   (runs it again; --session: a store that has the OS image)
chronolog run <module.wasm|starter-package> [args...] [--in file] [--fuel N] [--memory MB] [--out file] [-- args...]   (here;
  what starts with a dash and is for the program goes after --; --in - reads standard input; --out takes what it prints)
chronolog run <module.wasm|starter-package> [args...] --on <member> --session host.mjs [--within 1h] [--check 0.02]
  [--public] [--relay] [--yes] [--topic builders]        (there: that member runs it, and nobody else. Sealed to them unless
  --public; says who can read it before it is sent. --check: how likely this device runs it again to compare.
  --relay: only if the session goes through a relay)
chronolog run fetch <request id> --session host.mjs [--out file]   (waits for the output of a request made before)
chronolog run <module.wasm> <function> --private --with <a>,<b>,<c> --secret u64*16,u32 --output u64 --in hidden.bin --session host.mjs
  [--public-in file] [--redos 2] [--fuel N] [--relay] [--yes] [--out file]   (those three run it on shares of the input. None of them
  can read it alone, any two together can. --secret, --output: the numbers in the input and what comes out, lowest byte first)
chronolog run fetch <request id> --private --session host.mjs [--out file]
chronolog every <1h> <module.wasm|starter-package> [args...] --on <member> [--standby <member>]... --session host.mjs
  [--in file] [--for 30d] [--grace 1h] [--carry] [--fuel N] [--memory MB] [--relay] [--yes]   (they run it again and again while
  you are away, sealed to them; who stands by steps in. --carry: what it writes to /mnt/carry the next one finds in /pkg/slot/carry)
  [--ask '<name>=POST https://…']... [--asks 1] [--with-key <name>]...   (what the program may ask by /dev/http, and how often in one
  run; no other address is asked. --with-key: with the key that whoever runs it keeps for that site. Options of the program after --)
chronolog every change <module.wasm|starter-package> [args...] --row <path as JSON> [--domain </>] [--log <id>] [--limit 24/1d] --on <member> ...
  (they run it when that row of a log's signed state has another value, so many times at most)
chronolog every fetch <task id> --session host.mjs [--out file]   (what it has brought so far; --out: what the last one printed)
chronolog every end <task id> --session host.mjs
chronolog serve --executor --session host.mjs [--max-fuel N] [--parallel N] [--memory MB] [--no-checks] [--part 0.02] [--new-key]
chronolog serve --checker --session host.mjs [--part 0.02]   (runs again what is disputed, and some of the others' public runs)
chronolog serve --split --session host.mjs [--provider name] [--max-fuel N] [--max-traffic MB] [--new-key]   (takes a seat in runs
  with --private; --executor can stand beside it. --provider: whose machine this is)
chronolog serve --split --leave --session host.mjs       (this device isn't asked for a seat any more)
chronolog zk check [--stdin file] [--env K=V]... [--fuel N] [--memory N] -- <module.wasm|starter-package> [args...]
  (whether this run can be proved: runs it, without the proving, and prints what a proof would say)
chronolog zk prove [--stdin file] [--env K=V]... [--fuel N] [--memory N] [--place hex] [--salt hex --open field...]
  [--out proof.json] -- <module.wasm|starter-package> [args...]
  (--salt, 32 random bytes, hides the run but for the fields that --open names)
chronolog zk verify <bundle.json> [--place hex] [--trust hex]
  [--run run.json]                                       (whether it proves what this recorded run claims)
  (check and prove also take --run run.json, from "chronolog run export", in place of a program, and --prover <path>
  to the machine's chronolog-wasm-native-prover for runs that use files, packages or processes; else CHRONOLOG_WASM_NATIVE_PROVER)
Options: --manifest path --lock path --store path`
const encode = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'))

function parseZkEnv(entries: string[] | undefined): Record<string, string> {
  return Object.fromEntries((entries ?? []).map(kv => {
    const at = kv.indexOf('=')
    if (at <= 0) throw new Error(`ZK_ENV_INVALID:${kv}`)
    return [kv.slice(0, at), kv.slice(at + 1)]
  }))
}

function parsePositiveSafeInt(raw: string, flag: string): number {
  if (!/^[0-9]+$/u.test(raw)) {
    throw new Error(`ZK_CLI_INVALID_INT: --${flag} must be a positive safe integer (got "${raw}")`)
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`ZK_CLI_INVALID_INT: --${flag} must be a positive safe integer (got "${raw}")`)
  }
  return num
}

function hexBytes(raw: string, flag: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})*$/u.test(raw)) throw new Error(`ZK_CLI_INVALID_HEX: --${flag} must be bytes in lowercase hex (got "${raw}")`)
  return new Uint8Array(Buffer.from(raw, 'hex'))
}

async function readCommandBytes(command: string, unknown = 'ZK_COMMAND_UNKNOWN'): Promise<Uint8Array> {
  const { readStarterPackageBytes } = await import('./packages.ts')
  const wasmBytes = command.endsWith('.wasm') ? new Uint8Array(await readFile(command)) : readStarterPackageBytes(command)
  if (!wasmBytes) throw new Error(`${unknown}:${command}`)
  return wasmBytes
}

/** What a program finds as its own name. */
const commandName = (command: string) => command.replace(/^.*\//u, '').replace(/\.wasm$/u, '')

async function storeZkBundle(outPath: string, storeFile: string, text: string): Promise<string> {
  await writeFile(outPath, text)
  const storePath = resolve(storeFile)
  await mkdir(dirname(storePath), { recursive: true })
  const [{ ContentAddressedStore, putBlobDag }, { NativeBytesStore }] = await Promise.all([
    import('@chronolog/peer-session/kernel'),
    import('@chronolog/peer-session/native'),
  ])
  const store = await NativeBytesStore.open(storePath)
  try {
    const { hash } = await putBlobDag(new ContentAddressedStore({ store }), new TextEncoder().encode(text), 'public')
    return `cas:sha256-${hash}`
  } finally {
    await store.close()
  }
}

async function runZk(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      stdin: { type: 'string' }, env: { type: 'string', multiple: true },
      fuel: { type: 'string', default: '1000000000' }, memory: { type: 'string', default: String(16 * 1024 * 1024) },
      out: { type: 'string', default: 'proof.json' }, trust: { type: 'string' },
      salt: { type: 'string' }, open: { type: 'string', multiple: true }, place: { type: 'string' }, run: { type: 'string' },
      store: { type: 'string', default: '.chronolog/packages.sqlite' }, prover: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) return help
  const [action, ...rest] = positionals
  const place = values.place === undefined ? {} : { place: hexBytes(values.place, 'place') }
  const { checkProvable, checkRunProof, proveProcess, verifyProcessProof } = await import('./zk.ts')
  if (action === 'verify' && rest.length === 1 && rest[0] !== undefined) {
    const text = await readFile(rest[0], 'utf8')
    const trust = values.trust === undefined ? {} : { hiddenPrograms: new Set([values.trust]) }
    if (values.run !== undefined) {
      const { output: _, ...checked } = { output: undefined, ...await checkRunProof(JSON.parse(await readFile(values.run, 'utf8')), text, { ...trust, ...place }) }
      return checked
    }
    const { open: _open, ...run } = await verifyProcessProof(text, { ...trust, ...place })
    return run
  }
  const [command, ...commandArgs] = rest
  const prover = values.prover ?? process.env.CHRONOLOG_WASM_NATIVE_PROVER
  if (action !== 'check' && action !== 'prove' || (command === undefined) === (values.run === undefined)) throw new Error(help)
  const salt = values.salt === undefined ? {} : { salt: (await import('@chronolog/materializer')).wasiProcessSaltFromHex(values.salt) }
  const spec = {
    ...(command === undefined ? { run: JSON.parse(await readFile(values.run!, 'utf8')) } : {
      wasmBytes: await readCommandBytes(command), args: [commandName(command), ...commandArgs], env: parseZkEnv(values.env),
      stdin: values.stdin ? new Uint8Array(await readFile(values.stdin)) : new Uint8Array(0),
      maxFuel: parsePositiveSafeInt(values.fuel, 'fuel'), maxMemoryBytes: parsePositiveSafeInt(values.memory, 'memory'),
    }),
    ...salt,
    ...place,
    ...(prover === undefined ? {} : { prover }),
  }
  if (action === 'check') return checkProvable(spec)
  const { bundle, run } = await proveProcess({ ...spec, ...(values.open === undefined ? {} : { open: values.open as unknown as import('./zk.ts').OpenRunFields }) })
  const ref = await storeZkBundle(values.out, values.store, JSON.stringify(bundle) + '\n')
  return { out: values.out, ref, run }
}

/** A channel a host configures: the registry's app, or the app itself. */
export type CliChannel = Session & { app?: Session, topic?: string, auditors?: string[], exactVersions?: boolean }
/** What `--session host.mjs` (or an embedding host) provides. */
export interface CliOwner {
  app?: Session
  channels?: Record<string, CliChannel>
  core?: Omit<Parameters<typeof import('./core.ts').resolveCoreLock>[1], 'cas' | 'preset'> & { requiredPreset?: string, locks?: Record<string, Parameters<typeof import('./core.ts').resolveCoreLock>[0]> }
  fetchFn?: typeof fetch
  hostRoots?: readonly string[] // content roots the log's host holds whole (its nixpkgs catalogue)
  verifyPublishers?: import('./env.ts').LockEnvOptions['verifyPublishers']
  ociMirrors?: import('./env.ts').LockEnvOptions['ociMirrors']
  /** How this session reaches its service, where it does so through a relay: the `review` of the client of `@chronolog/relay` whose `fetch` it was given. */
  path?: import('./run-on.ts').RunPath
  /** Where the log has the program `tasks`, for standing tasks (docs/STANDING_TASKS.md): `{}`, or its topic if that isn't called `tasks`, the sessions of other logs whose rows tasks go by, and what tasks that run here may ask of the outside (docs/MODEL_RECEIPTS.md). */
  tasks?: import('./task-runner.ts').TasksSetup
  /** Where the log has the program `groups`, for runs on hidden data (docs/PRIVATE_RUNS.md): `{}`, or its topic if that isn't called `groups`. */
  split?: import('./groups-desk.ts').SplitSetup
  close?: () => unknown
}
/** What an administrator says of a whole OS: its network access, and what to do where the page stands still. */
async function runOs(args: string[], openSession?: OpenSession) {
  const { values, positionals: [action, ...rest] } = parseArgs({
    args, allowPositionals: true, options: { session: { type: 'string' }, os: { type: 'string', default: 'dev' }, yes: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  })
  if (values.help) return help
  const [factId, ...more] = rest
  const known = action === 'network' ? !values.yes : more.length === 0 && (action === 'stopped' ? factId === undefined && !values.yes : action === 'take-back' && Boolean(factId))
  if (!known) throw new Error(help)
  const owner = await (await sessionOpener(values.session, openSession))?.()
  try {
    if (!owner?.app) throw new Error(SESSION_REQUIRED)
    const { app } = owner
    await app.caughtUp()
    if (action === 'network') {
      const { networkOf, setNetwork } = await import('./network.ts')
      const network = rest.length === 0 ? await networkOf(app, { name: values.os })
        : await setNetwork(app, rest.length === 1 && (factId === 'ask' || factId === 'any') ? factId : rest, { name: values.os })
      return { os: values.os, network }
    }
    const { stoppedCommands, stopSummary, takeBackCommand } = await import('./stopped.ts')
    if (action === 'stopped') return stoppedCommands(app).map(stopSummary)
    if (!factId) throw new Error(help)
    const { stopped, ...taken } = await takeBackCommand(app, factId, { confirmed: values.yes === true }).catch(error => {
      if (error.code === 'OS_TAKE_BACK_UNCONFIRMED') throw new Error(`${error.stopped.takeBack.confirm} Add --yes to do it.`, { cause: error })
      throw error
    })
    return { ...taken, stopped: stopped.map(stopSummary) }
  } finally {
    await owner?.close?.()
  }
}

/** A command's run as a file that anybody can run again (docs/VERIFIABLE_COMPUTING.md §1), and running one again. */
async function runRecords(args: string[], openSession?: OpenSession) {
  const { values, positionals: [action, subject, ...more] } = parseArgs({
    args, allowPositionals: true,
    options: { session: { type: 'string' }, os: { type: 'string', default: 'dev' }, out: { type: 'string', default: 'run.json' }, fuel: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  })
  if (values.help) return help
  if (more.length || !subject || action !== 'export' && action !== 'check') throw new Error(help)
  const { checkRun, exportRun, recordsOf } = await import('./run-record.ts')
  const owner = await (await sessionOpener(values.session, openSession))?.()
  try {
    const app = owner?.app
    if (action === 'check') {
      const bundle = JSON.parse(await readFile(subject, 'utf8'))
      const { output, ...checked } = { output: undefined, ...await checkRun(bundle, {
        ...(app === undefined ? {} : { known: app.cas }), ...(values.fuel === undefined ? {} : { maxFuel: parsePositiveSafeInt(values.fuel, 'fuel') }),
      }) }
      const { inputs, context } = bundle.record, { exitCode, rejected } = (output ?? {}) as { exitCode?: number, rejected?: string }
      return { ...checked, program: bundle.record.fn, args: inputs.args, cwd: (inputs.env as { PWD?: string } | undefined)?.PWD ?? '/', drive: context, exitCode, rejected }
    }
    if (!app) throw new Error(SESSION_REQUIRED)
    await app.caughtUp()
    const row = await app.query<import('./shapes.ts').KeptRun | null>(`os/${values.os}`, { query: 'result', operationId: subject })
    if (!row?.factId) throw new Error(`RUN_UNKNOWN:${subject}`)
    const [run] = await recordsOf(app, { factId: row.factId, intentId: row.opId })
    if (run === undefined) throw new Error(`RUN_UNKNOWN:${subject}`)
    const bundle = await exportRun(run, app.cas)
    await writeFile(values.out, JSON.stringify(bundle) + '\n')
    return { out: values.out, runId: bundle.runId, outputRoot: bundle.outputRoot, nodes: bundle.nodes.length }
  } finally {
    await owner?.close?.()
  }
}

const number = (raw: string, flag: string, good: (value: number) => boolean, what: string): number => {
  const value = raw.trim() === '' ? NaN : Number(raw)
  if (!good(value)) throw new Error(`RUN_CLI_INVALID: --${flag} must be ${what} (got "${raw}")`)
  return value
}
const share = (raw: string, flag: string) => number(raw, flag, value => value >= 0 && value <= 1, 'between 0 and 1')
const count = (raw: string, flag: string) => number(raw, flag, value => Number.isSafeInteger(value) && value > 0, 'a whole number above 0')
const megabytes = (raw: string, flag: string) => number(raw, flag, value => Number.isSafeInteger(value) && value > 0 && value <= 4096, 'a whole number of MB, at most 4096') * 2 ** 20

const SPANS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000, d: 24 * 3_600_000 }
function span(raw: string, flag: string): number {
  const [, many, unit] = /^([0-9]{1,6})([smhd])$/u.exec(raw) ?? [], ms = Number(many) * (SPANS[unit ?? ''] ?? NaN)
  if (!(ms > 0)) throw new Error(`RUN_CLI_INVALID: --${flag} must be a time like 90s, 30m, 1h or 2d (got "${raw}")`)
  return ms
}

/** What only means something for a run elsewhere. Without --on each of them is an error, so nobody takes a run here for one of them. */
const ELSEWHERE = ['within', 'check', 'peers', 'chance', 'public', 'relay', 'yes', 'session', 'topic', 'store'] as const

/** Runs a program here, or has a named member run it (docs/VERIFIABLE_COMPUTING.md §8). */
async function runProgram(args: string[], openSession?: OpenSession, signal?: AbortSignal) {
  const { values, positionals: [command, ...commandArgs] } = parseArgs({
    args, allowPositionals: true,
    options: {
      on: { type: 'string' }, in: { type: 'string' }, out: { type: 'string' }, fuel: { type: 'string' }, memory: { type: 'string' },
      within: { type: 'string' }, check: { type: 'string' }, peers: { type: 'string' }, chance: { type: 'string' },
      public: { type: 'boolean' }, relay: { type: 'boolean' }, yes: { type: 'boolean' },
      session: { type: 'string' }, topic: { type: 'string' }, store: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) return help
  if (command === undefined) throw new Error(help)
  const { askFiles, askRun, collectRun, forgetAsk, runHere } = await import('./run-on.ts')
  const memory = values.memory === undefined ? {} : { maxMemoryBytes: megabytes(values.memory, 'memory') }, fuel = values.fuel === undefined ? {} : { maxFuel: count(values.fuel, 'fuel') }
  const program = async () => ({
    module: await readCommandBytes(command, 'RUN_PROGRAM_UNKNOWN'), args: [commandName(command), ...commandArgs],
    input: values.in === undefined ? new Uint8Array(0) : new Uint8Array(values.in === '-' ? (await import('node:fs')).readFileSync(0) : await readFile(values.in)),
  })
  const ending = signal === undefined ? {} : { signal }

  if (values.on === undefined && command !== 'fetch') {
    const meant = ELSEWHERE.find(name => values[name] !== undefined)
    if (meant !== undefined) throw new Error(`RUN_ON_REQUIRED: --${meant} is for a run by somebody else; say by whom with --on <member>. Nothing was run`)
    return { ran: 'here', ...await shown(await runHere(await program(), { ...fuel, ...memory, ...ending }), values.out, 'run.out') }
  }
  // Paid peers are drawn by the ledger's contract. To leave them out without a word would be a weaker check than was asked for
  if (values.peers !== undefined || values.chance !== undefined) throw new Error('RUN_PEERS_UNAVAILABLE: no peers can be drawn in a log yet (--peers, --chance). Nothing was sent')
  const unfit = command === 'fetch' ? (['on', 'in', 'fuel', 'memory', 'within', 'check', 'public', 'yes'] as const).find(name => values[name] !== undefined) : undefined
  const [asked, ...more] = commandArgs
  if (command === 'fetch' && (unfit !== undefined || asked === undefined || more.length > 0)) throw new Error(help)

  const owner = await (await sessionOpener(values.session, openSession))?.()
  try {
    if (!owner?.app) throw new Error(SESSION_REQUIRED)
    if (values.relay && owner.path === undefined) throw new Error('RUN_RELAY_MISSING: this session goes through no relay (its openSession returns no "path"). Nothing was sent')
    await owner.app.caughtUp()
    const { buildersDesk } = await import('./builders-desk.ts')
    const desk = buildersDesk(owner.app, { report: reportProblem, ...(values.topic === undefined ? {} : { topic: values.topic }) })
    const asks = askFiles(resolve(values.store ?? '.chronolog/runs'))
    let id = asked ?? ''
    if (values.on !== undefined) {
      id = await askRun(desk, await program(), {
        on: values.on, withinMs: span(values.within ?? '1h', 'within'), isPublic: values.public === true, asks, ...fuel, ...memory, ...ending,
        ...(values.check === undefined ? {} : { check: share(values.check, 'check') }), ...(owner.path === undefined ? {} : { path: owner.path }),
        // Shown with --yes as well
        confirm: readers => { process.stderr.write(readers.join('\n') + '\n'); return values.yes === true || agreed('Send it?') },
      })
      process.stderr.write(`asked: ${id}\n`)
    }
    const { outcome, state, checked, executor } = await collectRun(desk, id, { asks, ...ending, note: text => process.stderr.write(text + '\n') })
    const result = { ran: executor, request: id, state, checked, ...await shown(outcome, values.out, `run-${id.slice(0, 12)}.out`) }
    // Its key goes once the output is where it was asked for
    await forgetAsk(asks, id)
    return result
  } finally {
    await owner?.close?.()
  }
}

/** What comes before `--`. The rest is for the program that is run. */
const ownArgs = (args: string[]): string[] => args.includes('--') ? args.slice(0, args.indexOf('--')) : args

const SPLIT_REQUIRED = 'RUN_PRIVATE_UNAVAILABLE: this session has nothing for runs on hidden data (its openSession returns no "split"; docs/PRIVATE_RUNS.md). Nothing was sent'

/** Has three named members run a program on input that none of them can read alone (docs/PRIVATE_RUNS.md). */
async function runPrivate(args: string[], openSession?: OpenSession, signal?: AbortSignal) {
  const { values, positionals: [command, entry, ...more] } = parseArgs({
    args, allowPositionals: true,
    options: {
      private: { type: 'boolean' }, with: { type: 'string' }, secret: { type: 'string' }, output: { type: 'string' }, in: { type: 'string' }, 'public-in': { type: 'string' },
      redos: { type: 'string' }, fuel: { type: 'string' }, out: { type: 'string' }, relay: { type: 'boolean' }, yes: { type: 'boolean' },
      session: { type: 'string' }, store: { type: 'string', default: '.chronolog/runs' }, help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) return help
  if (command === undefined || entry === undefined || more.length > 0) throw new Error(help)
  const fetching = command === 'fetch'
  if (fetching && (['with', 'secret', 'output', 'in', 'public-in', 'redos', 'fuel', 'yes'] as const).some(name => values[name] !== undefined)) throw new Error(help)
  const lacking = fetching ? undefined : (['with', 'secret', 'output', 'in'] as const).find(name => values[name] === undefined)
  if (lacking !== undefined) throw new Error(`RUN_PRIVATE_INVALID: a run with --private needs --${lacking}. Nothing was sent`)
  const owner = await (await sessionOpener(values.session, openSession))?.()
  try {
    if (!owner?.app) throw new Error(SESSION_REQUIRED)
    if (values.relay && owner.path === undefined) throw new Error('RUN_RELAY_MISSING: this session goes through no relay (its openSession returns no "path"). Nothing was sent')
    if (owner.split === undefined) throw new Error(SPLIT_REQUIRED)
    await owner.app.caughtUp()
    const [{ groupsDesk }, { askFiles }, { askPrivate, collectPrivate, forgetPrivate }] = await Promise.all([import('./groups-desk.ts'), import('./run-on.ts'), import('./run-private.ts')])
    const desk = groupsDesk(owner.app, owner.split, { report: reportProblem }), asks = askFiles(resolve(values.store)), ending = signal === undefined ? {} : { signal }
    let id = entry
    if (!fetching) {
      const [{ runSandbox }, { secretCompiler }] = await Promise.all([import('./run-sandbox.ts'), import('./split-circuit.ts')])
      const hidden = new Uint8Array(values.in === '-' ? (await import('node:fs')).readFileSync(0) : await readFile(values.in!))
      id = await askPrivate(desk, {
        module: await readCommandBytes(command, 'RUN_PROGRAM_UNKNOWN'), entry, secret: values.secret!, output: values.output!, publicInput: values['public-in'] === undefined ? null : new Uint8Array(await readFile(values['public-in'])),
      }, hidden, {
        seats: values.with!.split(',').map(name => name.trim()).filter(name => name !== ''), compiler: await secretCompiler(await runSandbox()), asks, ...ending,
        ...(values.redos === undefined ? {} : { redos: number(values.redos, 'redos', value => Number.isSafeInteger(value) && value >= 0 && value <= 7, 'a whole number up to 7') }),
        ...(values.fuel === undefined ? {} : { maxFuel: count(values.fuel, 'fuel') }), ...(owner.path === undefined ? {} : { path: owner.path }),
        // Shown with --yes as well
        confirm: readers => { process.stderr.write(readers.join('\n') + '\n'); return values.yes === true || agreed('Send it?') },
      })
      process.stderr.write(`asked: ${id}\n`)
    }
    const { seats, attempt, values: numbers, output } = await collectPrivate(desk, id, { asks, ...ending, note: text => process.stderr.write(text + '\n') })
    if (values.out !== undefined) await writeFile(values.out, output, { mode: 0o600 })
    // What opens it goes once the output is where it was asked for
    await forgetPrivate(desk, asks, id)
    return { request: id, seats, attempt: attempt + 1, output: numbers.map(String), ...(values.out === undefined ? {} : { out: values.out, bytes: output.byteLength }) }
  } finally {
    await owner?.close?.()
  }
}

const ROW_OPTIONS = ['row', 'domain', 'log', 'limit'] as const
const ASK_OPTIONS = ['ask', 'asks', 'with-key'] as const
/** What a task may ask of the outside, or nothing. */
function requestsNamed({ ask, asks, 'with-key': keys = [] }: { ask?: string[] | undefined, asks?: string | undefined, 'with-key'?: string[] | undefined }): { outside?: import('./task-requests.ts').TaskRequests } {
  if (ask === undefined) {
    if (asks !== undefined || keys.length > 0) throw new Error('RUN_CLI_INVALID: --asks and --with-key belong to --ask. Nothing was sent')
    return {}
  }
  const named = ask.map(raw => {
    const [, name, method, url] = /^([^=\s]+)=([A-Z]+) (\S+)$/u.exec(raw) ?? []
    if (name === undefined || method === undefined || url === undefined) throw new Error(`RUN_CLI_INVALID: --ask must be like 'model=POST https://api.example.org/v1' (got "${raw}"). Nothing was sent`)
    return [name, { method: method as import('./http-policy.ts').HttpMethod, url, most: count(asks ?? '1', 'asks'), key: keys.includes(name) }] as const
  }), names = named.map(([name]) => name), unknown = keys.find(key => !names.includes(key))
  if (new Set(names).size !== names.length) throw new Error('RUN_CLI_INVALID: each --ask has another name. Nothing was sent')
  if (unknown !== undefined) throw new Error(`RUN_CLI_INVALID: no --ask is named "${unknown}". Nothing was sent`)
  return { outside: Object.fromEntries(named) }
}
/** The path of a row, as JSON. */
function rowNamed(raw: string): import('@chronolog/derivations/standing').TaskRow['path'] {
  let path: unknown
  try { path = JSON.parse(raw) } catch { path = null }
  if (!Array.isArray(path) || path.length === 0) throw new Error(`RUN_CLI_INVALID: --row must be a path like '["topic","prices","tea"]' (got "${raw}")`)
  return path as import('@chronolog/derivations/standing').TaskRow['path']
}
/** So many times in such a time. */
function often(raw: string): { readonly atMost: number, readonly perMs: number } {
  const [, most, per] = /^([1-9][0-9]{0,5})\/([0-9]+[smhd])$/u.exec(raw) ?? []
  if (most === undefined || per === undefined) throw new Error(`RUN_CLI_INVALID: --limit must be like 24/1d (got "${raw}")`)
  return { atMost: Number(most), perMs: span(per, 'limit') }
}

/** Has named members run a program again and again, or when a row changes, fetches what it brought, or ends it (docs/STANDING_TASKS.md). */
async function runEvery(args: string[], openSession?: OpenSession, signal?: AbortSignal) {
  const { values, positionals: [when, what, ...more] } = parseArgs({
    args, allowPositionals: true,
    options: {
      on: { type: 'string' }, standby: { type: 'string', multiple: true }, in: { type: 'string' }, out: { type: 'string' }, for: { type: 'string' }, grace: { type: 'string' },
      carry: { type: 'boolean' }, row: { type: 'string' }, domain: { type: 'string' }, log: { type: 'string' }, limit: { type: 'string' }, ask: { type: 'string', multiple: true }, asks: { type: 'string' }, 'with-key': { type: 'string', multiple: true }, private: { type: 'boolean' }, fuel: { type: 'string' }, memory: { type: 'string' }, 'may-pay': { type: 'string' }, 'at-most': { type: 'string' },
      relay: { type: 'boolean' }, yes: { type: 'boolean' }, session: { type: 'string' }, topic: { type: 'string' }, store: { type: 'string', default: '.chronolog/tasks' }, help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) return help
  // To leave these out without a word would be another task than was asked for
  if (values['may-pay'] !== undefined || values['at-most'] !== undefined) throw new Error('TASK_ACTS_UNAVAILABLE: a task can\'t pay or act yet (--may-pay, --at-most). Nothing was sent')
  if (values.private) throw new Error('TASK_PRIVATE_UNAVAILABLE: a task can\'t be run on hidden data yet, since its input has to be dealt anew each time. Nothing was sent')
  const asking = when !== 'fetch' && when !== 'end'
  if (when === undefined || what === undefined || !asking && (more.length > 0 || (['on', 'standby', 'in', 'for', 'grace', 'carry', 'fuel', 'memory', 'yes', ...ROW_OPTIONS, ...ASK_OPTIONS] as const).some(name => values[name] !== undefined))) throw new Error(help)
  if (asking && values.on === undefined) throw new Error('RUN_ON_REQUIRED: say who runs it with --on <member>. Nothing was sent')
  if (values.out !== undefined && when !== 'fetch') throw new Error(help)
  const changes = when === 'change'
  if (changes !== (values.row !== undefined) || !changes && ROW_OPTIONS.some(name => values[name] !== undefined)) throw new Error('RUN_CLI_INVALID: --row says which row "every change" goes by, and --domain, --log and --limit belong to it. Nothing was sent')
  const everyMs = asking && !changes ? span(when, 'every') : 0, row = changes ? rowNamed(values.row!) : null, limit = often(values.limit ?? '24/1d'), requests = requestsNamed(values)
  const owner = await (await sessionOpener(values.session, openSession))?.()
  try {
    if (!owner?.app) throw new Error(SESSION_REQUIRED)
    if (values.relay && owner.path === undefined) throw new Error('RUN_RELAY_MISSING: this session goes through no relay (its openSession returns no "path"). Nothing was sent')
    if (owner.tasks === undefined) throw new Error('TASK_PROGRAM_MISSING: this session has no program for standing tasks (its openSession returns no "tasks"). Nothing was sent')
    await owner.app.caughtUp()
    const [{ buildersDesk }, { tasksDesk, tasksProgram }, { askFiles }, { askEvery, collectEvery, endEvery }] = await Promise.all([import('./builders-desk.ts'), import('./task-runner.ts'), import('./run-on.ts'), import('./every.ts')])
    const builders = buildersDesk(owner.app, { report: reportProblem, ...(values.topic === undefined ? {} : { topic: values.topic }) }), desk = tasksDesk(builders, tasksProgram(owner.app, owner.tasks))
    const tasks = askFiles(resolve(values.store))
    if (when === 'end') { await endEvery(desk, what); return { task: what, ended: true } }
    if (when === 'fetch') {
      const { done, astray, endedMs } = await collectEvery(desk, what, { tasks }), last = done.at(-1), { shownReceipt } = await import('./outside-receipt.ts')
      return {
        task: what, ended: endedMs !== null, done: done.map(({ n, due, by, asked }) => ({ n, due: new Date(due).toISOString(), by, ...(asked.length === 0 ? {} : { asked: asked.map(shownReceipt) }) })), ...(astray.length === 0 ? {} : { astray }),
        ...(last === undefined ? {} : { last: { n: last.n, ...await shown(last.output, values.out, `task-${what.slice(0, 12)}-${last.n}.out`) } }),
      }
    }
    const id = await askEvery(builders, desk, {
      module: await readCommandBytes(what, 'RUN_PROGRAM_UNKNOWN'), args: [commandName(what), ...more],
      input: values.in === undefined ? new Uint8Array(0) : new Uint8Array(values.in === '-' ? (await import('node:fs')).readFileSync(0) : await readFile(values.in)),
    }, {
      on: values.on!, standby: values.standby ?? [], carry: values.carry === true, tasks, ...requests, ...(signal === undefined ? {} : { signal }),
      when: row === null ? { everyMs } : { row: { log: values.log ?? owner.app.logId, domain: values.domain ?? '/', path: row }, ...limit },
      ...(values.for === undefined ? {} : { forMs: span(values.for, 'for') }), ...(values.grace === undefined ? {} : { graceMs: span(values.grace, 'grace') }),
      ...(values.fuel === undefined ? {} : { maxFuel: count(values.fuel, 'fuel') }), ...(values.memory === undefined ? {} : { maxMemoryBytes: megabytes(values.memory, 'memory') }),
      ...(owner.path === undefined ? {} : { path: owner.path }),
      // Shown with --yes as well
      confirm: readers => { process.stderr.write(readers.join('\n') + '\n'); return values.yes === true || agreed('Send it?') },
    })
    return { task: id, every: when }
  } finally {
    await owner?.close?.()
  }
}

/** A run's output for the command's answer. What it printed goes to `out`; without one, text stands in the answer and the rest in a file `instead`. */
async function shown(outcome: Pick<import('./run-work.ts').RunOutcome, 'output' | 'nodes'>, out: string | undefined, instead: string) {
  const printed = await (await import('./run-on.ts')).printedBy(outcome)
  if (printed === null) throw new Error('RUN_OUTPUT_INCOMPLETE')
  const { stdout, stderr, ...ended } = printed, text = (bytes: Uint8Array) => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { return null } }
  const readable = out === undefined ? text(stdout) : null, file = out ?? instead
  if (readable === null) await writeFile(file, stdout)
  return { ...ended, ...(readable === null ? { out: file, bytes: stdout.byteLength } : { stdout: readable }), stderr: new TextDecoder().decode(stderr) }
}

async function agreed(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) throw new Error('RUN_NOT_CONFIRMED: nobody is here to say yes; add --yes if that is right. Nothing was sent')
  const ask = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stderr })
  try { return /^y(?:es)?$/iu.test((await ask.question(`${question} [y/N] `)).trim()) } finally { ask.close() }
}

const reportProblem = (problem: string, error: unknown) => { process.stderr.write(`${problem}: ${error instanceof Error ? error.message : String(error)}\n`) }

/** Runs things for the members of a log, or checks what others ran, until it is interrupted. */
async function runServe(args: string[], openSession?: OpenSession, signal?: AbortSignal) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      executor: { type: 'boolean' }, checker: { type: 'boolean' }, 'no-checks': { type: 'boolean' }, 'new-key': { type: 'boolean' },
      split: { type: 'boolean' }, provider: { type: 'string' }, 'max-traffic': { type: 'string' }, leave: { type: 'boolean' },
      'max-fuel': { type: 'string' }, parallel: { type: 'string' }, memory: { type: 'string' }, part: { type: 'string' },
      session: { type: 'string' }, topic: { type: 'string' }, store: { type: 'string', default: '.chronolog/serve.sqlite' }, help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) return help
  const execute = values.executor === true, check = values.checker === true || execute && !values['no-checks'], split = values.split === true
  if (positionals.length > 0 || !execute && !check && !split || values.checker && values['no-checks']) throw new Error(help)
  if (!split && (values.provider !== undefined || values['max-traffic'] !== undefined || values.leave) || values.leave && (execute || check || values['new-key'])) throw new Error(help)
  if (!execute && !check && (['topic', 'part'] as const).some(name => values[name] !== undefined)) throw new Error(help)
  const options = {
    execute, check, newKey: values['new-key'] === true,
    ...(values['max-fuel'] === undefined ? {} : { maxFuel: count(values['max-fuel'], 'max-fuel') }), ...(values.parallel === undefined ? {} : { parallel: count(values.parallel, 'parallel') }),
    ...(values.memory === undefined ? {} : { memoryBytes: megabytes(values.memory, 'memory') }), ...(values.part === undefined ? {} : { part: share(values.part, 'part') }),
  }
  const owner = await (await sessionOpener(values.session, openSession))?.()
  const stop = new AbortController(), ends = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]), interrupt = () => { stop.abort() }
  let journal
  try {
    if (!owner?.app) throw new Error(SESSION_REQUIRED)
    if (split && owner.split === undefined) throw new Error(SPLIT_REQUIRED)
    await owner.app.caughtUp()
    const groups = split ? (await import('./groups-desk.ts')).groupsDesk(owner.app, owner.split!, { report: reportProblem }) : null
    if (groups !== null && values.leave) {
      await (await import('./split-seat.ts')).leaveSeats(groups)
      return { left: owner.app.id }
    }
    const seats = groups === null ? null : await import('./split-seat.ts')
    const [{ buildersDesk, serveKeys, serveRuns }, { runSandbox }, { RunSlots }, { NativeBytesStore }] = await Promise.all([import('./builders-desk.ts'), import('./run-sandbox.ts'), import('./executor.ts'), import('@chronolog/peer-session/native')])
    const path = resolve(values.store)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    // It holds secret keys, so it is made readable to its owner alone before anything is in it
    const file = await openFile(path, 'a', 0o600)
    try { await file.chmod(0o600) } finally { await file.close() }
    journal = await NativeBytesStore.open(path)
    const sandbox = await runSandbox(options.memoryBytes === undefined ? {} : { memoryBytes: options.memoryBytes })
    process.once('SIGINT', interrupt)
    process.once('SIGTERM', interrupt)
    const doing = [...(execute ? ['running things for others'] : check ? ['checking what others ran'] : []), ...(split ? ['taking seats in runs on hidden data'] : [])]
    process.stderr.write(`${doing.join(' and ')} as ${owner.app.id} (isolation: ${sandbox.isolation}). Ctrl-C ends it\n`)
    const given = { ...options, sandbox, journal, signal: ends }, parts: Promise<void>[] = []
    if (execute || check) {
      const desk = buildersDesk(owner.app, { report: reportProblem, ...(values.topic === undefined ? {} : { topic: values.topic }) })
      // The keys are made or renewed here once, for both
      const { secretKeys } = await serveKeys(journal, { renew: options.newKey })
      parts.push(serveRuns(desk, { ...given, newKey: false }))
      if (execute && owner.tasks !== undefined) {
        const { runTasks, tasksDesk, tasksProgram } = await import('./task-runner.ts'), { outside } = owner.tasks
        for (const [site, { for: whose, perDay, key }] of Object.entries(outside?.sites ?? {})) process.stderr.write(`tasks of ${whose.join(', ')} may ask ${site}, ${perDay} times a day${key === undefined ? '' : ', with your key'}\n`)
        parts.push(runTasks(tasksDesk(desk, tasksProgram(owner.app, owner.tasks)), { ...given, ...(outside === undefined ? {} : { outside }), secretKeys, slots: new RunSlots(options.parallel ?? 1) }))
      }
    }
    if (groups !== null && seats !== null) {
      parts.push(seats.serveSeats(groups, {
        ...given, slots: new RunSlots(options.parallel ?? 1), ...(values.provider === undefined ? {} : { provider: values.provider }),
        ...(values['max-traffic'] === undefined ? {} : { maxTraffic: count(values['max-traffic'], 'max-traffic') * 2 ** 20 }),
      }))
    }
    // If one of them fails, the other one doesn't go on alone
    try { await Promise.all(parts) } finally { interrupt(); await Promise.allSettled(parts) }
    return { served: owner.app.id }
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    await journal?.close()
    await owner?.close?.()
  }
}

/** Only an explicit host argument may load code. */
async function sessionOpener(path: string | undefined, openSession?: OpenSession) {
  if (!path) return openSession
  const module = await import(pathToFileURL(resolve(path)).href)
  if (typeof module.openSession !== 'function') throw new Error(`ENV_SESSION_INVALID: ${path} must export async function openSession()`)
  return (module.openSession as OpenSession)
}

export type OpenSession = () => CliOwner | undefined | Promise<CliOwner | undefined>

export async function runCli(args: string[], { openSession, signal }: { openSession?: OpenSession, signal?: AbortSignal } = {}): Promise<unknown> {
  if (args[0] === 'zk') return runZk(args.slice(1))
  if (args[0] === 'os') return runOs(args.slice(1), openSession)
  if (args[0] === 'serve') return runServe(args.slice(1), openSession, signal)
  if (args[0] === 'every') return runEvery(args.slice(1), openSession, signal)
  // The two about records keep these names; a program in a file is named by its path
  if (args[0] === 'run') return args[1] === 'export' || args[1] === 'check' ? runRecords(args.slice(1), openSession) : ownArgs(args).includes('--private') ? runPrivate(args.slice(1), openSession, signal) : runProgram(args.slice(1), openSession, signal)
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      preset: { type: 'string', default: 'web' }, os: { type: 'string', default: 'dev' },
      precompile: { type: 'boolean' }, apply: { type: 'boolean' },
      channel: { type: 'string' }, session: { type: 'string' }, name: { type: 'string' }, prune: { type: 'boolean' },
      'execution-policy': { type: 'string' },
      manifest: { type: 'string' }, target: { type: 'string' },
      lock: { type: 'string', default: 'chronolog.lock.json' },
      store: { type: 'string', default: '.chronolog/packages.sqlite' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) return help
  const [group, action, spec] = positionals
  const manifestPath = values.manifest ??= 'chronolog.env.json'
  if (group === 'env' && positionals.length === 2 && action === 'init') {
    const { ENV_PRESETS, executionPolicy } = await import('./env.ts')
    if (!Object.hasOwn(ENV_PRESETS, values.preset)) throw new Error('ENV_PRESET_INVALID')
    const starter = (ENV_PRESETS as Record<string, import('./env.ts').EnvManifest>)[values.preset]
    if (!starter) throw new Error('ENV_PRESET_INVALID')
    const curated = ['web', 'python', 'data', 'systems'].includes(values.preset)
    if (values.channel && (!curated || values.channel !== 'core')) throw new Error('CORE_PRESET_INVALID')
    // Keep the starter available offline. A configured host can resolve the
    // signed replacement for an unmodified preset during env lock.
    const manifest: CoreManifest = { ...starter }
    if (curated) manifest.corePreset = values.preset
    if (values.channel) manifest.requireCore = true
    if (values['execution-policy'] !== undefined) manifest.executionBackend = executionPolicy(values['execution-policy'])
    await writeFile(manifestPath, encode(manifest), { flag: 'wx' })
    return { manifest: manifestPath }
  }
  if (values['execution-policy'] !== undefined) throw new Error(help)
  if (group === 'pkg' && action !== undefined && ['check', 'convert', 'attest'].includes(action) && positionals.length >= 3) {
    return nixPackage(action, positionals.slice(2), values, openSession)
  }
  const importing = group === 'pkg' && action === 'import' && values.name && spec && positionals.length === 3
  const publishing = group === 'pkg' && action === 'publish' && values.name && values.channel && positionals.length === 2
  const editing = group === 'env' && (action === 'add' || action === 'remove')
  if (!importing && !publishing && !(editing && spec) && !(group === 'env' && (action === 'search' || (positionals.length === 2 && action !== undefined && ['lock', 'diff', 'apply', 'list'].includes(action))))) throw new Error(help)
  if (values.apply && !editing) throw new Error(help)
  if (action === 'search') {
    const { searchPackages } = await import('./env-edit.ts')
    return searchPackages(positionals.slice(2).join(' '))
  }
  const lockPath = (values.lock as string) // has a default
  if (action === 'list') {
    const { listPackages } = await import('./env-edit.ts')
    return listPackages(await readManifest(manifestPath), await optionalJson(lockPath))
  }
  // Only an explicit host argument may load code. Neither the manifest nor the
  // lock can select a session provider or access the host signing identity.
  openSession = await sessionOpener(values.session, openSession)
  const applying = values.apply || action === 'apply' || action === 'diff'
  if (applying && !openSession) throw new Error(SESSION_REQUIRED)
  const owner = await openSession?.()
  let store
  try {
    if (publishing) {
      const { publishLockedStarter } = await import('./registry.ts')
      const channel = owner?.channels && typeof values.channel === 'string' && Object.hasOwn(owner.channels, values.channel) && owner.channels[values.channel]
      if (!channel) throw new Error('ENV_CHANNEL_MISSING:' + values.channel)
      // The release is usable at once. The command shows it as pending, then how the log settled
      // the claim: confirmed, or the name taken by an earlier claim from another publisher.
      const { settlement, status, ...published } = await publishLockedStarter(channel.app ?? channel, {
        lock: await json(lockPath), name: (values.name as string), topic: channel.topic,
      })
      if (status === 'pending') process.stderr.write(`pending: ${published.name}@${published.version} is published here; the log has yet to settle the claim\n`)
      const settled = await settlement
      if (settled.status === 'taken') {
        throw new Error(`REGISTRY_NAME_TAKEN:${published.name}@${published.version}: taken by ${settled.by ?? 'another publisher'}, ` +
          'whose claim came first; publish it under another name (--name)')
      }
      const failed = (settled as { status: string, code?: string, error?: unknown })
      if (settled.status !== 'confirmed') throw new Error(`REGISTRY_PUBLISH_${failed.status.toUpperCase()}:${failed.code ?? (failed.error as { message?: string } | undefined)?.message ?? ''}`)
      return published
    }
    const [{ ContentAddressedStore }, { NativeBytesStore }, { ENV_PRESETS, lockEnv, diffEnv, applyEnv }, { addPackages, envDigest, listPackages, removedMounts, removePackages }] = await Promise.all([
      import('@chronolog/peer-session/kernel'),
      import('@chronolog/peer-session/native'),
      import('./env.ts'),
      import('./env-edit.ts'),
    ])
    await mkdir(dirname(resolve(values.store)), { recursive: true })
    store = await NativeBytesStore.open(resolve(values.store))
    const cas = new ContentAddressedStore({ store })
    const lockWith = (manifest: import('./env.ts').EnvManifest, previous: import('./env.ts').EnvLock | null = null) => lockEnv(manifest, {
      cas, previous, precompile: values.precompile === true, fetchFn: owner?.fetchFn, channels: owner?.channels, verifyPublishers: owner?.verifyPublishers,
      ociMirrors: owner?.ociMirrors, hostRoots: owner?.hostRoots, onProgress: ({ message }) => { if (message) process.stderr.write(message + '\n') },
    })
    if (importing) {
      const name = (values.name as string)
      const { packages } = await lockWith({ format: 'chronolog-env/v1', packages: { [name]: spec } })
      return packages[name] ?? packages // (a nixpkgs package has a mount for each command)
    }
    if (editing) {
      const before = action === 'remove' ? await readManifest(manifestPath) : await optionalJson(manifestPath)
      if (before?.requireCore) throw new Error(`CORE_PRESET_REQUIRED: ${manifestPath} asks for the signed Core preset as it is; remove "requireCore" to add packages of your own`)
      const names = positionals.slice(2)
      const { manifest, ...change } = action === 'add' ? await addPackages(before, names, { fetchFn: owner?.fetchFn }).then(({ requiredBy: _, ...added }) => added)
        : removePackages(before, names)
      // Written only once everything resolved, so a failed command changes nothing
      const previous = await optionalJson(lockPath)
      const lock = { ...await lockWith(manifest, previous), manifestDigest: envDigest(manifest) }
      await replaceFile(manifestPath, encode(manifest))
      await replaceFile(lockPath, encode(lock))
      const result = { manifest: manifestPath, lock: lockPath, ...change, packages: listPackages(manifest, lock) }
      if (!values.apply) return result
      if (!owner?.app) throw new Error(SESSION_REQUIRED)
      await (typeof owner.app.caughtUp === 'function' ? owner.app.caughtUp() : owner.app.sync?.())
      return { ...result, applied: await applyEnv(owner.app, { lock, remove: 'removed' in change ? removedMounts(before, previous, change.removed) : [], osName: values.os, prune: values.prune === true, sourceCas: cas, hostRoots: owner.hostRoots }) }
    }
    const configured = owner?.core
    /** Lock the manifest and write the lock. */
    const lockManifest = async () => {
      const manifest = await readManifest(manifestPath)
      const { corePreset, requireCore, ...local } = manifest
      if (configured?.requiredPreset !== undefined && corePreset !== configured.requiredPreset) throw new Error('CORE_PRESET_MISMATCH')
      const core = corePreset !== undefined && configured !== undefined
      if (requireCore && !core) throw new Error('CORE_CHANNEL_REQUIRED')
      if (core && (!Object.hasOwn(ENV_PRESETS, corePreset) ||
          !isDeepStrictEqual(local, (ENV_PRESETS as Record<string, unknown>)[corePreset]))) {
        throw new Error('CORE_PRESET_MODIFIED: remove corePreset and requireCore to lock a custom manifest')
      }
      const lock = core ? await (await import('./core.ts')).resolveCoreLock((configured.locks?.[corePreset] as import('./core.ts').SignedCoreLock), { ...configured, preset: corePreset, cas })
        : { ...await lockWith(local, await optionalJson(lockPath)), manifestDigest: envDigest(manifest) }
      await replaceFile(lockPath, encode(lock))
      return lock
    }
    if (action === 'lock') return await lockManifest()

    if (!owner?.app) throw new Error(SESSION_REQUIRED)
    await (typeof owner.app.caughtUp === 'function' ? owner.app.caughtUp() : owner.app.sync?.())
    const manifest = await optionalJson(manifestPath) ?? {}
    let lock: (import('./env.ts').EnvLock & { corePreset?: string }) | null = await optionalJson(lockPath)
    // A portable Core lock must keep its trust checks even if the manifest
    // is missing. A managed host can require a preset independently of both.
    const preset = configured?.requiredPreset ?? lock?.corePreset ?? manifest.corePreset
    if ((manifest.requireCore || lock?.corePreset !== undefined) && (!configured || !preset)) throw new Error('CORE_CHANNEL_REQUIRED')
    if (manifest.corePreset !== undefined && manifest.corePreset !== preset) throw new Error('CORE_PRESET_MISMATCH')
    if (lock === null || (lock.manifestDigest !== undefined && manifest.format !== undefined && lock.manifestDigest !== envDigest(manifest))) {
      process.stderr.write(`${lock === null ? 'locking' : 'the manifest changed; locking'} ${manifestPath} into ${lockPath}\n`)
      lock = (await lockManifest() as import('./env.ts').EnvLock)
    }
    const options = { lock, osName: values.os, prune: values.prune === true }
    if (preset && configured) {
      const { resolveCoreLock } = await import('./core.ts')
      const actual = await resolveCoreLock((configured.locks?.[preset] as import('./core.ts').SignedCoreLock), { ...configured, preset, cas })
      if (!isDeepStrictEqual(actual, lock)) throw new Error('CORE_GRAPH_CHANGED')
    }
    if (action === 'diff') return await diffEnv(owner.app, options)
    return await applyEnv(owner.app, { ...options, sourceCas: cas, hostRoots: owner.hostRoots }).catch(error => {
      if (!/^ENV_CAS_MISSING:/u.test(error?.message)) throw error
      throw new Error(`${error.message}: ${lockPath} names packages this machine does not have (${values.store}); fetch them with: chronolog env lock`, { cause: error })
    })
  } finally {
    await store?.close()
    await owner?.close?.()
  }
}

const SESSION_REQUIRED = 'ENV_SESSION_REQUIRED: say which log to change with --session host.mjs, a module that exports ' +
  'async function openSession() returning { app, close } (docs/AGENTIC_SANDBOX_GUIDE.md, "Set up the environment")'

/** The JSON file at `path`, or null when there is none. */
async function optionalJson(path: string) {
  return json(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
}

async function readManifest(path: string): Promise<CoreManifest> {
  const manifest = await optionalJson(path)
  if (manifest === null) throw new Error(`ENV_MANIFEST_MISSING: no ${path} here; make one with: chronolog env add <package...>, or chronolog env init`)
  return manifest
}

async function replaceFile(path: string, text: string) {
  const tmp = path + '.' + globalThis.crypto.randomUUID()
  try {
    await writeFile(tmp, text, { flag: 'wx' })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

// Conversions of nixpkgs packages. `convert` and `attest` need Nix and nothing else: the converter is
// the checkout's when this runs from one, else the flake revision the catalogue names. The eval-only
// `check` uses parts of the repository that are not in the npm package.
async function nixPackage(action: string, attrs: string[], options: Record<string, string | boolean | undefined>, openSession: OpenSession | undefined) {
  const values = (options as { channel?: string, session?: string, target?: string })
  const { CHECKOUT, converterFlake, nixInstalled } = await import('./nix/nix.ts')
  if (!await nixInstalled()) throw new Error('NIX_REQUIRED: install Nix (https://nixos.org/download) to convert packages; those already converted need no Nix: chronolog env search')
  const load = (path: string) => {
    if (CHECKOUT === null) throw new Error('NIX_AUTOPORT_UNAVAILABLE: this needs a Chronolog OS checkout; without one, convert the package: chronolog pkg convert <attr>')
    return import(pathToFileURL(resolve(CHECKOUT, 'packages/nix-autoport', path)).href)
  }
  if (action === 'check') {
    const out = await (await load('check.ts')).checkMany(attrs, { cwd: CHECKOUT })
    return out.length === 1 ? out[0] : out
  }
  if (attrs.length !== 1 || (values.channel === undefined) !== (values.session === undefined)) throw new Error(help)
  const { loadNixCatalogue } = await import('./nix-catalogue-node.ts')
  const converter = converterFlake((await loadNixCatalogue()).catalogue.converter)
  const [attr] = attrs
  if (attr === undefined) throw new Error(help)
  const { nixSpecAttr } = await import('./nix-catalogue.ts')
  const attrOnly = nixSpecAttr(attr) ?? attr
  openSession = await sessionOpener(values.session, openSession)
  const channelOf = (owner: CliOwner | undefined) => {
    const channel = owner?.channels && typeof values.channel === 'string' && Object.hasOwn(owner.channels, values.channel) && owner.channels[values.channel]
    if (!channel) throw new Error('ENV_CHANNEL_MISSING:' + values.channel)
    return channel
  }
  if (action === 'attest') {
    if (!values.session) throw new Error(help)
    const owner = await openSession?.()
    try {
      const channel = channelOf(owner)
      const { rebuildAndAttest } = await import('./nix/publish.ts')
      return await rebuildAndAttest(channel.app ?? channel, { name: attr, topic: channel.topic ?? 'packages', ...converter })
    } finally {
      await owner?.close?.()
    }
  }
  const { convertOne, smokeRows } = await import('./nix/pipeline.ts')
  const row = await convertOne(attrOnly, { ...converter, target: values.target ?? null, log: line => process.stderr.write(line + '\n') })
  if (!row.validation?.ok) return { ...row, built: undefined }
  const owner = values.channel ? await openSession?.() : undefined
  try {
    const channel = values.channel ? channelOf(owner) : null
    await smokeRows([row])
    const { built } = row
    if (!channel || !built) return { ...row, built: undefined }
    const registryApp = channel.app ?? channel
    const { publishConverted } = await import('./nix/publish.ts')
    // Package again in the channel's CAS, so the published DAGs are where readers fetch them.
    const { packageOutput } = await import('./nix/convert.ts')
    const pkg = await packageOutput(registryApp.cas, built.outPath, { build: built, validation: { ...row.validation, manifest: row.output }, smoke: row.smoke ?? null })
    return { package: pkg, releases: await publishConverted(registryApp, pkg, { topic: channel.topic ?? 'packages' }) }
  } finally {
    await owner?.close?.()
  }
}

if (import.meta.main) {
  try {
    const result = await runCli(process.argv.slice(2))
    process.stdout.write(typeof result === 'string' ? result + '\n' : encode(result))
    // Scripts go on only with a run that came to what its bundle claims
    const { verdict, ran, exitCode } = (result ?? {}) as { verdict?: unknown, ran?: unknown, exitCode?: unknown }
    if (verdict !== undefined && verdict !== 'confirmed' || ran !== undefined && exitCode !== 0) process.exitCode = 1
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
