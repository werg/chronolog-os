// SPDX-License-Identifier: MIT
// Runs the real uses of converted packages (real-uses.mjs) in an OS on the Chronolog this checkout has:
// scripts in its shell, terminal sessions as its jobs, with a drive at /mnt.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as kernel from '@chronolog/peer-session/kernel'
import { openJobOs, plain } from '../../tests/job-helpers.mjs'
import { present } from '../../tests/present.mjs'
import { copyDags } from '../wasm-os/src/converge.mjs'
import { putJobProgram } from '../wasm-os/src/jobs.mjs'
import { privateImageCacheDir } from '../wasm-os/src/image-cache.mjs'
import { nixCatalogueCacheDir } from '../wasm-os/src/nix-catalogue-node.mjs'
import { runOnOs } from '../wasm-os/src/os.mjs'
import { FILES, REAL_USES } from './real-uses.mjs'

/** @import { Cas, CasRef } from '../wasm-os/src/shapes.mjs' */
/** @import { RealUse } from './real-uses.mjs' */
/** @typedef {{ attr: string, does: string, ok: boolean, missing: string[], detail: string }} UseResult `missing`: commands the use needs that are not here */

/** Where packages are mounted: /bin on a Chronolog with the POSIX process profile, /pkg before it. */
const BIN = 'compileWasmFork' in kernel ? '/bin/' : '/pkg/'
const CHRONOLOG_PIN = resolve(import.meta.dirname, '../../vendor/chronolog/PIN.json')
const COMMAND = /\/bin\/([\w.+-]*\w)/gu

/** The commands a use needs: those it names, and those they start. @param {RealUse} use @returns {string[]} */
export function commandsOf(use) {
  const scripts = 'sh' in use ? [use.sh] : [use.before ?? '', '/bin/' + use.argv[0], use.after ?? '']
  return [...new Set([...scripts.flatMap(script => [...script.matchAll(COMMAND)].map(m => m[1])), ...'needs' in use ? use.needs ?? [] : []])]
}

/** A script with its commands under `bin` and the files it names beside it. @param {string} script @param {string} bin */
export function scriptFor(script, bin) {
  const files = Object.keys(FILES).filter(name => script.includes(name)).map(name => `echo ${FILES[name]} | base64 -d > ${name}\n`)
  return files.join('') + script.replaceAll('/bin/', bin)
}

/** The module of a command. @param {Cas} cas @param {CasRef} ref */
async function moduleOf(cas, ref) {
  const { files, wasm } = kernel.decodePackageNode(present(await cas.get(kernel.parseCasRef(ref), 'public')).bytes)
  return present(await kernel.readBlobDag(cas, kernel.parseCasRef(files[present(wasm).entry])))
}

/**
 * A command as a terminal program. The image's job builds are optimised, which takes minutes for some; here only one
 * that Chronolog refuses as too complex otherwise. Kept in this machine's cache, for the image and the catalogue are
 * each checked.
 * @param {Uint8Array} bytes
 * @returns {ReturnType<typeof kernel.compileWasmContinuation>}
 */
async function terminalProgram(bytes) {
  const key = createHash('sha256').update(readFileSync(CHRONOLOG_PIN)).update(bytes).digest('hex')
  const dir = privateImageCacheDir(join(nixCatalogueCacheDir(), 'terminal-programs'))
  const path = dir && join(dir, key)
  if (path && existsSync(path + '.json')) return { ...JSON.parse(readFileSync(path + '.json', 'utf8')), bytes: new Uint8Array(readFileSync(path + '.wasm')) }
  const program = await buildTerminalProgram(bytes)
  if (path) {
    const { bytes: wasm, ...manifest } = program
    writeFileSync(path + '.wasm', wasm)
    writeFileSync(path + '.json', JSON.stringify(manifest))
  }
  return program
}

/** @param {Uint8Array} bytes */
async function buildTerminalProgram(bytes) {
  const options = /** @type {const} */ ({ maxMemoryBytes: 64 << 20, allowWasi: true, polls: 'io' })
  const quick = await kernel.compileWasmContinuation(bytes, { ...options, optimize: 'none' })
  return kernel.wasmCompileCost(quick.bytes) === null ? quick : kernel.compileWasmContinuation(bytes, options)
}

/**
 * Run the uses of every package of `packages`, which are in `cas`. The result names the commands that may be offered:
 * of a package whose uses all pass, those that a use names; of any other package, none.
 * @param {Cas} cas
 * @param {readonly { attr: string, commands: readonly { name: string, pkgRef: CasRef }[] }[]} packages where two have a
 *   command of one name, the first one's is what other packages' uses get
 * @param {{ report?: (result: UseResult) => void, only?: ReadonlySet<string> }} [options] `only`: the attributes to run,
 *   while the other packages are there for their uses
 * @returns {Promise<Map<string, { commands: Set<string>, failed: UseResult[] }>>} by attribute
 */
