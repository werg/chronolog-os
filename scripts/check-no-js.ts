#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Guardrail: fail if any JavaScript source file (.js/.mjs/.cjs/.jsx) exists outside the explicit
// glue allowlist. All authored TypeScript runs natively on Node 24 (erasableSyntaxOnly) or compiles
// via tsc for published packages.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')

/**
 * Genuine glue / hash-pinned JS files that cannot be migrated to TypeScript:
 * 1. `packages/wasm-os/crates/chronolog-js/lib/*.js` — QuickJS WASI Node-compat JS stdlib embedded
 *    verbatim into the `chronolog-js` Rust crate (`include_str!`; QuickJS does not strip TS types).
 * 2. `packages/wasm-os/crates/chronolog-js/test/*.mjs` — QuickJS WASI runtime test fixtures read
 *    as UTF-8 JS source and executed directly inside `js.wasm`.
 * 3. `packages/nix-autoport/postprocess.mjs` — hashed whole into the published Nix autoport image
 *    recipe (`packages/nix-autoport/default.nix`); changing path or bytes invalidates image hashes.
 * 4. `packages/nix-autoport/python/{collect,image,pyext-link,pyext-object,smoke,wheel}.mjs` — Node
 *    steps hashed whole into the published Nix Python & Clang image recipes (`toolchain.nix`).
 * 5. `packages/nodejs/{lib/,library.js,patches/sqlite/,programs/,webassembly/edge/}` — compiled into or run by the sandbox's Node.js, which
 *    is Edge.js over QuickJS and does not strip TS types (docs/NODEJS.md).
 * 6. `packages/nodejs/test/` and the programs of `packages/nodejs/webassembly/test/` — guest programs that the sandbox's Node.js
 *    runs as JS source, and that must do the same on stock Node.
 */
export const ALLOWED_JS_PREFIXES: readonly string[] = Object.freeze([
  'packages/wasm-os/crates/chronolog-js/lib/',
  'packages/wasm-os/crates/chronolog-js/test/',
  'packages/nodejs/lib/',
  'packages/nodejs/patches/sqlite/',
  'packages/nodejs/programs/',
  'packages/nodejs/webassembly/edge/',
  'packages/nodejs/test/',
])

export const ALLOWED_JS_FILES: ReadonlySet<string> = new Set([
  'packages/nix-autoport/postprocess.mjs',
  'packages/nix-autoport/python/collect.mjs',
  'packages/nix-autoport/python/image.mjs',
  'packages/nix-autoport/python/pyext-link.mjs',
  'packages/nix-autoport/python/pyext-object.mjs',
  'packages/nix-autoport/python/smoke.mjs',
  'packages/nix-autoport/python/wheel.mjs',
  'packages/nodejs/library.js',
  'packages/nodejs/webassembly/test/api.mjs',
  'packages/nodejs/webassembly/test/bench.mjs',
  'packages/nodejs/webassembly/test/calls.mjs',
  'packages/nodejs/webassembly/test/real.mjs',
  'packages/nodejs/webassembly/test/shared.mjs',
  'packages/nodejs/webassembly/test/worker.mjs',
])

export function isAllowedJs(relPath: string): boolean {
  return ALLOWED_JS_FILES.has(relPath) || ALLOWED_JS_PREFIXES.some(prefix => relPath.startsWith(prefix))
}

export function findDisallowedJs(repoRoot: string = root): { disallowed: string[], allowed: string[] } {
  const tracked = execFileSync('git', ['ls-files', '--', '*.js', '*.mjs', '*.cjs', '*.jsx'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\n').filter(Boolean)
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', '*.js', '*.mjs', '*.cjs', '*.jsx'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\n').filter(Boolean)
  const all = [...new Set([...tracked, ...untracked])]
    .filter(file => existsSync(join(repoRoot, file)))
    .sort()
  const disallowed: string[] = []
  const allowed: string[] = []
  for (const file of all) {
    if (isAllowedJs(file)) allowed.push(file)
    else disallowed.push(file)
  }
  return { disallowed, allowed }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { disallowed, allowed } = findDisallowedJs()
  if (disallowed.length > 0) {
    console.error(`NO_NEW_JS: found ${disallowed.length} JavaScript file(s) outside the glue allowlist:\n` +
      disallowed.map(file => `  - ${file}`).join('\n'))
    process.exitCode = 1
  } else {
    console.log(`check-no-js OK: 0 disallowed JS files (${allowed.length} explicit glue files allowlisted)`)
  }

  // TypeScript hygiene check: forbid `@ts-ignore`, `@ts-nocheck`, and explicit `any`.
  const tsTracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*.ts', '*.tsx', '*.mts', '*.cts', '*.d.ts', '*.d.mts'], { cwd: root, encoding: 'utf8' })
    .split('\n').filter(f => f && existsSync(join(root, f)) && !f.startsWith('dist/'))
  const anyRe = new RegExp(`(?::\\s*a` + `ny\\b|\\bas\\s+a` + `ny\\b|<a` + `ny>|Array<\\s*a` + `ny\\s*>|Record<[^,>\\n]+,\\s*a` + `ny\\s*>|\\ba` + `ny\\s*\\[\\])`, 'g')
  const suppressRe = /^\s*\/\/\s*(@ts-ignore|@ts-nocheck)\b/gm
  const stripCode = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, ' ')
  const hygieneErrors: string[] = []
  for (const file of tsTracked) {
    const raw = readFileSync(join(root, file), 'utf8')
    for (const m of raw.matchAll(suppressRe)) hygieneErrors.push(`${file}: forbidden ${m[1]}`)
    const count = stripCode(raw).match(anyRe)?.length ?? 0
    if (count > 0) hygieneErrors.push(`${file}: ${count} explicit \`any\` usage(s)`)
  }
  if (hygieneErrors.length > 0) {
    console.error(`TS_HYGIENE: found ${hygieneErrors.length} violation(s):\n` + hygieneErrors.map(e => `  - ${e}`).join('\n'))
    process.exitCode = 1
  }
}
