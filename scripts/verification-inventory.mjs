// SPDX-License-Identifier: MIT
// Each test belongs to one required environment. Keep the file list explicit
// so deleting a test or introducing an unclassified one breaks verification.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { matchesGlob, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const tests = (...names) => names.map(name => 'tests/' + name + '.test.mjs')
export const groups = {
  portable: [
    'packages/wasm-apps/tests/filter.test.mjs',
    ...tests(
      'bench-os', 'desktop-apps', 'emport', 'desktop-chess', 'desktop-excalidraw', 'desktop-notebook', 'atomic-rollback', 'commutation', 'core-channel', 'core-npm', 'env-and-packages', 'env-cli',
      'env-convergence', 'env-npm', 'env-proc-driver', 'env-publish', 'http-policy',
      'http', 'install-built', 'interaction', 'interactive-apps', 'life-engine', 'linux-search',
      'linux-shell', 'linux-sqlite', 'linux-tree-sitter', 'linux-wat', 'machine-drive-reads',
      'native-auto-state', 'native-checkpoint-cas', 'native-frontiers', 'native-gate-evidence', 'native-recipe-identity',
      'native-lifetimes', 'native-linux-step-state', 'native-receipt', 'native-reentry-reducer',
      'native-replay', 'native-snapshot-admission', 'nix-autoport', 'nix-autoport-install', 'nix-catalogue', 'nix-source-tree', 'pypi-resolve', 'optimistic-os', 'os-hardening', 'proc-schedule', 'slow-derivation', 'reproducible-wasi', 'sql-db', 'sudo-consensus',
      'python-libs', 'python-image', 'wasi-posix', 'wcc-posix',
      'unlocks', 'verification', 'wasi-porter-abi', 'wasm-os', 'wasm-os-package', 'wizer-snapshot',
      'zk-processes', 'conflict-markers', 'temp-dirs', 'caught-up',
      'zk-shell',
      'zk-verifier',
      'shell-large-files', 'shell-scripts', 'stopped-page', 'process-output', 'process-writes', 'typed-input', 'execd', 'vm-boot-image', 'jets-default', 'notebook-kernel', 'notebook-long-reply', 'step-refusals', 'notebook-polish', 'notebook-a11y', 'notebook-run-ledger', 'chess-text', 'desktop-bridge-labels', 'desktop-provenance', 'desktop-bundles', 'puzzle-menu', 'foreground-jobs', 'job-build-isolation', 'python-os-image', 'manifest-limits', 'runaway-interrupt', 'os-upgrade', 'os-image-root', 'shell-command-names', 'lazy-replicas', 'fork-diff', 'machine-timeline', 'machine-timeline-at',
      'dlopen-jobs', 'exception-jobs', 'eh-terminal-programs', 'provenance', 'friendly-errors', 'stable-codes', 'cc-hints', 'pip-source-builds', 'pip-wheel-links', 'build-compile-budget', 'python-wheelhouse', 'libffi-wasi', 'build-claims', 'clang-image-fetch', 'os-image-fetch', 'image-commands', 'tool-builds', 'posix-cloexec', 'operation-plan', 'proc-interactions', 'sandbox-sdk', 'image-cache', 'reducer-modules', 'proc-templates', 'default-coding-tools', 'agent-dx', 'effect-jobs',
    ),
  ],
  chaos: tests('vfs-crdt-chaos'),
  replay: tests('recurring-page-fault', 'reactor-resume', 'vm-drive-owners', 'vm-log-port',
    'vm-topic-access', 'riscv-checkpoint-parity'),
  linux: tests('machine-host-sandbox', 'nix-autoport-rv64', 'riscv-jet-parity', 'vm-derive', 'vm-git-source'),
  jet: tests('wasi-jet', 'jet-workers'),
  'chess-engine': tests('desktop-chess-engine'),
  // The image's C/C++ toolchain: needs clang.json (scripts/build-clang-image.mjs).
  clang: tests('clang'),
  // C extensions in a CPython job, and the wheelhouse's numpy, pandas, scipy and matplotlib at run
  // time, and %pip install numpy onto the shared drive from a notebook kernel: needs
  // PYTHON_DYNAMIC_IMAGE and PYTHON_WHEELHOUSE (nix build .#autoport.python.image.dynamic and
  // .#autoport.python.wheelhouse).
  'python-dynamic': tests('python-extension-jobs', 'python-wheels-runtime', 'python-pip-drive'),
  // pip builds a C extension from its sdist in the OS: needs python.json built from the dynamic
  // interpreter and its wheelhouse, and clang.json (.github/workflows/python-image.yml).
  'python-build': tests('python-sdist-build'),
  python: tests('cpython', 'notebook-kernel-cpython', 'python-jobs', 'python-device', 'python-pip', 'python-ipython-system', 'python-start-hydration', 'python-pinned-builds'),
  'core-python': tests('core-oci', 'core-python'),
  // The sandbox's nix and nixpkgs: needs packages/nix-eval/artifacts (scripts/build-nix-eval.mjs).
  'nix-eval': tests('nix-eval'),
  specialty: ['packages/specialty/test.mjs', ...tests('specialty', 'specialty-cc')],
}

/**
 * @param {readonly string[]} files every file of the repository
 * @param {Record<string, readonly string[]>} [suites] the registered test files by group
 */
