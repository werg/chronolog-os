// SPDX-License-Identifier: MIT
// The font files come from typst-assets pinned by the workspace Cargo.lock.
// Keep their license notices and bytes in the package's CAS library tree.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

export const typstLibraryFiles = Object.freeze([
  'LICENSE', 'NOTICE',
  'fonts/LibertinusSerif-Regular.otf', 'fonts/LibertinusSerif-Bold.otf',
  'fonts/LibertinusSerif-Italic.otf', 'fonts/LibertinusSerif-BoldItalic.otf',
  'fonts/NewCMMath-Regular.otf', 'fonts/DejaVuSansMono.ttf',
])

const dir = resolve(import.meta.dirname, 'artifacts/typst-lib')

export function buildTypstLibrary({ check = false } = {}) {
  const metadata = JSON.parse(execFileSync('cargo', [
    'metadata', '--locked', '--format-version', '1', '--filter-platform', 'wasm32-wasip1',
  ], { cwd: import.meta.dirname, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })) as {
    packages: { name: string; version: string; manifest_path: string }[]
  }
  const assets = metadata.packages.find(p => p.name === 'typst-assets' && p.version === '0.13.1')
  if (!assets) throw new Error('Missing locked Typst font source')
  if (!check) mkdirSync(resolve(dir, 'fonts'), { recursive: true })
  for (const name of typstLibraryFiles) {
    const bytes = readFileSync(resolve(dirname(assets.manifest_path), name.startsWith('fonts/') ? 'files' : '.', name))
    const path = resolve(dir, name)
    if (check) {
      if (!bytes.equals(readFileSync(path))) throw new Error('Typst font pack mismatch ' + name)
    } else {
      writeFileSync(path, bytes)
    }
    console.log(createHash('sha256').update(bytes).digest('hex') + '  typst-lib/' + name)
  }
}

export function readTypstLibrary(root = dir) {
  return Object.fromEntries(typstLibraryFiles.map(name => [name, readFileSync(resolve(root, name))]))
}
