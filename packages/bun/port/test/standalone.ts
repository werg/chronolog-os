// SPDX-License-Identifier: MIT
// A Linux executable as `bun build --compile` makes it, run in place by this Bun (`linux_program.rs`): bun standalone.ts
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

declare const Bun: {
  spawnSync(command: string[], options: { env: Record<string, string | undefined>; cwd: string }): { exitCode: number; stdout: Uint8Array; stderr: Uint8Array }
}

const TRAILER = '\n---- Bun! ----\n'
const LATIN1 = 1, UTF16 = 2, BINARY = 0, JS = 1, FILE = 5, ESM = 1
interface Module { readonly name: string; readonly source: Uint8Array; readonly bytecode?: Uint8Array; readonly kind: readonly [encoding: number, loader: number, format: number, side: number] }

const bytes = (text: string): Uint8Array => Buffer.from(text, 'latin1')
const u32 = (...values: number[]): Uint8Array => { const out = Buffer.alloc(4 * values.length); values.forEach((value, n) => out.writeUInt32LE(value, 4 * n)); return out }
const u64 = (value: number): Uint8Array => u32(value % 2 ** 32, Math.floor(value / 2 ** 32))

/** What lies in the section: a length, names and sources, the table of modules, `Offsets` of a 64-bit Bun and the trailer. */
function payload(modules: readonly Module[], entry: number, options: string): Uint8Array {
  const parts: Uint8Array[] = []
  let size = 0
  const put = (part: Uint8Array | undefined, end = 0): number[] => {
    if (part === undefined || part.length === 0) return [0, 0]
    // UTF-16 lies at an even place
    if (size % 2 === 1) { parts.push(new Uint8Array(1)); size++ }
    const at = size
    parts.push(part, new Uint8Array(end))
    size += part.length + end
    return [at, part.length]
  }
  const table = Buffer.concat(modules.map(({ name, source, bytecode, kind }) =>
    Buffer.concat([u32(...put(bytes(name), 1), ...put(source, 1), 0, 0, ...put(bytecode), 0, 0, ...put(bytes('B:/~BUN/root/app.js'), 1)), Uint8Array.from(kind)])))
  const argv = put(bytes(options), 1), [at = 0] = put(table)
  const whole = Buffer.concat([...parts, u64(size), u32(at, table.length, entry, ...argv, 0), bytes(TRAILER)])
  return Buffer.concat([u64(whole.length), whole])
}

/** An ELF file for x86-64 with that section after some machine code. */
function executable(section: Uint8Array): Uint8Array {
  const code = Buffer.alloc(100, 0xcc), names = bytes('\0.text\0.bun\0.names\0')
  const header = (name: number, at: number, size: number): Uint8Array => Buffer.concat([u32(name, 1), u64(0), u64(0), u64(at), u64(size), Buffer.alloc(24)])
  const text = 64, bun = text + code.length, strings = bun + section.length, table = strings + names.length
  const head = Buffer.alloc(64)
  head.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])
  head.writeUInt16LE(2, 0x10)
  head.writeUInt16LE(0x3e, 0x12)
  head.set(u64(table), 0x28)
  head.writeUInt16LE(64, 0x3a)
  head.writeUInt16LE(4, 0x3c)
  head.writeUInt16LE(3, 0x3e)
  return Buffer.concat([head, code, section, names, Buffer.alloc(64), header(1, text, code.length), header(7, bun, section.length), header(12, strings, names.length)])
}

const root = '/$bunfs/root/', picture = Uint8Array.from({ length: 1000 }, (_, n) => n % 256)
// As the bundler leaves it: an import of a file has become the file's path
const ENTRY = `
import { greeting } from './chunk.js'
const picture = '${root}picture.bin'
const file = await Bun.file(picture).bytes()
console.log(JSON.stringify([greeting, process.argv.slice(2), process.execPath, process.execArgv.length, picture, file.length, file[999]]))
const later = await import('./chunk.js')
process.exit(later.greeting === greeting ? 7 : 1)`
const modules: Module[] = [
  { name: `${root}chunk.js`, source: Buffer.from("export const greeting = 'gr\u00fc\u00dfe, \u4f60\u597d'", 'utf16le'), bytecode: new Uint8Array(3000), kind: [UTF16, JS, ESM, 0] },
  { name: `${root}app`, source: bytes(ENTRY), bytecode: new Uint8Array(5000), kind: [LATIN1, JS, ESM, 0] },
  { name: `${root}picture.bin`, source: picture, kind: [BINARY, FILE, 0, 1] },
]

const dir = mkdtempSync(join(tmpdir(), 'standalone-'))
const wrong: string[] = []
function check(name: string, file: Uint8Array | undefined, args: string[], env: Record<string, string>, expected: { exitCode: number; stdout: string; stderr?: string }): void {
  const path = join(dir, name)
  if (file !== undefined) writeFileSync(path, file)
  const run = Bun.spawnSync([process.execPath, '--chronolog-standalone', name, ...args], { cwd: dir, env: { ...process.env, ...env } })
  const [stdout, stderr] = [run.stdout, run.stderr].map(output => Buffer.from(output).toString())
  if (run.exitCode !== expected.exitCode || stdout !== expected.stdout.replaceAll('PATH', path) || !(stderr ?? '').includes(expected.stderr ?? '')) wrong.push(`${name}: ${run.exitCode} ${stdout ?? ''} ${stderr ?? ''}`)
}
const good = executable(payload(modules, 1, '--smol'))
check('app', good, ['--version', 'b c'], {}, { exitCode: 7, stdout: `["gr\u00fc\u00dfe, \u4f60\u597d",["--version","b c"],"PATH",1,"${root}picture.bin",1000,231]\n` })
// As for an executable on Linux: with this it is `bun`
check('app', undefined, ['-e', 'console.log(process.argv.length)'], { BUN_BE_BUN: '1' }, { exitCode: 0, stdout: '1\n' })
check('compiled', executable(payload(modules.map(it => ({ ...it, source: it.name.endsWith('app') ? new Uint8Array() : it.source })), 1, '')), [], {}, { exitCode: 126, stdout: '', stderr: 'machine code' })
check('cut', good.slice(0, 3000), [], {}, { exitCode: 126, stdout: '' })
check('other', executable(bytes('no program at all, and longer than the end of one, which is 48 bytes')), [], {}, { exitCode: 126, stdout: '', stderr: 'damaged' })
check('absent', undefined, [], {}, { exitCode: 126, stdout: '', stderr: 'could not read' })
rmSync(dir, { recursive: true })
if (wrong.length > 0) { console.error(wrong.join('\n')); process.exit(1) }
console.log('standalone ok')
