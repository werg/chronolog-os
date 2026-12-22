// SPDX-License-Identifier: MIT
// Native gate identities cover what is built from and produced, not the text of the scripts that build it.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const json = async path => JSON.parse(await readFile(join(repo, 'experiments', path), 'utf8'))
const kernelRecord = async name => {
  const { generatedWatAudit, ...record } = await json(`linux-wasm/${name}-kernel-observed-result.json`)
  return record
}
const changes = {
  configuration: record => { record.configuration.sha256 = '0'.repeat(64) },
  output: record => { (record.artifact ?? record.kernel).sha256 = '0'.repeat(64) },
}

/** A copy of the native gates in which every script has gained a comment. */
async function commentedGates(t) {
  const root = await mkdtemp(join(repo, 'recipe-identity-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const path of ['experiments/linux-wasm', 'experiments/linux-reentry', 'packages/wasm-apps/toolchain.json']) {
    await cp(join(repo, path), join(root, path), { recursive: true, dereference: true })
  }
  for (const directory of ['experiments/linux-wasm', 'experiments/linux-reentry']) {
    for (const file of await readdir(join(root, directory))) {
      if (file.endsWith('.mjs')) await appendFile(join(root, directory, file), '\n// a comment\n')
    }
  }
  const load = path => import(pathToFileURL(join(root, 'experiments', path)).href)
  return { root, load }
}

/** Writes the recorded fixture and kernel results, with stand-in program bytes of the recorded sizes. */
async function workspace(root, label, fixtureFile, kernelFile, build, kernel) {
  const work = join(root, label)
  await mkdir(join(work, 'kernel-build'), { recursive: true })
  const bytes = JSON.stringify(kernel)
  const { recipeSha256, ...fixture } = build
  await writeFile(join(work, kernelFile), bytes)
  await writeFile(join(work, fixtureFile), JSON.stringify({ ...fixture, kernelBuild: kernel,
    kernelBuildResultSha256: createHash('sha256').update(bytes).digest('hex') }))
  return work
}

test('a comment in a preemption script changes no identity; configuration and output do', async t => {
  const { root, load } = await commentedGates(t)
  const binaryen = join(root, 'binaryen/index.js')
  await mkdir(join(root, 'binaryen'))
  await writeFile(join(root, 'binaryen/package.json'), '{"name":"binaryen","version":"123.0.0"}')
  await writeFile(binaryen, '')
  const lanes = [
    ['logical-preemption', 'preemption-fixture-result.json',
      (await json('linux-wasm/preemption-observed-result.json')).programManifest.fixture.build],
    ['private-preemption', 'private-preemption-fixture-result.json',
      (await json('linux-wasm/private-preemption-observed-result.json')).fixtureBuild],
  ]
  const { prepareAutomaticUserProbe } = await load('linux-wasm/kernel-auto-transform.mjs')
  for (const [fixture, file, build] of lanes) {
    const prepare = async (label, change) => {
      const kernel = await kernelRecord('preemption')
      change?.(kernel)
      const work = await workspace(root, `${fixture}-${label}`, file, 'preemption-kernel-result.json', build, kernel)
      await writeFile(join(work, 'kernel-build/vmlinux.wasm'), Buffer.alloc(build.kernel.size))
      await writeFile(join(work, 'probe.wasm'), Buffer.alloc(build.user.size))
      await writeFile(join(work, 'initramfs.cpio'), Buffer.alloc(build.initcpio.size))
      return prepareAutomaticUserProbe(work, binaryen, binaryen, { fixture })
    }
    // The whole binding passes; only the stand-in bytes are refused afterwards.
    await assert.rejects(prepare('same'), /Changed kernel fixture requires a new audit/u)
    for (const [label, change] of Object.entries(changes)) {
      await assert.rejects(prepare(label, change), /Changed logical-preemption provenance requires a new audit/u)
    }
  }
})

test('a comment in a reentry or context script changes no identity; configuration and output do', async t => {
  const { root, load } = await commentedGates(t)
  for (const [name, kernelName, bind] of [['signal', 'entry-debug', 'bindSignalReentryFixture'],
    ['exec', 'entry-exec', 'bindExecReentryFixture']]) {
    const binding = (await load(`linux-reentry/kernel-${name}-reentry-binding.mjs`))[bind]
    const build = (await json(`linux-reentry/${name}-reentry-observed-result.json`)).fixtureBuild
    const source = Object.fromEntries(['kernel', 'user', 'replacement', 'initcpio'].map(key => [key, Buffer.alloc(1)]))
    const run = async (label, change) => {
      const kernel = await kernelRecord(kernelName)
      change?.(kernel)
      return binding(await workspace(root, `${name}-${label}`, `${name}-reentry-fixture-result.json`,
        `${kernelName}-kernel-result.json`, build, kernel), source)
    }
    // Past the provenance composite, at the stand-in program bytes.
    await assert.rejects(run('same'), (/** @type {any} */ error) => error.expected === (name === 'signal'
      ? '834131716f33eddb5223e2b4f5b403499d44059f8164aa6da000469e92de519d'
      : '349d54f749fd4aea43eb0fd34ed0788eeee848f6797432a8e232661b6475d246'))
    for (const [label, change] of Object.entries(changes)) {
      await assert.rejects(run(label, change), new RegExp(`Changed ${name}-reentry provenance requires a new audit`, 'u'))
    }
  }
  const { recipeSha256, ...context } = (await json('linux-wasm/signal-observed-result.json')).contextKernel
  for (const name of ['signal', 'exec']) {
    const record = (await load(`linux-wasm/kernel-${name}-binding.mjs`))[`${name}Record`]
    const run = change => {
      const build = structuredClone(context)
      change?.(build)
      return () => record({ kernel: Buffer.alloc(1) }, Buffer.from(JSON.stringify(build)))
    }
    // Past the context kernel composite, at the stand-in kernel bytes.
    assert.throws(run(), (/** @type {any} */ error) => error.actual === context.kernel.size && error.expected === 1)
    for (const change of Object.values(changes)) assert.throws(run(change), /Changed context build provenance requires a new audit/u)
  }
})
