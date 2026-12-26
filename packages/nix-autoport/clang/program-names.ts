// SPDX-License-Identifier: MIT
// What a program that loads libraries links besides its own needs: a library brings no libc or libc++ of its own,
// so the program has all of it. Writes wasm-ld's response files that driver.c names:
//   node program-names.ts <llvm-nm> <out dir> <libc archives and libchronolog-posix-base.a>... -- <libc++ archives>...
// c.txt has the names of the first, c++.txt those of the second, and host.txt the calls that the system answers.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DL_IMPORTS, exportNames } from '../python/image.mjs'

const [nm, out, ...archives] = process.argv.slice(2)
if (!nm || !out) throw new Error('usage: program-names <llvm-nm> <out dir> <c archives>... -- <c++ archives>...')
const cut = archives.indexOf('--'), c = archives.slice(0, cut), cxx = archives.slice(cut + 1)
const defined = (files: readonly string[]) => files.flatMap(file => execFileSync(nm, ['-A', '--defined-only', '-g', file],
  { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n'))
const pulled = (names: readonly string[]) => names.map(name => `-u ${name}\n`).join('')
mkdirSync(out, { recursive: true })
writeFileSync(join(out, 'c.txt'), pulled(exportNames(defined(c), c.at(-1)).names))
writeFileSync(join(out, 'c++.txt'), pulled(exportNames(defined(cxx), null).names))
writeFileSync(join(out, 'host.txt'), DL_IMPORTS.map(name => `${name}\n`).join(''))
