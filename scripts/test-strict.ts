// SPDX-License-Identifier: MIT
// Node normally accepts skipped tests and treats an empty file as a pass.
// Use the runner's structured events so test stdout cannot impersonate results.
import { run } from 'node:test'
import { pathToFileURL } from 'node:url'
import { resolve, relative } from 'node:path'
import { globSync } from 'node:fs'

const tests = (...names: string[]) => names.map(name => 'tests/' + name + '.test.ts')
// What needs more than a checkout with Node: each group names the files its environment runs.
// `portable` is every other test file.
const special = {
  chaos: tests('vfs-crdt-chaos'),
  'chess-engine': tests('desktop-chess-engine'),
  // The image's C/C++ toolchain: needs clang.json (scripts/build-clang-image.ts).
  clang: tests('clang', 'libffi-wasi', 'pkg-build-repeat'),
  // C extensions, the wheelhouse and %pip in CPython jobs: needs PYTHON_DYNAMIC_IMAGE and
  // PYTHON_WHEELHOUSE (nix build .#autoport.python.image.dynamic and .#autoport.python.wheelhouse).
  'python-dynamic': tests('python-extension-jobs', 'python-wheels-runtime', 'python-pip-drive'),
  // pip builds a C extension from its sdist in the OS: needs python.json, its wheelhouse and clang.json
  // (.github/workflows/python-image.yml).
  'python-build': tests('python-sdist-build'),
  python: tests('cpython', 'notebook-kernel-cpython', 'python-jobs', 'python-device', 'python-pip', 'python-ipython-system', 'python-start-hydration', 'python-pinned-builds'),
  'core-python': tests('core-oci', 'core-python'),
  // The sandbox's nix and nixpkgs: needs packages/nix-eval/artifacts (scripts/build-nix-eval.ts).
  'nix-eval': tests('nix-eval'),
  specialty: ['packages/specialty/test.ts', ...tests('specialty')],
}
const root = resolve(import.meta.dirname, '..')
const elsewhere = new Set(Object.values(special).flat())
export const groups = {
  ...special,
  portable: globSync(['tests/*.test.ts'], { cwd: root })
    .filter(file => !elsewhere.has(file)).sort(),
}

export async function checkTests(
  paths: string[],
  { testNamePatterns, cwd = process.cwd(), quiet = false }: { testNamePatterns?: string | RegExp | readonly (string | RegExp)[]; cwd?: string; quiet?: boolean } = {},
) {
  const files = paths.map(file => resolve(cwd, file))
  if (!files.length || new Set(files).size !== files.length) throw new Error('Expected distinct test files')
  const seen = new Set()
  const failures: { name: string, file: string, reason: unknown }[] = []
  let summary
  const serial = [...groups.specialty].map(f => resolve(cwd, f))
  const stream = run({ files, concurrency: files.some(f => serial.includes(f)) ? 1 : 2, testNamePatterns })
  for await (const { type, data } of stream) {
    if (!quiet && (type === 'test:stdout' || type === 'test:stderr')) process.stderr.write(data.message)
    if (type === 'test:summary' && !data.file) summary = data
    if (type !== 'test:pass' && type !== 'test:fail') continue
    const file = resolve(data.entryFile ?? data.file ?? cwd)
    const label = relative(cwd, file) + ' / ' + data.name
    if (type === 'test:fail' || data.skip !== undefined || data.todo !== undefined) {
      const reason = data.details.error?.cause ?? data.details.error ?? data.skip ?? data.todo
      // A file that ended outside its tests says only 'test failed'; how it ended says why
      const { exitCode, signal } = ((data.details.error ?? {}) as { exitCode?: number | null, signal?: string | null })
      if (!quiet) console.error('FAILED', label, reason, ...(signal ? [`killed by ${signal}`] : exitCode ? [`exit code ${exitCode}`] : []))
      failures.push({ name: data.name, file, reason })
    } else if (data.details.type === 'test' && !(resolve(cwd, data.name) === file && !data.entryFile)) {
      seen.add(file)
      if (!quiet) console.log('PASS', label)
    }
  }
  if (!summary) throw new Error('No runner summary')
  const empty = files.filter(file => !seen.has(file))
  if (!quiet && empty.length) console.error('No passing tests in', ...empty)
  if (!quiet) console.log('Test totals', JSON.stringify(summary.counts))
  return { failures, empty, summary, ok: summary.success && !failures.length && !empty.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let files = process.argv.slice(2)
  if (files[0] === '--group') {
    const group = files[1] as keyof typeof groups
    if (files.length !== 2 || !Object.hasOwn(groups, group)) throw new Error('Expected one known test group')
    files = groups[group]
  }
  if (!(await checkTests(files)).ok) process.exitCode = 1
}
