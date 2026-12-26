// SPDX-License-Identifier: MIT
// Browser-safe: `pkg build`, a package built from its Nix derivation by this OS's own programs.
//
// The build runs in a private fork on this device: nobody else runs it, and only its result is
// written to the log. `nix build --plan` evaluates what is asked for, `pkg-build`
// (crates/chronolog-pkg-build) realises the derivations, and this module brings the files they fetch
// (each approved as `chronolog fetch` is, each checked by the build against its recipe's hash),
// stores the package and installs it.
//
// It is also a Chronolog build: `nixBuildSpec` names it by the derivation, which names all its inputs
// by their hashes, and by the programs that stood in for its tools. This device keeps its result
// under that key and claims it when it attests; a result that trusted signers claimed alike is
// taken without building.
import { buildKey, casRef, decodePackageNode, putBlobDag, putPackageDag, readBlobDag } from '@chronolog/peer-session/kernel'
import { releaseHttpRequest, readHttpBody } from './http.mjs'
import { observeOperation, queryOptionalTopic, submitOperation } from './operation.mjs'
import { osTopic } from './os-browser.mjs'
import { principalOf } from './principal.mjs'
import { putConvertedPackage } from './preinstalled.mjs'
import { openSandbox } from './sandbox.mjs'
import { admitWasmProgram } from './wasm-admit.mjs'
import { resolveTopicDomain, sha256Hex } from './internal/util.mjs'

/** @import { CasRef, Session, VfsEntry } from './shapes.mjs' */
/** @import { ApproveHttp, HttpRelay } from './http.mjs' */
/** @import { ForkedSandbox, SandboxExecResult } from './sandbox.mjs' */

export const NIX_BUILD_FORMAT = 'chronolog-build/nix/v1'
/** What a build may use unless its caller says otherwise: GNU hello, all of its setting up included, uses about 100e9. */
export const PKG_BUILD_FUEL = 1_000_000_000_000
const DIR = '/mnt/.chronolog/nix'
const DOWNLOAD_FIRST = 75
/** A shell's status for a command that is not there. */
const NOT_FOUND = 127
/**
 * nixpkgs' cache. A source from it is checked against the recipe's hash. What was built is known by the cache's
 * signature only, with the key that Nix itself comes with.
 */
const CACHE = 'https://cache.nixos.org/'
const CACHE_KEYS = Object.freeze({ 'cache.nixos.org-1': '6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY=' })
/** How many files are downloaded at once. */
const DOWNLOADS_AT_ONCE = 8
/** How it packs an archive, and the ending `pkg-build` knows that by. */
const ARCHIVE_ENDINGS = new Map([['zstd', 'nar.zst'], ['xz', 'nar.xz'], ['none', 'nar']])

/**
 * What to build. `attr`: an attribute of nixpkgs. `dir`: a directory of the drive (`/mnt/...`) with a
 * `default.nix`, or with a source that `./configure && make && make install` or `make` alone builds.
 * `url`: a tarball of such a source, with its SHA-256 where it is known (`sha256`, in hexadecimal).
 * `plan`: a file of the drive that `nix build --plan` wrote, here or elsewhere.
 * @typedef {{ attr: string } | { dir: string } | { url: string, sha256?: string }} EvaluatedSource
 * @typedef {EvaluatedSource | { plan: string }} BuildSource
 */
/** @typedef {{ check?: boolean, fromSource?: boolean }} BuildOptions see the builder's `build` */
/** @typedef {{ name: string, aliasOf?: string }} BuiltCommand */
/** @typedef {{ format: string, name: string, pname: string, version: string, commands: BuiltCommand[], data: string[], dev: string[], libraries: { pname: string, version: string, dev: string[] }[], leftOut: { name: string, reason: string }[] }} BuiltPackage what pkg-build writes */
/**
 * @typedef {object} PackageBuild
 * @property {string} derivation
 * @property {string} key the build's name (`nixBuildSpec`)
 * @property {CasRef} ref the package: its `files` name one package for each command, and `<pname>-dev` for its headers and libraries
 * @property {string} name
 * @property {string} version
 * @property {Record<string, CasRef>} commands
 * @property {boolean} built false when a claimed build, or this device's earlier one, was taken
 * @property {string} log what the build said
 * @property {number} fuel
 * @property {number} ms
 * @property {{ name: string, reason: string }[]} leftOut
 */
