// SPDX-License-Identifier: MIT
// Smoke runs of static rv64 conversions in a reducer machine (packages/vm).
import { createMachine, runOnMachine } from '../vm/src/machines.mjs'
import { formatOf, packageOutput } from '../wasm-os/src/nix/convert.mjs'
import { judgeRun, openScratchLog } from '../wasm-os/src/nix/smoke.mjs'
import { installMachineCommand, runMachineCommand } from '../wasm-os/src/registry.mjs'
/** @import { Built } from '../wasm-os/src/nix/convert.mjs' */
/** @import { Row } from '../wasm-os/src/nix/pipeline.mjs' */
/** @import { CommandSmoke, SmokeRun } from '../wasm-os/src/nix/smoke.mjs' */
/** @import { Session } from '../wasm-os/src/shapes.mjs' */

/**
 * Smoke-run converted static rv64 commands in a reducer machine `vm/<machine>` on `app`'s log
 * (which needs that topic and a drive). `packages`: `[{ name, pkgRef }]` (chronolog-tree/v1 refs in
 * `app.cas`). Each is written to the drive at /pkg/<name>/ and run as an ephemeral machine command.
 * @param {Session} app
 * @param {{ name: string, pkgRef: string }[]} packages
 */
export async function smokeRv64(app, packages, { machine = 'smoke' } = {}) {
  await createMachine(app, { name: machine })
  /** @type {Record<string, CommandSmoke>} */
  const results = {}
  for (const p of packages) {
    await installMachineCommand(app, { name: p.name, ref: p.pkgRef })
    /** @type {CommandSmoke['tries']} */
    const tries = []
    for (const flag of ['--version', '--help']) {
      const run = /** @type {SmokeRun} */ (await runMachineCommand(app, { machine, name: p.name, args: [flag], runOnMachine, stdin: '', ephemeral: 'always' })
        .catch(error => ({ code: /** @type {Error} */ (error).message })))
      const judged = judgeRun(run.result, run.code)
      tries.push({ args: [flag], ...judged })
      if (judged.pass) break
    }
    results[p.name] = { pass: /** @type {CommandSmoke['tries'][number]} */ (tries.at(-1)).pass, runtime: 'linux-rv64-static', tries }
  }
  return results
}

/** Package validated rv64 rows into one scratch log and smoke-run them in a reducer machine there. */
export async function smokeRv64Rows(/** @type {Row[]} */ rows) {
  const { app } = await openScratchLog(['vfs', 'vm/smoke'])
  try {
    /** @type {{ name: string, pkgRef: string }[]} */
    const packages = []
    for (const row of rows) {
      if (row.target !== 'rv64' || !row.validation?.ok) continue
      row.pkg = await packageOutput(app.cas, /** @type {Built} */ (row.built).outPath, { build: row.built, validation: row.validation })
      for (const c of row.pkg.commands) packages.push({ name: c.name, pkgRef: c.pkgRef })
    }
    const results = await smokeRv64(app, packages)
    for (const row of rows) {
      if (!row.pkg) continue
      const own = Object.fromEntries(row.pkg.commands.map(c => [c.name, results[c.name]]).filter(([, r]) => r))
      row.smoke = { pass: Object.values(own).some(r => r.pass), commands: own }
      row.pkg.smoke = row.smoke
    }
  } finally {
    await app.close()
  }
}