export function checkInventory(files, suites = groups) {
  const registered = Object.values(suites).flat()
  assert.equal(new Set(registered).size, registered.length, 'duplicate test registration')
  for (const [name, entries] of Object.entries(suites)) assert.ok(entries.length, 'empty group ' + name)
  const discovered = files.filter(f => /(?:^|[/.])(?:test|spec)\.[cm]?[jt]sx?$/.test(f))
  assert.deepEqual(registered.sort(), discovered.sort(), 'test inventory drift')
}

// Check the PR routes we use here. New conditional routes need explicit
// review. This is an inventory check, not a shell interpreter.
export function checkWorkflows(workflows) {
  const commands = []
  const required = step => !step['continue-on-error'] && [undefined, true].includes(step.if)
  for (const workflow of workflows) {
    if (!Object.hasOwn(workflow.on ?? {}, 'pull_request')) continue
    const trigger = workflow.on.pull_request ?? {}
    if (Object.keys(trigger).some(key => key !== 'paths')) continue
    for (const job of Object.values(workflow.jobs)) {
      if (!required(job)) continue
      for (const step of job.steps ?? []) {
        if (!step.run || !required(step)) continue
        for (const line of step.run.split('\n')) {
          const command = line.trim().replace(/^(?:[A-Z_0-9]+=\S+\s+)+/, '')
          if (/^(node|npm) /.test(command) && !command.includes('||')) commands.push({ command, paths: trigger.paths })
        }
      }
    }
  }
  const expect = (program, inputs = [], args = false) => {
    const found = commands.some(({ command, paths }) => {
      if (paths && (!inputs.length || !inputs.every(file => paths.some(p => matchesGlob(file, p))))) return false
      return command === program || command.startsWith(program + ' 2>&1 | tee ') ||
        (args && command.startsWith(program + ' --'))
    })
    assert.ok(found, 'Missing required PR command or trigger for ' + program)
  }
  for (const [name, files] of Object.entries(groups)) expect('node scripts/test-strict.mjs --group ' + name, files)
  for (const command of [
    'npm run typecheck', 'npm run verify:inventory', 'npm run check:docs', 'npm run test:models', 'npm run test:rust',
    'npm run chronolog:check',
    'npm run bench:os:check',
  ]) expect(command)
  expect('node scripts/verify-riscv-isa.mjs', ['scripts/verify-riscv-isa.mjs', 'packages/riscv-core/Cargo.toml'])
  expect('npm run difftest:arm64', ['scripts/arm64-difftest.mjs', 'packages/riscv-core/Cargo.toml'], true)
  expect('node scripts/check-wasm-os-package.mjs')
  expect('node scripts/verify-wasi-builds.mjs first second verified', ['flake.nix', 'scripts/verify-wasi-builds.mjs'])
  expect('node experiments/linux-wasm/kernel-step-gate.mjs',
    ['experiments/linux-wasm/kernel-step.mjs', 'vendor/chronolog/PIN.json'], true)
  expect('node --max-old-space-size=3072 --expose-gc experiments/linux-reentry/kernel-reentry-reducer.mjs',
    ['experiments/linux-reentry/kernel-reentry-topic.mjs', 'vendor/chronolog/PIN.json'], true)
}

// A hard-coded upstream commit in a workflow drifts when the pin moves: the
// comparison then builds an older Chronolog than the tests were written for.
export function checkUpstreamRevisions(workflows, pinSource) {
  assert.match(pinSource, /^[0-9a-f]{40}$/, 'PIN.json has no upstream source commit')
  for (const workflow of workflows) {
    for (const job of Object.values(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (!String(step.uses ?? '').startsWith('actions/checkout@') || step.with?.repository !== 'werg/chronolog') continue
        for (const sha of String(step.with.ref ?? '').match(/\b[0-9a-f]{40}\b/g) ?? []) {
          assert.equal(sha, pinSource, 'Upstream checkout ' + sha + ' differs from vendor/chronolog/PIN.json; read the pin instead')
        }
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The independent WASI comparison runs the strict launcher before npm ci.
  // Only the inventory CLI needs the workflow parser.
  const { parse } = await import('yaml')
  const root = resolve(import.meta.dirname, '..')
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' }).split('\0')
  checkInventory(files)
  const workflows = files.filter(path => /^\.github\/workflows\/.*\.ya?ml$/.test(path))
    .map(path => parse(readFileSync(resolve(root, path), 'utf8')))
  checkWorkflows(workflows)
  checkUpstreamRevisions(workflows, JSON.parse(readFileSync(resolve(root, 'vendor/chronolog/PIN.json'), 'utf8')).source)
  const { trackedConflictMarkers } = await import('./check-conflict-markers.mjs')
  const markers = trackedConflictMarkers(root)
  assert.deepEqual(markers.map(m => m.path + ':' + m.line), [], 'merge conflict markers in tracked files')
  const { rawTempDirs } = await import('./check-temp-dirs.mjs')
  assert.deepEqual(rawTempDirs(root).map(r => r.path + ':' + r.line + ' ' + r.call), [],
    'a raw temporary directory outlives a killed process: use ownedTempDir (scripts/owned-temp-dir.mjs) or tempDir(t, prefix) (tests/temp-dir.mjs)')
  for (const [name, entries] of Object.entries(groups)) {
    for (const path of entries) assert.ok(readFileSync(resolve(root, path), 'utf8').trim(), 'empty test ' + path)
    console.log(name, entries.length, 'files')
  }
}