/**
 * @typedef {object} PackageBuildOptions
 * @property {string} [name] the OS (default `dev`)
 * @property {string} [domain]
 * @property {ApproveHttp} approve asked for each download, as in http.mjs
 * @property {HttpRelay | null} [relay]
 * @property {typeof fetch} [fetchFn]
 * @property {number} [maxFuel]
 * @property {Device} [device] (default: this browser's `navigator`)
 * @property {(message: string) => void} [onProgress]
 * @property {Readonly<Record<string, string>>} [cacheKeys] whose signature on what was built is trusted: public keys by name (default: nixpkgs' own)
 */

/**
 * The end of a package's name that holds headers and libraries: in `/usr/include`, `/usr/lib` and `/usr/share` the
 * programs of the OS see the files of all these packages, so `cc`, `pkg-config` and configure scripts find them.
 */
export const DEV_PACKAGE = '-dev'

/** The content that goes to the log with a build: its packages, by their hashes. @param {PackageBuild} built */
const contentOf = built => [built.ref, ...Object.values(built.commands)].map(ref => ref.slice('cas:sha256-'.length))

/** @param {string} code @param {string} message @param {Record<string, unknown>} [more] */
const failure = (code, message, more = {}) => Object.assign(new Error(message), { code, ...more })
const sha256 = sha256Hex

/** A string in the Nix language. */
export const nixString = (/** @type {string} */ text) => `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('${', '\\${').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')}"`

/** A name for a derivation, from a directory's or a file's. */
const plainName = (/** @type {string} */ path) => (path.split('/').filter(Boolean).at(-1) ?? 'package')
  .replace(/\.(?:tar(?:\.\w+)?|tgz|tbz2?|txz)$/u, '').replaceAll(/[^A-Za-z0-9+._-]/gu, '-').replace(/^\.+/u, '') || 'package'

/** What `mkDerivation` does for a source without a recipe. `make install` is told where in either way that is customary. */
const fromSource = (/** @type {string} */ name, /** @type {string} */ src) =>
  `with import <nixpkgs> {}; stdenv.mkDerivation { name = ${nixString(name)}; src = ${src}; makeFlags = [ "PREFIX=$(out)" "prefix=$(out)" ]; }`

/**
 * The words `nix build` takes for a source.
 * @param {EvaluatedSource} source
 * @param {{ recipe?: boolean }} [found] whether the directory has a `default.nix`
 */
export function nixArguments(source, { recipe = false } = {}) {
  if ('attr' in source) {
    if (!/^[A-Za-z_][\w'+-]*(?:\.[A-Za-z0-9_][\w'+-]*)*$/u.test(source.attr)) throw failure('PKG_BUILD_SOURCE_INVALID', `'${source.attr}' is not the name of a package`)
    return [`nixpkgs#${source.attr}`]
  }
  if ('dir' in source) {
    if (!/^\/mnt\/./u.test(source.dir) || source.dir.split('/').includes('..')) throw failure('PKG_BUILD_SOURCE_INVALID', `'${source.dir}' is not a directory of the drive`)
    // A path of the language, made from a string: the directory's name may have any character
    return recipe ? ['--file', `${source.dir}/default.nix`] : ['--expr', fromSource(plainName(source.dir), `/. + ${nixString(source.dir)}`)]
  }
  if (!/^https:\/\/[^/]/u.test(source.url) || !/^[0-9a-f]{64}$/u.test(source.sha256 ?? '')) throw failure('PKG_BUILD_SOURCE_INVALID', 'a tarball needs an https address and its SHA-256')
  return ['--expr', fromSource(plainName(new URL(source.url).pathname), `fetchurl { url = ${nixString(source.url)}; sha256 = "${source.sha256}"; }`)]
}

