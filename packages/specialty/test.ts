// SPDX-License-Identifier: MIT
// No npm dependencies. Preopen only /mnt and, for Typst, the font library.
import assert from 'node:assert/strict'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { WASI } from 'node:wasi'

function fixture(t: test.TestContext, name: string, sources: Record<string, string | Uint8Array> = {}) {
  const dir = mkdtempSync(resolve(import.meta.dirname, 'artifacts/test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [file, source] of Object.entries(sources)) writeFileSync(resolve(dir, file), source)
  const mod = new WebAssembly.Module(readFileSync(new URL('./artifacts/' + name + '.wasm', import.meta.url)))
  return (args: string[], input: string | Buffer = '', status = 0) => {
    const stdinFile = resolve(dir, 'stdin')
    const stdoutFile = resolve(dir, 'stdout')
    const stderrFile = resolve(dir, 'stderr')
    const files = [stdinFile, stdoutFile, stderrFile] as const
    writeFileSync(stdinFile, input)
    const fds = files.map((file, i) => openSync(file, i === 0 ? 'r' : 'w'))
    let result
    try {
      const wasi = new WASI({
        version: 'preview1', returnOnExit: true, args: [name, ...args],
        preopens: {
          '/mnt': dir,
          ...(name === 'typst' ? { '/pkg/typst/lib': resolve(import.meta.dirname, 'artifacts/typst-lib') } : {}),
        },
        env: { PWD: '/mnt' },
        stdin: fds[0], stdout: fds[1], stderr: fds[2],
      })
      result = wasi.start(new WebAssembly.Instance(mod, (wasi.getImportObject() as WebAssembly.Imports)))
    } finally {
      fds.forEach(fd => closeSync(fd))
    }
    assert.equal(result, status, readFileSync(stderrFile, 'utf8'))
    return readFileSync(stdoutFile)
  }
}

test('resvg produces stable PNG bytes with bounded dimensions', t => {
  const run = fixture(t, 'resvg')
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"><rect width="4" height="2" fill="#43a"/></svg>'
  const args = ['--width', '32', '-', '-']
  const png = run(args, svg)
  assert.deepEqual(png, run(args, svg))
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16), 32)
  assert.equal(png.readUInt32BE(20), 16)
  run(['--width', '100000', '-', '-'], svg, 1)
  run(['-', '-'], '<invalid>', 1)
})

test('ruff formats, diagnoses and sorts imports', t => {
  const run = fixture(t, 'ruff')
  const fmt = ['format', '-']
  const canonical = 'x = [1, 2]\n'
  assert.equal(run(fmt, 'x=[1,2]').toString(), canonical)
  assert.equal(run(fmt, canonical).toString(), canonical)
  run(['format', '--check', '-'], 'x=3', 1)
  run(['format', '--check', '-'], canonical)
  assert.match(run(['check', '-'], 'import os\n', 1).toString(), /F401/u)
  assert.equal(run(['check', '--select', 'I', '--fix', '-'], 'import sys\nimport os\n').toString(), 'import os\nimport sys\n')
  run(['check', '--select', 'NOT-A-RULE', '-'], '', 2)
  run(['check', '-'], 'def broken(\n', 1)
})

test('biome formats JS, TS, JSON and CSS and rejects lint and syntax errors', t => {
  const run = fixture(t, 'biome')
  for (const [file, source, pattern] of ([
    ['a.js', 'const n=1', /const n = 1;/u],
    ['a.ts', 'let n:number=1', /let n: number = 1;/u],
    ['a.json', '{"n":1}', /"n": 1/u],
    ['a.css', 'a{color:red}', /color: red/u],
  ] as [string, string, RegExp][])) {
    const args = ['format', '--stdin-file-path', file]
    const formatted = run(args, source)
    assert.match(formatted.toString(), pattern)
    assert.deepEqual(run(args, formatted), formatted)
  }
  const lint = (file: string) => ['lint', '--stdin-file-path', file]
  run(lint('a.js'), 'debugger;', 1)
  run(lint('a.ts'), 'export const ok = 42;')
  run(lint('a.json'), '{"a":1,"a":2}', 1)
  run(lint('a.css'), 'a {}', 1)
  run(lint('a.json'), '{oops}', 1)
})

test('typst compiles documents with a separate deterministic font pack', t => {
  const run = fixture(t, 'typst', { 'chapter.typ': 'Hello $x^2$' })
  const source = '#set page(width: 180pt, height: 100pt, margin: 5pt)\n= Title\n#include "chapter.typ"'
  const pdf = run(['compile', '-', '-'], source)
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
  assert.deepEqual(run(['compile', '-', '-'], source), pdf)
  assert.match(run(['compile', '--format', 'svg', '-', '-'], source).toString(), /<svg/u)
  const png = run(['compile', '--format', 'png', '-', '-'], source)
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16), 180)
  assert.equal(png.readUInt32BE(20), 100)
  run(['compile', '--format', 'png', '-', '-'], '#set page(width: 4000pt, height: 4000pt)\nTitle', 1)
  run(['compile', '-', '-'], '#import "@preview/example:0.1.0": *', 1)
  run(['compile', '-', '-'], '#include "../outside.typ"', 1)
  run(['compile', '-', '-'], '#datetime.today()', 1)
})
