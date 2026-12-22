// SPDX-License-Identifier: MIT
// A static riscv64-musl conversion of nixpkgs' GNU hello (tests/nix-autoport-fixtures/rv64-hello,
// produced by `node scripts/nix-autoport.mjs convert hello --target rv64`) published as a
// `linux-rv64-static` release, installed into the drive, and run in a reducer machine.
// Needs artifacts/linux and the emulator reactor (the linux verification group).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createMachine, linuxBootBundle, runOnMachine } from '../packages/vm/src/machines.mjs'
import { REACTOR_WASM_PATH } from '../packages/riscv-core/ts/reactor.mjs'
import { packageOutput, validateOutput } from '../packages/wasm-os/src/nix/convert.mjs'
import { publishConverted } from '../packages/wasm-os/src/nix/publish.mjs'
import { openScratchLog } from '../packages/wasm-os/src/nix/smoke.mjs'
import { smokeRv64 } from '../packages/nix-autoport/smoke-rv64.mjs'
import { createPackageRegistry, installFromRegistry, runMachineCommand } from '../packages/wasm-os/src/registry.mjs'
import { present } from './present.mjs'

const fixture = resolve(import.meta.dirname, 'nix-autoport-fixtures/rv64-hello')

test('a converted static rv64 nixpkgs program publishes, installs into the drive and runs in a reducer machine', { timeout: 600_000 }, async t => {
  assert.ok(existsSync(REACTOR_WASM_PATH), 'build the emulator reactor (npm run build:riscv)')
  linuxBootBundle()
  const validation = validateOutput(fixture)
  assert.ok(validation.manifest)
  assert.equal(validation.ok, true, JSON.stringify(validation))
  assert.equal(validation.manifest.target, 'rv64')

  // The converter's own smoke run: an ephemeral command in a scratch machine.
  const scratch = await openScratchLog(['vfs', 'vm/smoke'])
  t.after(() => scratch.app.close())
  const trial = await packageOutput(scratch.app.cas, fixture, { validation })
  const smoked = await smokeRv64(scratch.app, trial.commands)
  assert.equal(smoked.hello.pass, true, JSON.stringify(smoked.hello))
  assert.match(present(smoked.hello.tries[0].firstLine), /^hello \(GNU Hello\) \d/u)

  const registry = await openScratchLog(['packages', 'vfs'])
  t.after(() => registry.app.close())
  const publisher = registry.app
  await createPackageRegistry(publisher, { domain: 'os' })
  const pkg = await packageOutput(publisher.cas, fixture, { validation, smoke: { pass: true, commands: smoked } })
  const [release] = await publishConverted(publisher, pkg, { domain: 'os' })
  assert.deepEqual([release.name, release.runtime, release.drvRef], ['hello', 'linux-rv64-static', pkg.ref])

  const { app } = await openScratchLog(['vfs', 'vm/dev'])
  t.after(() => app.close())
  const installed = await installFromRegistry(app, { registryApp: publisher, osName: 'dev', pkgName: 'hello' })
  assert.equal(installed.backend, 'linux-rv64')
  await createMachine(app, { name: 'dev' })
  const run = await runMachineCommand(app, { machine: 'dev', name: 'hello', args: ['-g', 'from nixpkgs'], runOnMachine, stdin: '' })
  assert.deepEqual([run.result?.exitCode, run.result?.stdout], [0, 'from nixpkgs\n'], JSON.stringify(run))
})
