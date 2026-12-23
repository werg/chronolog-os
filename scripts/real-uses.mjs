#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Use converted nixpkgs packages for real (packages/nix-autoport/real-uses.mjs) and check the results.
//   node scripts/real-uses.mjs <converted output>...    outputs of `nix build .#autoport.<target>.<attr>`
//   node scripts/real-uses.mjs --catalogue [<attr>...]  the packages of the catalogue
//   node scripts/real-uses.mjs --native [<attr>...]     what the native builds of the catalogue's nixpkgs
//                                                       print; from the binary cache, never built here
// One line for each use. A FAIL makes the exit status 1; a use whose commands are not all here is a
// SKIP, which checks nothing.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { REAL_USES } from '../packages/nix-autoport/real-uses.mjs'
import { commandsOf, runRealUses, scriptFor } from '../packages/nix-autoport/run-real-uses.mjs'
import { loadNixCatalogue, provideNixPackages } from '../packages/wasm-os/src/nix-catalogue-node.mjs'
import { present } from '../tests/present.mjs'
import { packageOutput } from '../packages/wasm-os/src/nix/convert.mjs'

/** @import { CasRef } from '../packages/wasm-os/src/shapes.mjs' */

/** Print the result of a use. @param {{ attr: string, does: string, ok: boolean, missing: readonly string[], detail: string }} result */
function report({ attr, does, ok, missing, detail }) {
  if (!ok && !missing.length) process.exitCode = 1
  console.log(`${ok ? 'PASS' : missing.length ? 'SKIP' : 'FAIL'} ${attr} ${does}${detail ? ': ' + detail : ''}`)
}

/** The programs of nixpkgs' own build of `attr`, from the binary cache. @param {string} rev @param {string} attr */
function nativeBin(rev, attr) {
  const expr = `let pkgs = import (builtins.getFlake "github:NixOS/nixpkgs/${rev}") { system = "x86_64-linux"; }; in pkgs.lib.getBin pkgs.${attr}`
  const out = execFileSync('nix', ['build', '--impure', '--max-jobs', '0', '--no-link', '--print-out-paths', '--expr', expr], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return join(out.trim().split('\n')[0], 'bin')
}

/** Run the uses of `attrs` with the native programs. @param {readonly string[]} attrs */
async function native(attrs) {
  const { catalogue } = await loadNixCatalogue()
  /** @type {Map<string, string>} */
  const built = new Map()
  const programs = (/** @type {string} */ attr) => built.get(attr) ?? (built.set(attr, nativeBin(catalogue.packages[0].nixpkgsRev, attr)), present(built.get(attr)))
  const dir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'real-uses-'))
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
  /** @type {Map<string, Record<string, CasRef>>} each package's own commands */
  const own = new Map()
  if (values.catalogue) {
    const source = await loadNixCatalogue()
    await provideNixPackages(cas, source, source.catalogue.packages.flatMap(p => p.commands.map(c => c.ref)))
    for (const pkg of source.catalogue.packages) own.set(pkg.attr, Object.fromEntries(pkg.commands.map(c => [c.name, c.ref])))
  } else {
    if (!positionals.length) throw new Error('usage: real-uses.mjs [--catalogue | --native] <converted output or attribute>...')
    for (const output of positionals) {
      const pkg = await packageOutput(cas, output, { build: { drvPath: '', outPath: output, narHash: null } })
      own.set(pkg.attr, Object.fromEntries(pkg.commands.map(c => [c.name, c.pkgRef])))
    }
  }
  const all = Object.assign({}, ...own.values())
  for (const attr of values.catalogue && positionals.length ? positionals : own.keys()) {
    if (!REAL_USES[attr]) report({ attr, does: '', ok: false, missing: [], detail: 'no use is written for it in packages/nix-autoport/real-uses.mjs' })
    for (const result of await runRealUses(cas, attr, { ...all, ...own.get(attr) })) report(result)
  }
}

if (process.argv[1] === import.meta.filename) await main()