/** A person's word for a source: an address, a path (from `cwd`) or an attribute. @returns {BuildSource} */
export function buildSource(/** @type {string} */ text, cwd = '/mnt') {
  if (/^https?:\/\//u.test(text)) {
    const [url, sum] = text.split('#sha256=')
    return { url, ...(sum ? { sha256: sum } : {}) }
  }
  if (!/^(?:\/|\.\.?(?:\/|$))/u.test(text)) return { attr: text.replace(/^nixpkgs#/u, '') }
  /** @type {string[]} */
  const parts = []
  for (const part of (text.startsWith('/') ? text : `${cwd}/${text}`).split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return { dir: '/' + parts.join('/') }
}

/** @param {string} record @param {string} name */
const recordField = (record, name) => new RegExp(`^${name}: (.*)$`, 'mu').exec(record)?.[1]

/**
 * Whether a cache's record is of this store path and one of the keys signed what it says of the content: its
 * hash, its size and what it refers to. The address and the packing are not signed, and need not be.
 * @param {string} record
 * @param {string} path
 * @param {Readonly<Record<string, string>>} keys
 */
async function isSigned(record, path, keys) {
  const [hash, size, references] = ['NarHash', 'NarSize', 'References'].map(name => recordField(record, name) ?? '')
  if (recordField(record, 'StorePath') !== path || !hash) return false
  const said = new TextEncoder().encode(['1', path, hash, size, references.split(' ').filter(Boolean).map(name => `/nix/store/${name}`).join(',')].join(';'))
  const bytes = (/** @type {string} */ base64) => Uint8Array.from(atob(base64), c => c.charCodeAt(0))
  for (const [, name, signature] of record.matchAll(/^Sig: ([^:\n]+):([0-9A-Za-z+/=]+)$/gmu)) {
    if (!Object.hasOwn(keys, name)) continue
    try {
      const key = await crypto.subtle.importKey('raw', bytes(keys[name]), 'Ed25519', false, ['verify'])
      if (await crypto.subtle.verify('Ed25519', key, bytes(signature), said)) return true
    } catch {
      continue
    }
  }
  return false
}

/**
 * The spec of a build (Chronolog's `buildKey` makes its key): the derivation, the OS image, whose
 * programs the build ran, and the installed packages that take the place of one of them. Installed libraries
 * are named too: a recipe's compiler does not look in `/usr`, but nothing keeps a build from doing so. One whose own
 * tests ran is another build, and so is one that took nothing from nixpkgs' cache.
 * @param {{ derivation: string, uses: readonly string[], image: string, packages: Readonly<Record<string, string>>, check?: boolean, fromSource?: boolean }} build
 */
export async function nixBuildSpec({ derivation, uses, image, packages, check = false, fromSource = false }) {
  const libraries = Object.keys(packages).filter(name => name.endsWith(DEV_PACKAGE))
  const own = [...new Set([...uses, 'pkg-build', ...libraries])].filter(name => Object.hasOwn(packages, name)).sort().map(name => [name, packages[name]])
  return { format: NIX_BUILD_FORMAT, source: await sha256(JSON.stringify([NIX_BUILD_FORMAT, derivation, image, own, ...(check ? ['check'] : []), ...(fromSource ? ['source'] : [])])), profile: { builder: 'pkg-build' }, limits: {} }
}

/** The sources of large programs are over 100 MB. */
const DOWNLOAD = Object.freeze({ maxBytes: 256 * 1024 * 1024, timeoutMs: 600_000 })

/** @typedef {{ readonly userAgent?: string, readonly userAgentData?: { readonly mobile?: boolean } }} Device */
/** Whether this is a phone, which stops a page long before it has the up to 2 GB a build takes. Any other device tries. @param {Device | undefined} device */
const isPhone = device => device?.userAgentData?.mobile ?? /Mobi/u.test(device?.userAgent ?? '')

/**
 * Builds packages, each in a private fork of the OS as it is when the build begins. The fork does not
 * follow the OS: it would run the build again at every change. What was downloaded serves the next
 * build too. `close()` stops the build that runs.
 * @param {Session} app
 * @param {PackageBuildOptions} options
 */
export async function createPackageBuilder(app, {
  name = 'dev', domain, approve, relay = null, fetchFn = globalThis.fetch, maxFuel = PKG_BUILD_FUEL, onProgress = () => {}, cacheKeys = CACHE_KEYS,
  device = /** @type {Device | undefined} */ (globalThis.navigator),
}) {
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  // A build runs minutes: with a signal its commands leave the page's thread, and `close()` stops it
  const stop = new AbortController()
  const sandbox = await openSandbox(app, { name, domain: resolvedDomain })
  /** The fork of the build that runs. @type {ForkedSandbox} */
  let fork
  /** What was downloaded, by its place on a fork's drive. @type {Map<string, { ref: CasRef, size: number }>} */
  const downloads = new Map()

  // What a build downloads stays on this device: the log gets the finished package only
  const store = async (/** @type {Uint8Array} */ bytes) => (await putBlobDag(app.cas, bytes, 'public')).hash
  const local = {
    publicKeyHex: app.publicKeyHex,
    logId: app.logId,
    content: /** @type {Pick<Session['content'], 'get' | 'put'>} */ (/** @type {unknown} */ ({
      put: async (/** @type {Uint8Array} */ bytes) => ({ hash: await store(bytes) }),
      get: (/** @type {{ hash: string }} */ { hash }) => readBlobDag(app.cas, hash, 'public'),
    })),
  }
  const keep = async (/** @type {string} */ path, /** @type {Uint8Array} */ bytes) => {
    const blob = { ref: casRef(await store(bytes)), size: bytes.byteLength }
    downloads.set(path, blob)
    await fork.fs.write(path, blob)
  }

  /** @returns {Promise<Uint8Array | string>} the file at `url`, or why it is not to be had */
  async function download(/** @type {string} */ url) {
    const request = { format: 'chronolog-http/v2', id: (await sha256(url)).slice(0, 40), url, method: /** @type {const} */ ('GET') }
    const receipt = await releaseHttpRequest(local, request, { approve, relay, fetchFn, program: 'pkg build', ...DOWNLOAD })
    if (!receipt || receipt.error !== undefined) return receipt?.error ?? 'invalid'
    return receipt.status === 200 ? readHttpBody(local, receipt, DOWNLOAD) : `status ${receipt.status}`
  }

  /** Why the cache gave nothing, by the file's name. @type {Map<string, string>} */
  const notCached = new Map()

  /** What the cache says of each store path, or why it says nothing. @type {Map<string, Promise<Uint8Array | string>>} */
  const records = new Map()

  /** @param {string} path */
  function recordOf(path) {
    const hash = path.slice('/nix/store/'.length, '/nix/store/'.length + 32)
    if (!/^[0-9a-z]{32}$/u.test(hash)) throw failure('PKG_BUILD_FAILED', `${path} is not a path of the store`)
    const record = records.get(hash) ?? download(`${CACHE}${hash}.narinfo`)
    records.set(hash, record)
    return { hash, record }
  }

  /** Brings the cache's record of a store path when its signature holds, or a word that there is none to go by. @param {string} path */
  async function bringRecord(path) {
    const { hash, record } = recordOf(path)
    const info = await record
    if (typeof info !== 'string' && await isSigned(new TextDecoder().decode(info), path, cacheKeys)) await keep(`${DIR}/downloads/${hash}.narinfo`, info)
    else await keep(`${DIR}/downloads/${hash}.absent`, new Uint8Array())
  }

  /** Brings what the cache has under a store path, or a word that it has nothing to give. @param {string} what @param {string} path */
  async function bringCached(what, path) {
    const { hash, record } = recordOf(path)
    onProgress(`downloading ${what} from ${new URL(CACHE).host}`)
    const info = await record
    const field = (/** @type {string} */ name) => typeof info === 'string' ? undefined : recordField(new TextDecoder().decode(info), name)
    const url = field('URL'), ending = ARCHIVE_ENDINGS.get(field('Compression') ?? 'none')
    const archive = url && ending && /^nar\/[0-9a-z.]+$/u.test(url) ? await download(CACHE + url) : typeof info === 'string' ? info : 'invalid'
    if (typeof archive === 'string') {
      notCached.set(what, archive)
      await keep(`${DIR}/downloads/${hash}.absent`, new Uint8Array())
    } else await keep(`${DIR}/downloads/${hash}.${ending}`, archive)
  }

  /** Brings a file from the first of its addresses that has it. @param {string} what @param {readonly string[]} urls */
  async function bring(what, urls) {
    const cached = notCached.get(what)
    const refused = cached === undefined ? [] : [`${new URL(CACHE).host}: ${cached}`]
    for (const url of urls.filter(url => url.startsWith('https://'))) {
      onProgress(`downloading ${what} from ${new URL(url).host}`)
      const got = await download(url)
      if (typeof got !== 'string') {
        await keep(`${DIR}/downloads/${await sha256(url)}`, got)
        return got
      }
      refused.push(`${new URL(url).host}: ${got}`)
      if (got === 'denied') break
    }
    throw failure('PKG_BUILD_DOWNLOAD', `${what} could not be downloaded (${refused.join('; ') || 'it has no https address'})`)
  }

  /** What the runs of this build have used, which a failure tells too. */
  let fuel = 0
  /** @param {string[]} argv @returns {Promise<SandboxExecResult>} */
  async function run(argv) {
    const ran = await fork.exec(argv, { cwd: '/mnt', maxFuel, maxOutputLines: 0, spillover: false, signal: stop.signal })
    fuel += ran.telemetry.fuelUsed ?? 0
    return ran
  }

  /** @param {string[]} argv @param {string} code */
  async function must(argv, code) {
    const ran = await run(argv)
    if (!ran.ok) throw failure(code, `${ran.stderr.trim() || ran.stdout.trim().split('\n').at(-1) || ran.code}`, { log: ran.stdout, exitCode: ran.exitCode, reason: ran.code })
    return ran
  }

  /** The package under `ref`, when this device has it or can fetch it. @param {string} hash */
  async function stored(hash) {
    await app.session.fetchContent([hash])
    const node = await app.cas.get(hash)
    return node && decodePackageNode(node.bytes, node.links)
  }

  /**
   * With `check` the package's own tests run too, as its recipe has them: they may take many times as long as the build.
   * With `fromSource` nothing that is already built is taken from nixpkgs' cache: scripts and data that a build uses
   * are made here as well.
   * @param {BuildSource} source
   * @param {BuildOptions} [options]
   * @returns {Promise<PackageBuild>}
   */
  async function build(source, options = {}) {
    fork = await sandbox.fork({ follow: false })
    fuel = 0
    try {
      await fork.fs.mkdir(`${DIR}/downloads`, { parents: true })
      for (const [path, blob] of downloads) await fork.fs.write(path, blob)
      return await buildIn(source, options)
    } catch (error) {
      if (error instanceof Error) Object.assign(error, { fuel })
      throw error
    } finally {
      await fork.discard()
    }
  }

  /**
   * @param {BuildSource} source
   * @param {BuildOptions} options
   * @returns {Promise<PackageBuild>}
   */
  async function buildIn(source, { check = false, fromSource = false }) {
    const started = performance.now()
    if (isPhone(device)) throw failure('PKG_BUILD_PHONE', 'a build takes up to 2 GB of memory, more than a phone gives a page; build it on a computer, and the package is here too once it is installed')
    const { packages: installed, image } = await fork.inspect({ repoMap: false })
    const packages = Object.fromEntries(installed.map(p => [p.name, /** @type {string} */ (p.ref)]))
    let plan = `${DIR}/plan.json`
    if ('plan' in source) plan = source.plan
    else {
      if ((await run(['nix', '--version'])).exitCode === NOT_FOUND) throw failure('PKG_BUILD_NEEDS_NIX', 'pkg build needs the package nix: pkg add nix')
      if ('url' in source && !source.sha256) source = { ...source, sha256: await sha256(await bring(plainName(source.url), [source.url])) }
      const recipe = 'dir' in source && await fork.fs.exists(`${source.dir}/default.nix`)
      onProgress('evaluating')
      await must(['nix', 'build', '--plan', plan, ...nixArguments(source, { recipe })], 'PKG_BUILD_EVALUATION')
    }
    const described = await must(['pkg-build', '--plan', plan, '--describe'], 'PKG_BUILD_IMPOSSIBLE')
    /** @type {{ derivation: string, uses: string[] }} */
    const { derivation, uses } = JSON.parse(described.stdout)
    const spec = await nixBuildSpec({ derivation, uses, image: JSON.stringify(image), packages, check, fromSource })
    const key = buildKey(spec)
    const builds = await app.session.programBuilds({ domain: resolvedDomain, topic })
    const known = await builds.find(key)
    const taken = known && await stored(known)
    if (taken) {
      return { derivation, key, ref: casRef(known), name: taken.name ?? '', version: taken.version ?? '', commands: /** @type {Record<string, CasRef>} */ ({ ...taken.files }),
        built: false, log: '', fuel, ms: performance.now() - started, leftOut: [] }
    }
    let ran
    /** @type {Set<string>} */
    const brought = new Set()
    for (;;) {
      onProgress(`building ${derivation.replace(/^.*?-|\.drv$/gu, '')}`)
      ran = await run(['pkg-build', '--plan', plan, '--keep', DIR, ...(check ? ['--check'] : []), ...(fromSource ? ['--from-source'] : []), '--fuel', `${Math.floor(maxFuel * 0.99)}`])
      if (ran.exitCode !== DOWNLOAD_FIRST) break
      /** @type {{ name: string, store?: string, record?: string, urls?: string[] }[]} */
      const wanted = JSON.parse(await fork.fs.read(`${DIR}/wanted.json`) ?? '[]')
      for (const file of wanted) {
        const id = file.record ? `record ${file.record}` : file.store ?? (file.urls ?? []).join('\n')
        if (brought.has(id)) throw failure('PKG_BUILD_DOWNLOAD', `the build does not take the ${file.name} it was given`)
        brought.add(id)
      }
      if (wanted.some(file => file.record)) onProgress(`asking ${new URL(CACHE).host} what it has`)
      const queue = wanted.values()
      const fetchNext = async () => {
        const { value: file } = queue.next()
        if (file?.record) await bringRecord(file.record)
        else if (file?.store) await bringCached(file.name, file.store)
        else if (file) await bring(file.name, file.urls ?? [])
        return file !== undefined
      }
      // The first alone: who allows its origin is not asked again for the others
      if (await fetchNext()) await Promise.all(Array.from({ length: DOWNLOADS_AT_ONCE }, async () => { while (await fetchNext()); }))
    }
    if (!ran.ok) throw failure('PKG_BUILD_FAILED', ran.stderr.trim() || `the build ended with status ${ran.exitCode ?? ran.code}`, { log: ran.stdout, exitCode: ran.exitCode, reason: ran.code })

    /** @type {BuiltPackage} */
    const made = JSON.parse(await fork.fs.read(`${DIR}/package/package.json`) ?? 'null')
    const read = async (/** @type {string} */ path) => {
      const bytes = await fork.fs.readBytes(`${DIR}/package/${path}`)
      if (!bytes) throw failure('PKG_BUILD_FAILED', `the package has no ${path}`)
      if (!path.startsWith('bin/')) return bytes
      admitWasmProgram(bytes, { profile: 'posix' })
      return bytes
    }
    const { commands } = await putConvertedPackage(app.cas, { attr: 'attr' in source ? source.attr : made.pname, ...made }, read)
    // A library, and those that a program with it needs too
    for (const { pname, version, dev, from } of [{ ...made, from: 'dev' }, ...(made.libraries ?? []).map(library => ({ ...library, from: `libraries/${library.pname}` }))]) {
      if (!dev?.length) continue
      const name = pname + DEV_PACKAGE
      /** @type {Record<string, Uint8Array>} */
      const files = {}
      for (const path of dev) files[path] = await read(`${from}/${path}`)
      commands[name] = (await putPackageDag(app.cas, { name, version, runtime: 'wasi-proc-v3', files,
        tool: { description: `Headers and libraries of ${pname} ${version}` } }, 'public')).ref
    }
    const { hash, ref } = await putPackageDag(app.cas, { name: made.name, version: made.version, runtime: 'wasi-proc-v3', fileRefs: commands }, 'public')
    await builds.built(key, ref, spec.format)
    return { derivation, key, ref: casRef(hash), name: made.name, version: made.version, commands: /** @type {Record<string, CasRef>} */ (commands), built: true, log: ran.stdout, fuel, ms: performance.now() - started, leftOut: made.leftOut }
  }

  return {
    build,
    /** Stops the build that is running, and drops its fork. */
    async close() {
      stop.abort(failure('PKG_BUILD_STOPPED', 'the build was stopped'))
      await fork?.discard()
    },
  }
}

/**
 * Installs a finished build's commands and libraries in the OS, all in one write: `/pkg/<name>` for everybody
 * there. Someone who may not install gets the log's refusal as `code`.
 * @param {Session} app
 * @param {PackageBuild} built
 * @param {{ name?: string, domain?: string, operationId?: string }} [options]
 */
export async function installPackageBuild(app, built, { name = 'dev', domain, operationId } = {}) {
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  const refs = Object.entries(built.commands)
  const op = await submitOperation(app, { domain: resolvedDomain, operationId, content: contentOf(built),
    updates: refs.map(([command, ref]) => ({ topic, command: 'installPackage', input: { name: command, ref, description: `${built.name} ${built.version}` } })) })
  const { outcome, rejectionCode } = await observeOperation(op)
  return { outcome, code: rejectionCode ?? null }
}

/**
 * `pkg build`: builds `source` and installs it.
 * @param {Session} app
 * @param {BuildSource | string} source
 * @param {PackageBuildOptions & BuildOptions} options
 */
export async function buildPackage(app, source, options) {
  const builder = await createPackageBuilder(app, options)
  try {
    const built = await builder.build(typeof source === 'string' ? buildSource(source) : source, { check: options.check, fromSource: options.fromSource })
    return { ...built, installed: await installPackageBuild(app, built, options) }
  } finally {
    await builder.close()
  }
}

const BUILDS = '/.chronolog/builds'
export const PKG_BUILD_RESULT_FORMAT = 'chronolog-pkg-build-result/v1'

/**
 * Runs the builds that `pkg build` asks for in this device's terminals, one at a time, and writes
 * what came of each beside its request: `<id>/result.json` and `<id>/log.txt`. A finished build
 * files the same `sudo` request as `pkg add` does, since installing changes the OS for everyone.
 * @param {Session} app
 * @param {PackageBuildOptions & { drive?: string, onError?: (error: unknown) => void }} options
 */
export function servePackageBuilds(app, { drive = 'vfs', onError = error => console.warn('pkg build failed', error), ...options }) {
  const { name = 'dev', domain } = options
  const resolvedDomain = resolveTopicDomain(app, osTopic(name), domain)
  /** @type {Awaited<ReturnType<typeof createPackageBuilder>> | null} */
  let builder = null
  /** Requests this page has taken; what is not answered when it closes, it takes again when it opens. @type {Set<string>} */
  const taken = new Set()
  let line = Promise.resolve()
  /** @type {(() => void) | null} */
  let unsubscribe = null

  const list = async (/** @type {string} */ path) => /** @type {VfsEntry[] | null} */ (await queryOptionalTopic(app, drive, { query: 'readdir', arguments: { path } })) ?? []

  /** @param {string} id */
  async function serve(id) {
    const sandbox = await openSandbox(app, { name, domain: resolvedDomain })
    /** @type {{ source?: unknown, cwd?: unknown, check?: unknown, fromSource?: unknown } | null} */
    const request = JSON.parse(await sandbox.fs.read(`/mnt${BUILDS}/${id}.json`) ?? 'null')
    if (typeof request?.source !== 'string') return
    /** @type {Record<string, unknown>} */
    let result
    let log = ''
    /** @type {readonly string[]} */
    let content = []
    try {
      builder ??= await createPackageBuilder(app, options)
      const built = await builder.build(buildSource(request.source, typeof request.cwd === 'string' ? request.cwd : '/mnt'), { check: request.check === true, fromSource: request.fromSource === true })
      const { log: said, ...rest } = built
      log = said
      content = contentOf(built)
      const install = ['chronolog', 'pkg', 'install', ...Object.entries(built.commands).map(([command, ref]) => `${command}=${ref}`)]
      result = { format: PKG_BUILD_RESULT_FORMAT, ok: true, ...rest, install }
    } catch (error) {
      if (!unsubscribe) return // stopped with the page, which takes the request again when it opens
      const { code = null, message, log: said } = /** @type {Error & { code?: string, log?: string }} */ (error)
      log = said ?? ''
      result = { format: PKG_BUILD_RESULT_FORMAT, ok: false, code, message }
    }
    const write = (/** @type {string} */ path, /** @type {string} */ text) => ({ topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: `${BUILDS}/${id}/${path}`, text } } })
    await observeOperation(await submitOperation(app, { domain: resolvedDomain, operationId: `pkg-build.${id}`, content: [...content], updates: [
      { topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: `${BUILDS}/${id}` } } }, write('log.txt', log), write('result.json', JSON.stringify(result, null, 2) + '\n')] }))
    if (result.ok) await sandbox.exec(['sudo', ...(/** @type {string[]} */ (result.install))])
  }

  async function scan() {
    const entries = await list(BUILDS)
    const names = new Set(entries.map(entry => entry.path.split('/').at(-1)))
    for (const entry of entries) {
      const id = /^([0-9a-f]{16})\.json$/u.exec(entry.path.split('/').at(-1) ?? '')?.[1]
      if (!id || taken.has(id) || names.has(id) || entry.createdBy !== principalOf(app.publicKeyHex)) continue
      taken.add(id)
      line = line.then(() => unsubscribe ? serve(id) : undefined).catch(onError)
    }
  }

  return {
    start() {
      if (unsubscribe) return
      unsubscribe = app.onChange(change => {
        if (!change?.changedTopics || change.changedTopics.some(topic => topic === drive)) void scan().catch(onError)
      })
      void scan().catch(onError)
    },
    /** Until every build asked for so far has ended. */
    async idle() { await scan(); await line },
    async stop() {
      unsubscribe?.()
      unsubscribe = null
      await builder?.close()
      await line
    },
  }
}