export async function provenCommands(cas, packages, { report = () => {}, only } = {}) {
  /** @type {Record<string, CasRef>} */
  const all = {}
  for (const pkg of packages) for (const c of pkg.commands) all[c.name] ??= c.pkgRef
  const proven = new Map()
  for (const { attr, commands } of packages) {
    if (only && !only.has(attr)) continue
    const results = REAL_USES[attr] ? await runRealUses(cas, attr, { ...all, ...Object.fromEntries(commands.map(c => [c.name, c.pkgRef])) })
      : [{ attr, does: '', ok: false, missing: [], detail: 'no use is written for it in packages/nix-autoport/real-uses.mjs' }]
    results.forEach(report)
    const failed = results.filter(r => !r.ok)
    const named = new Set((REAL_USES[attr] ?? []).flatMap(commandsOf))
    proven.set(attr, { failed, commands: new Set(failed.length ? [] : commands.map(c => c.name).filter(name => named.has(name))) })
  }
  return proven
}

/**
 * Run the uses of the package `attr` in an OS that has the commands they name and no others.
 * @param {Cas} cas
 * @param {string} attr
 * @param {Record<string, CasRef>} commands the packages of the commands there are, in `cas`; those of `attr` itself
 *   where another package has a command of the same name
 * @returns {Promise<UseResult[]>}
 */
export async function runRealUses(cas, attr, commands) {
  const uses = (REAL_USES[attr] ?? []).map(use => ({ use, missing: commandsOf(use).filter(name => !(name in commands)) }))
  const packages = Object.fromEntries(uses.flatMap(({ use }) => commandsOf(use)).filter(name => name in commands).map(name => [name, commands[name]]))
  /** @type {(() => Promise<unknown> | void)[]} */
  const closing = []
  try {
    const os = await openJobOs({ after: (/** @type {() => Promise<unknown>} */ close) => closing.push(close) }, async (/** @type {Cas} */ own) => {
      await copyDags(own, Object.values(packages), cas)
      /** @type {Record<string, CasRef>} */
      const jobs = {}
      for (const { use, missing } of uses) {
        if ('argv' in use && !missing.length) jobs[use.argv[0]] ??= await putJobProgram(own, await terminalProgram(await moduleOf(own, packages[use.argv[0]])), { packages })
      }
      return jobs
    }, { os: { packages, exceptions: 'wasm-eh-v1' } })
    // Where people work: a folder of the drive, entered with cd, whose name has a space.
    const shell = async (/** @type {string} */ script, /** @type {string} */ folder) =>
      present((await runOnOs(os.app, { name: 'dev', cmd: `mkdir -p '/mnt/${folder}'; cd '/mnt/${folder}'\n` + scriptFor(script, BIN), cwd: '/mnt' })).result)
    /** @type {UseResult[]} */
    const results = []
    for (const [i, { use, missing }] of uses.entries()) {
      const wrong = missing.length ? `needs ${missing.join(', ')}` : await tryUse(use, i).catch(error => String(error))
      results.push({ attr, does: use.does, ok: wrong === '', missing, detail: wrong })
    }
    return results

    /** What went wrong, or ''. @param {RealUse} use @param {number} i */
    async function tryUse(use, i) {
      if ('sh' in use) {
        const { stdout, stderr, exitCode } = await shell(use.sh, `real uses/${i}`)
        return stdout === use.stdout ? '' : `exit ${exitCode}, printed ${JSON.stringify(stdout)}, not ${JSON.stringify(use.stdout)}; stderr ${JSON.stringify(String(stderr).slice(0, 600))}`
      }
      if (use.before !== undefined) {
        const { exitCode, stderr } = await shell(use.before, '.')
        if (exitCode !== 0) return `before: exit ${exitCode}, ${stderr}`
      }
      const pid = `use-${i}`
      let proc = present(await os.settle(pid, await os.exec([...use.argv], pid)))
      let screen = proc.stdoutDelta
      // A program that only waits for the time to pass is due again without a key.
      const idle = async () => {
        while (proc.status === 'waiting' && Number.isSafeInteger(proc.nextDeadlineMs)) {
          const next = present(await os.settle(pid, await os.step(pid)))
          screen += next.stdoutDelta
          proc = next
        }
      }
      for (const key of use.keys) {
        if (proc.status !== 'waiting') return `${proc.status} before ${JSON.stringify(key)}: ${plain(screen).slice(-400)}`
        proc = present(await os.settle(pid, await os.send(pid, key)))
        screen += proc.stdoutDelta
      }
      if (!use.keys.length) await idle()
      const shown = plain(screen)
      if (proc.status !== 'exited' || proc.exitCode !== (use.exitCode ?? 0)) return `${proc.status}, exit ${proc.exitCode}: ${shown.slice(-400)}`
      const absent = use.shows.find(pattern => !pattern.test(shown))
      if (absent) return `the screen never showed ${absent}: ${shown.slice(-400)}`
      const after = use.after === undefined ? '' : (await shell(use.after, '.')).stdout
      return after === (use.stdout ?? '') ? '' : `afterwards ${JSON.stringify(after)}, not ${JSON.stringify(use.stdout)}`
    }
  } finally {
    for (const close of closing) await close()
  }
}
