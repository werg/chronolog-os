// SPDX-License-Identifier: MIT
// Runs the real uses of converted packages (real-uses.ts) in an OS on the Chronolog this checkout has:
// scripts in its shell, terminal sessions as its jobs, with a drive at /mnt.
import { continuationFile, readContinuationFile } from '../wasm-os/src/continuation-file.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as kernel from '@chronolog/peer-session/kernel'
import { openJobOs, plain } from '../../tests/job-helpers.ts'
import { present } from '../../tests/present.ts'
import { copyDags } from '../wasm-os/src/converge.ts'
import { putJobProgram } from '../wasm-os/src/jobs.ts'
import { privateImageCacheDir } from '../wasm-os/src/image-cache.ts'
import { nixCatalogueCacheDir } from '../wasm-os/src/nix-catalogue-node.ts'
import { runOnOs } from '../wasm-os/src/os.ts'
import { FILES, REAL_USES } from './real-uses.ts'

import type { Cas, CasRef } from '../wasm-os/src/shapes.ts'
import type { RealUse } from './real-uses.ts'
/** `missing`: commands the use needs that are not here */
export type UseResult = { attr: string, does: string, ok: boolean, missing: string[], detail: string }

/** Where packages are mounted. */
const BIN = '/bin/'
const CHRONOLOG_BUILD = resolve(import.meta.dirname, '../../node_modules/@chronolog/peer-session/provenance.json')
const COMMAND = /\/bin\/([\w.+-]*\w)/gu

/** The commands a use needs: those it names, and those they start. */
export function commandsOf(use: RealUse): string[] {
  const scripts = 'sh' in use ? [use.sh] : [use.before ?? '', '/bin/' + use.argv[0], use.after ?? '']
  return [...new Set([...scripts.flatMap(script => [...script.matchAll(COMMAND)].map(m => m[1]).filter((s): s is string => s !== undefined)), ...'needs' in use ? use.needs ?? [] : []])]
}

/** A script with its commands under `bin` and the files it names beside it. */
export function scriptFor(script: string, bin: string) {
  const files = Object.keys(FILES).filter(name => script.includes(name)).map(name => `echo ${FILES[name]} | base64 -d > ${name}\n`)
  return files.join('') + script.replaceAll('/bin/', bin)
}

/** The module of a command. */
async function moduleOf(cas: Cas, ref: CasRef) {
  const { files, wasm } = kernel.decodePackageNode(present(await cas.get(kernel.parseCasRef(ref), 'public')).bytes)
  return present(await kernel.readBlobDag(cas, kernel.parseCasRef(present(files[present(wasm).entry]))))
}

/**
 * A command as a terminal program. The image's job builds are optimised, which takes minutes for some; here only one
 * that Chronolog refuses as too complex otherwise. Kept in this machine's cache, for the image and the catalogue are
 * each checked.
 */
async function terminalProgram(bytes: Uint8Array): ReturnType<typeof kernel.compileWasmContinuation> {
  const key = createHash('sha256').update(readFileSync(CHRONOLOG_BUILD)).update(bytes).digest('hex')
  const dir = privateImageCacheDir(join(nixCatalogueCacheDir(), 'terminal-programs'))
  const path = dir && join(dir, key)
  if (path && existsSync(path + '.json')) return readContinuationFile(JSON.parse(readFileSync(path + '.json', 'utf8')), new Uint8Array(readFileSync(path + '.wasm')), path)
  const program = await buildTerminalProgram(bytes)
  if (path) {
    const { wasm, manifest } = continuationFile(program)
    writeFileSync(path + '.wasm', wasm)
    writeFileSync(path + '.json', JSON.stringify(manifest))
  }
  return program
}

async function buildTerminalProgram(bytes: Uint8Array) {
  const options = ({ maxMemoryBytes: 64 << 20, allowWasi: true, polls: 'io' } as const)
  return kernel.compileWasmContinuation(bytes, options)
}

/**
 * Run the uses of every package of `packages`, which are in `cas`. The result names the commands that may be offered:
 * of a package whose uses all pass, those that a use names; of any other package, none.
 */
