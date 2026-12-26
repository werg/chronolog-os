#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Use converted nixpkgs packages for real (packages/nix-autoport/real-uses.ts) and check the results.
//   node scripts/real-uses.ts <converted output>...    outputs of `nix build .#autoport.<target>.<attr>`
//   node scripts/real-uses.ts --catalogue [<attr>...]  the packages of the catalogue
//   node scripts/real-uses.ts --native [<attr>...]     what the native builds of the catalogue's nixpkgs
//                                                       print; from the binary cache, never built here
// One line for each use. A FAIL makes the exit status 1; a use whose commands are not all here is a
// SKIP, which checks nothing: name the outputs that have them too.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { REAL_USES } from '../packages/nix-autoport/real-uses.ts'
import { commandsOf, provenCommands, scriptFor } from '../packages/nix-autoport/run-real-uses.ts'
import { loadNixCatalogue, provideNixPackages } from '../packages/wasm-os/src/nix-catalogue-node.ts'
import { present } from '../tests/present.ts'
import { packageOutput } from '../packages/wasm-os/src/nix/convert.ts'
import { ownedTempDir } from './owned-temp-dir.ts'

import type { CasRef } from '../packages/wasm-os/src/shapes.ts'

/** Print the result of a use. */
function report({ attr, does, ok, missing, detail }: { attr: string, does: string, ok: boolean, missing: readonly string[], detail: string }) {
  if (!ok && !missing.length) process.exitCode = 1
  console.log(`${ok ? 'PASS' : missing.length ? 'SKIP' : 'FAIL'} ${attr} ${does}${detail ? ': ' + detail : ''}`)
}

/** The programs of nixpkgs' own build of `attr`, from the binary cache. */
function nativeBin(rev: string, attr: string) {
  const expr = `let pkgs = import (builtins.getFlake "github:NixOS/nixpkgs/${rev}") { system = "x86_64-linux"; }; in pkgs.lib.getBin pkgs.${attr}`
  const out = execFileSync('nix', ['build', '--impure', '--max-jobs', '0', '--no-link', '--print-out-paths', '--expr', expr], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return join(out.trim().split('\n')[0] ?? '', 'bin')
}

/** Run the uses of `attrs` with the native programs. */
async function native(attrs: readonly string[]) {
  const { catalogue } = await loadNixCatalogue()
  const built: Map<string, string> = new Map()
  const nixpkgsRev = catalogue.packages[0]?.nixpkgsRev
  if (!nixpkgsRev) throw new Error('Catalogue has no packages')
  const programs = (attr: string) => built.get(attr) ?? (built.set(attr, nativeBin(nixpkgsRev, attr)), present(built.get(attr)))
  const dir = ownedTempDir('real-uses-')
  try {
    for (const attr of attrs) {
      for (const [i, use] of (REAL_USES[attr] ?? []).entries()) {
        if (!('sh' in use) || use.native !== undefined) continue
        const cwd = join(dir, `${attr} ${i}`), bin = join(dir, attr + i + '.bin/')
        mkdirSync(cwd)
        mkdirSync(bin)
        for (const name of commandsOf(use)) {
          const owner = [attr, ...(REAL_USES[name] ? [name] : []), ...Object.keys(REAL_USES)].find(a => existsSync(join(programs(a), name)))
          if (owner) symlinkSync(join(programs(owner), name), bin + name)
        }
        const { stdout, stderr } = spawnSync('bash', ['-c', 'umask 022\n' + scriptFor(use.sh, bin)], { cwd, input: '', timeout: 60_000, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, LC_ALL: 'C' } })
        report({ attr, does: use.does, ok: stdout === use.stdout, missing: [],
          detail: stdout === use.stdout ? '' : `printed ${JSON.stringify(stdout)}, not ${JSON.stringify(use.stdout)}; stderr ${JSON.stringify(stderr.slice(0, 600))}` })
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { catalogue: { type: 'boolean' }, native: { type: 'boolean' } } })
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  if (values.native) return native(positionals.length ? positionals : Object.keys(REAL_USES))
  const packages: { attr: string, commands: { name: string, pkgRef: CasRef }[] }[] = []
  if (values.catalogue) {
    const source = await loadNixCatalogue()
    await provideNixPackages(cas, source, source.catalogue.packages.flatMap(p => p.commands.map(c => c.ref)))
    for (const pkg of source.catalogue.packages) packages.push({ attr: pkg.attr, commands: pkg.commands.map(c => ({ name: c.name, pkgRef: c.ref })) })
  } else {
    if (!positionals.length) throw new Error('usage: real-uses.ts [--catalogue | --native] <converted output or attribute>...')
    for (const output of positionals) packages.push(await packageOutput(cas, output, { build: { drvPath: '', outPath: output, narHash: null } }))
  }
  await provenCommands(cas, packages, { report, only: values.catalogue && positionals.length ? new Set(positionals) : undefined })
}

if (process.argv[1] === import.meta.filename) await main()
