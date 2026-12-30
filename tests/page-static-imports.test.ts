// SPDX-License-Identifier: MIT
// A Desktop page imports the job and process-reading modules before it shows anything. They must not
// bring the session library with them: the page talks to its Worker, which runs the session.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

/** Every module loaded by importing `module` in a fresh process. */
function loadedBy(module: string): string[] {
  const program = `
    import { registerHooks } from 'node:module'
    const seen = []
    registerHooks({ load(url, context, next) { seen.push(url); return next(url, context) } })
    await import(${JSON.stringify(new URL(module, import.meta.url).href)})
    process.stdout.write(JSON.stringify(seen))
  `
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })) as string[]
}

for (const module of ['jobs', 'proc-coprocessor', 'slice-fuel', 'waits-for', 'typed-input', 'effect-jobs', 'step-refusals', 'run-output', 'start-ahead']) {
  test(`what a page imports for ${module} does not load the session library`, () => {
    const loaded = loadedBy(`../packages/wasm-os/src/${module}.ts`)
    assert.ok(loaded.some(url => url.endsWith(`/${module}.ts`)), 'the module was loaded')
    assert.deepEqual(loaded.filter(url => /\/(?:@chronolog\/)?peer-session\//.test(url)), [])
  })
}

for (const module of ['os-name', 'stopped', 'operation', 'process-input', 'root-run', 'http', 'network', 'outside']) {
  test(`light subpath ${module} does not load root peer-session, reducers, or friendly-errors`, () => {
    const loaded = loadedBy(`../packages/wasm-os/src/${module}.ts`)
    assert.ok(loaded.some(url => url.endsWith(`/${module}.ts`)), 'the module was loaded')
    assert.deepEqual(loaded.filter(url => /\/@chronolog\/peer-session\/index\.mjs$|\/reducers\.generated\.ts$|\/start-files\.generated\.ts$|\/friendly-errors\.ts$/.test(url)), [])
  })
}

test('os-browser does not statically load sandbox, reducers, start-files, or root peer-session', () => {
  const loaded = loadedBy('../packages/wasm-os/src/os-browser.ts')
  assert.deepEqual(loaded.filter(url => /\/@chronolog\/peer-session\/index\.mjs$|\/sandbox\.ts$|\/reducers\.generated\.ts$|\/start-files\.generated\.ts$/.test(url)), [])
})