export async function provenCommands(cas: Cas, packages: readonly { attr: string, commands: readonly { name: string, pkgRef: CasRef }[] }[], { report = () => {}, only }: { report?: (result: UseResult) => void, only?: ReadonlySet<string> } = {}): Promise<Map<string, { commands: Set<string>, failed: UseResult[] }>> {
  const all: Record<string, CasRef> = {}
  for (const pkg of packages) for (const c of pkg.commands) all[c.name] ??= c.pkgRef
  const proven = new Map<string, { commands: Set<string>, failed: UseResult[] }>()
  for (const { attr, commands } of packages) {
    if (only && !only.has(attr)) continue
    const results = REAL_USES[attr] ? await runRealUses(cas, attr, { ...all, ...Object.fromEntries(commands.map(c => [c.name, c.pkgRef])) })
      : [{ attr, does: '', ok: false, missing: [], detail: 'no use is written for it in packages/nix-autoport/real-uses.ts' }]
    results.forEach(report)
    const failed = results.filter(r => !r.ok)
    const named = new Set((REAL_USES[attr] ?? []).flatMap(commandsOf))
    proven.set(attr, { failed, commands: new Set(failed.length ? [] : commands.map(c => c.name).filter(name => named.has(name))) })
  }
  return proven
}

/** Run the uses of the package `attr` in an OS that has the commands they name and no others. */
export async function runRealUses(cas: Cas, attr: string, commands: Record<string, CasRef>): Promise<UseResult[]> {
  const uses = (REAL_USES[attr] ?? []).map(use => ({ use, missing: commandsOf(use).filter(name => !(name in commands)) }))
  const packages: Record<string, CasRef> = Object.fromEntries(uses.flatMap(({ use }) => commandsOf(use)).flatMap(name => {
    const ref = commands[name]
    return ref !== undefined ? [[name, ref] as const] : []
  }))
  const closing: (() => Promise<unknown> | void)[] = []
  try {
    const os = await openJobOs({ after: (close: () => Promise<unknown>) => closing.push(close) }, async (own: Cas) => {
      await copyDags(own, Object.values(packages), cas)
      const jobs: Record<string, CasRef> = {}
      for (const { use, missing } of uses) {
        if ('argv' in use && !missing.length) {
          const cmd = use.argv[0]
          if (cmd !== undefined) {
            jobs[cmd] ??= await putJobProgram(own, await terminalProgram(await moduleOf(own, present(packages[cmd]))), { packages })
          }
        }
      }
      return jobs
    }, { os: { packages } })
    // Where people work: a folder of the drive, entered with cd, whose name has a space.
    const shell = async (script: string, folder: string) =>
      present((await runOnOs(os.app, { name: 'dev', cmd: `mkdir -p '/mnt/${folder}'; cd '/mnt/${folder}'\n` + scriptFor(script, BIN), cwd: '/mnt' })).result)
    const results: UseResult[] = []
    for (const [i, { use, missing }] of uses.entries()) {
      const wrong = missing.length ? `needs ${missing.join(', ')}` : await tryUse(use, i).catch(error => String(error))
      results.push({ attr, does: use.does, ok: wrong === '', missing, detail: wrong })
    }
    return results

    /** What went wrong, or ''. */
    async function tryUse(use: RealUse, i: number) {
      if ('sh' in use) {
        const { stdout, stderr, exitCode } = await shell(use.sh, `real uses/${i}`)
        return stdout === use.stdout ? '' : `exit ${exitCode}, printed ${JSON.stringify(stdout)}, not ${JSON.stringify(use.stdout)}; stderr ${JSON.stringify(String(stderr).slice(0, 600))}`
      }
      if (use.before !== undefined) {
        const { exitCode, stderr } = await shell(use.before, '.')
        if (exitCode !== 0) return `before: exit ${exitCode}, ${stderr}`
      }
      const pid = `use-${i}`
      let proc = present(await os.settle(pid, await os.exec([...use.argv], pid) as Parameters<typeof os.settle>[1])) as { status?: string; exitCode?: number; nextDeadlineMs?: number; stdoutDelta?: string }
      let screen = String(proc.stdoutDelta ?? '')
      // A program that only waits for the time to pass is due again without a key.
      const idle = async () => {
        while (proc.status === 'waiting' && Number.isSafeInteger(proc.nextDeadlineMs)) {
          const next = present(await os.settle(pid, await os.step(pid))) as { status?: string; exitCode?: number; nextDeadlineMs?: number; stdoutDelta?: string }
          screen += String(next.stdoutDelta ?? '')
          proc = next
        }
      }
      for (const key of use.keys) {
        if (proc.status !== 'waiting') return `${proc.status} before ${JSON.stringify(key)}: ${plain(screen).slice(-400)}`
        proc = present(await os.settle(pid, await os.send(pid, key))) as { status?: string; exitCode?: number; nextDeadlineMs?: number; stdoutDelta?: string }
        screen += String(proc.stdoutDelta ?? '')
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
