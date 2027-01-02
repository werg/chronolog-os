// SPDX-License-Identifier: MIT
// What a Desktop app bundle was built from, as a hash a test can recompute.
//
// A bundle is packed from this repo's app sources, the bridge it embeds, the design CSS and lenses it
// takes from Tendriller, and upstream packages. When one of those changes and the bundle is not
// rebuilt, the page ships the old behavior and nothing says so (the puzzles, Fifteen and NetHack
// went a week with a bridge that never labelled their documents). Each bundle therefore records
//
//   "source": { "scheme": 1, "sha256": "<hash of files and packages>",
//               "files": { "chronolog-os/scripts/desktop-apps/chess.mjs": "<sha256>", … },
//               "packages": { "chess.js": "1.4.0", "tendriller:esbuild": "0.28.2" } }
//
// beside its `digest` (the page loader ignores what it does not know). `files` lists the closure of
// the app's modules (every relative runtime import, followed from the entry points the registry
// names) plus the Tendriller files its bundler aliases and any other file the builder reads.
// TypeScript files have their types stripped first (as Node and esbuild do), so type-only imports
// and type-only edits are neither followed nor counted as runtime changes. A JavaScript/TypeScript
// file is hashed as its code: comments and the layout of whitespace do not count, so documenting a
// file does not make the bundles that embed it look stale. Everything else is hashed as bytes.
//
// Every runtime import in the closure must be classified: a relative path (followed), a Node
// built-in, an alias to Tendriller, or a package the registry lists. An import that is none of
// these stops the computation, so a new dependency cannot slip past the hash.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { builtinModules, stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { excerptOf } from './excerpt.ts'

export const SCHEME = 1
export interface SourceInputsSpec {
  modules?: string[]
  files?: string[]
  aliases?: Record<string, string>
  packages?: string[]
  tendrillerPackages?: string[]
  lock?: string
  locks?: string[]
  /** Marked blocks of Tendriller files the builder copies; see excerpt.ts. */
  excerpts?: { file: string, mark: string }[]
}
export interface MergedSourceInputs {
  modules: string[]
  files: string[]
  aliases: Record<string, string>
  packages: string[]
  tendrillerPackages: string[]
  locks: string[]
  excerpts: { file: string, mark: string }[]
}
export interface SourceRecordFiles {
  files: Record<string, string>
  packages: Record<string, string>
}
export interface SourceRecord extends SourceRecordFiles {
  scheme: number
  sha256: string
}
export interface RecordDifference {
  fresh: boolean
  changed: string[]
  added: string[]
  removed: string[]
  packages: string[]
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

// Build plumbing that cannot change what a bundle contains: temporary directories, and which
// directory a bundle is written to (layout.mjs; the build command checks that).
const NOT_INPUTS = new Set(['scripts/owned-temp-dir.ts', 'scripts/desktop-apps/layout.ts', 'scripts/owned-temp-dir.mjs', 'scripts/desktop-apps/layout.mjs'])

const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\v' || c === '\f' ||
  c === '\u00a0' || c === '\u2028' || c === '\u2029' || c === '\ufeff'
const isNewline = (c: string) => c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029'
const AFTER_KEYWORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await'])

/**
 * A JavaScript file's code without its comments and layout, and the module specifiers it imports.
 *
 * `code`: comments dropped, each run of whitespace made one space (one newline when it held a line
 * break, which automatic semicolon insertion reads), strings, regular expressions and templates
 * kept as written. `specifiers`: what `import … from`, `export … from`, `import '…'` and
 * `import('…')` name, found in the code and never in a comment, string or template.
 * A `/` is a regular expression after an operator, a bracket or a keyword and a division after an
 * operand: the usual tokenizer rule, which is also what keeps a quote inside a regular expression
 * from opening a string.
 */
export function scanSource(input: string) {
  const src = input.replace(/^\ufeff/, '')
  const n = src.length
  let i = 0
  let code = ''
  let skeleton = '' // like `code`, with each string as a numbered token and template and regexp bodies dropped
  let gap = ''
  const strings: string[] = []

  const put = (text: string, skel: string = text) => {
    if (gap && code) { code += gap; skeleton += gap }
    gap = ''
    code += text
    skeleton += skel
  }
  const space = (lineBreak: boolean) => { if (lineBreak) gap = '\n'; else if (!gap) gap = ' ' }
  const regexAllowed = () => {
    if (!code) return true
    const last = (code.at(-1) as string)
    if (/[\w$]/.test(last)) {
      const word = /[A-Za-z_$][\w$]*$/.exec(code.slice(-24))?.[0]
      return word !== undefined && AFTER_KEYWORD.has(word)
    }
    if (last === ')' || last === ']' || last === '"' || last === "'" || last === '`') return false
    if (last === '+' || last === '-') return code.at(-2) !== last
    return true
  }
  const readRegex = () => {
    let j = i + 1
    let inClass = false
    for (; j < n; j++) {
      const c = src[j]!
      if (isNewline(c)) return null
      if (c === '\\') j++
      else if (c === '[') inClass = true
      else if (c === ']') inClass = false
      else if (c === '/' && !inClass) break
    }
    if (j >= n) return null
    j++
    while (/[A-Za-z]/.test(src[j] ?? '')) j++
    const raw = src.slice(i, j)
    i = j
    return raw
  }
  const readString = (quote: string) => {
    let j = i + 1
    for (; j < n && src[j] !== quote && !isNewline(src[j]!); j++) if (src[j] === '\\') j++
    const raw = src.slice(i, Math.min(j + 1, n))
    i = Math.min(j + 1, n)
    strings.push(raw.slice(1, -1))
    put(raw, `\u0001${strings.length - 1}\u0001`)
  }
  const readTemplate = () => {
    let raw = '`'
    i++
    while (i < n) {
      const c = src[i]
      if (c === '\\') { raw += src.slice(i, i + 2); i += 2 } else if (c === '`') { raw += c; i++; break } else if (c === '$' && src[i + 1] === '{') {
        const outer = { code, skeleton, gap }
        code = ''; skeleton = ''; gap = ''
        i += 2
        scanCode(true)
        raw += '${' + code + (src[i] === '}' ? '}' : '')
        if (src[i] === '}') i++
        ;({ code, skeleton, gap } = outer)
      } else { raw += c; i++ }
    }
    put(raw, '``')
  }
  function scanCode(inTemplate: boolean) {
    let depth = 0
    while (i < n) {
      const c = src[i]!
      if (isSpace(c)) { space(isNewline(c)); i++; continue }
      if (c === '/') {
        const next = src[i + 1]
        if (next === '/') { while (i < n && !isNewline(src[i]!)) i++; space(false); continue }
        if (next === '*') {
          const end = src.indexOf('*/', i + 2)
          const stop = end < 0 ? n : end + 2
          space([...src.slice(i, stop)].some(isNewline))
          i = stop
          continue
        }
        const regex = regexAllowed() ? readRegex() : null
        if (regex) put(regex, '/r/'); else { put('/'); i++ }
        continue
      }
      if (c === '"' || c === "'") { readString(c); continue }
      if (c === '`') { readTemplate(); continue }
      if (c === '{') depth++
      else if (c === '}') { if (inTemplate && depth === 0) return; depth-- }
      put(c)
      i++
    }
  }
  scanCode(false)

  const specifiers: string[] = []
  const named = (text: RegExpMatchArray[]) => text.map(([, index]) => strings[Number(index)]).filter((s): s is string => s !== undefined)
  for (const pattern of [/\bfrom\s*\u0001(\d+)\u0001/g, /\bimport\s*\u0001(\d+)\u0001/g, /\bimport\s*\(\s*\u0001(\d+)\u0001\s*\)/g])
    specifiers.push(...named([...skeleton.matchAll(pattern)]))
  return { code, specifiers }
}

const isJs = (path: string) => /\.(?:m?js|cjs|m?ts)$/.test(path)
const isTs = (path: string) => /\.m?ts$/.test(path)
const packageName = (specifier: string) => specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : (specifier.split('/')[0] ?? specifier)
const isBuiltin = (specifier: string) => specifier.startsWith('node:') || builtinModules.includes(specifier)

/** The version a lockfile resolves `name` to. */
export async function lockedVersion(lockFile: string, name: string): Promise<string> {
  const lock = JSON.parse(await readFile(lockFile, 'utf8'))
  const version = lock.packages?.[`node_modules/${name}`]?.version
  if (typeof version !== 'string') throw Error(`${lockFile} does not lock ${name}`)
  return version
}

/** Concatenates input specs (see registry.mjs): modules, files, aliases, packages, tendrillerPackages, lock. */
export function mergeInputs(...specs: (SourceInputsSpec | undefined)[]): MergedSourceInputs {
  const merged: MergedSourceInputs = { modules: [], files: [], aliases: {}, packages: [], tendrillerPackages: [], locks: [], excerpts: [] }
  for (const spec of specs.filter((s): s is SourceInputsSpec => Boolean(s))) {
    merged.modules.push(...(spec.modules ?? []))
    merged.files.push(...(spec.files ?? []))
    Object.assign(merged.aliases, spec.aliases)
    merged.packages.push(...(spec.packages ?? []))
    merged.tendrillerPackages.push(...(spec.tendrillerPackages ?? []))
    merged.excerpts.push(...(spec.excerpts ?? []))
    if (spec.lock) merged.locks.push(spec.lock)
    merged.locks.push(...(spec.locks ?? []))
  }
  return merged
}

/**
 * Hashes every input of one app: `{ files, packages }`, both sorted by name.
 * `repo` is this checkout; `tendriller` the checkout whose helpers and design the bundler inlines.
 * Pass `repoOnly: true` to validate and hash only this checkout's inputs (without reading Tendriller).
 */
export async function sourceInputs(spec: SourceInputsSpec | undefined, { repo, tendriller, repoOnly = false }: { repo: string, tendriller?: string, repoOnly?: boolean }): Promise<SourceRecordFiles> {
  const { modules, files, aliases, packages, tendrillerPackages, locks, excerpts } = mergeInputs(spec)
  const roots: [string, string | null][] = [['chronolog-os', resolve(repo)], ['tendriller', tendriller ? resolve(tendriller) : null]]
  const keyOf = (path: string) => {
    for (const [name, root] of roots) {
      if (root && path.startsWith(root + sep)) return `${name}/${relative(root, path).split(sep).join('/')}`
    }
    throw Error(`${path} is in neither the Chronolog OS nor the Tendriller checkout`)
  }
  const tendrillerRoot = () => {
    if (!tendriller) throw Error('This app takes files from Tendriller: give the Tendriller checkout')
    return resolve(tendriller)
  }

  const digests = new Map<string, string>()
  const bare = new Set([...Object.keys(aliases), ...packages, ...tendrillerPackages])
  const versions: Record<string, string> = {}
  for (const dir of locks) {
    const manifest = JSON.parse(await readFile(join(repo, dir, 'package.json'), 'utf8'))
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      bare.add(name)
      versions[name] = await lockedVersion(join(repo, dir, 'package-lock.json'), name)
    }
  }
  for (const name of packages) versions[name] = await lockedVersion(join(repo, 'package-lock.json'), name)
  if (!repoOnly) {
    for (const name of tendrillerPackages) versions[`tendriller:${name}`] = await lockedVersion(join(tendrillerRoot(), 'package-lock.json'), name)
  }

  const visit = async (path: string, importer: string | null) => {
    if (digests.has(path) || NOT_INPUTS.has(relative(repo, path).split(sep).join('/'))) return
    let bytes: Buffer
    try { bytes = await readFile(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      throw Error(`${importer ? `${keyOf(importer)} imports` : 'The registry lists'} ${path}, which does not exist`)
    }
    if (!isJs(path)) { digests.set(path, sha256(bytes)); return }
    const raw = bytes.toString('utf8')
    const { code, specifiers } = scanSource(isTs(path) ? stripTypeScriptTypes(raw, { mode: 'strip' }) : raw)
    digests.set(path, sha256(code))
    for (const specifier of specifiers) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) await visit(resolve(dirname(path), specifier), path)
      else if (!isBuiltin(specifier) && !bare.has(packageName(specifier)) && !bare.has(specifier))
        throw Error(`${keyOf(path)} imports '${specifier}', which the registry does not classify: ` +
          'list it as an alias to Tendriller, a package or a lock directory in scripts/desktop-apps/registry.ts')
    }
  }
  for (const module of [...modules, ...files]) await visit(resolve(repo, module), null)
  for (const dir of locks) for (const file of ['package.json', 'package-lock.json']) await visit(resolve(repo, dir, file), null)
  if (!repoOnly) {
    for (const target of Object.values(aliases)) await visit(resolve(tendrillerRoot(), target), null)
  }

  const copied: [string, string][] = []
  if (!repoOnly) for (const { file, mark } of excerpts) {
    const path = resolve(tendrillerRoot(), file)
    copied.push([`${keyOf(path)}#${mark}`, sha256(excerptOf(await readFile(path, 'utf8'), mark))])
  }

  const sorted = (entries: [string, string][]) => Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  return {
    files: sorted([...digests].map(([path, digest]): [string, string] => [keyOf(path), digest]).concat(copied)),
    packages: sorted(Object.entries(versions)),
  }
}

/** The record a bundle carries: the inputs and one hash over them. */
export function sourceRecord({ files, packages }: SourceRecordFiles): SourceRecord {
  return { scheme: SCHEME, sha256: sha256(JSON.stringify({ scheme: SCHEME, files, packages })), files, packages }
}

/** Whether a record's hash is the hash of its own files and packages (nobody edited one without the other). */
export function recordIsConsistent(record: unknown): record is SourceRecord {
  if (!record || typeof record !== 'object') return false
  const rec = record as Record<string, unknown>
  return rec.scheme === SCHEME && typeof rec.files === 'object' && rec.files !== null &&
    typeof rec.packages === 'object' && rec.packages !== null &&
    sourceRecord(rec as unknown as SourceRecordFiles).sha256 === rec.sha256
}

/** What differs between the record a bundle carries and the one its inputs give now. */
export function compareRecords(recorded: SourceRecord, current: SourceRecord): RecordDifference {
  const changed: string[] = []
  const added: string[] = []
  const removed: string[] = []
  const packages: string[] = []
  for (const [name, digest] of Object.entries(current.files)) {
    if (!(name in recorded.files)) added.push(name)
    else if (recorded.files[name] !== digest) changed.push(name)
  }
  for (const name of Object.keys(recorded.files)) if (!(name in current.files)) removed.push(name)
  for (const name of new Set([...Object.keys(recorded.packages), ...Object.keys(current.packages)])) {
    if (recorded.packages[name] !== current.packages[name])
      packages.push(`${name} ${recorded.packages[name] ?? '(none)'} -> ${current.packages[name] ?? '(none)'}`)
  }
  return { fresh: recorded.sha256 === current.sha256, changed, added, removed, packages }
}

/** One line a person can act on. */
export function describeDifference({ changed, added, removed, packages }: RecordDifference): string {
  const parts: string[] = []
  if (changed.length) parts.push(`changed: ${changed.join(', ')}`)
  if (added.length) parts.push(`new inputs: ${added.join(', ')}`)
  if (removed.length) parts.push(`no longer inputs: ${removed.join(', ')}`)
  if (packages.length) parts.push(`packages: ${packages.join(', ')}`)
  return parts.join('; ') || 'the hashing scheme changed'
}

/** The bundle's JSON text with its provenance beside the digest. */
export function stampBundle(text: string, record: SourceRecord): string {
  const { digest, source: _previous, ...rest } = JSON.parse(text)
  if (typeof digest !== 'string') throw Error('A bundle names the digest of its document')
  return JSON.stringify({ digest, source: record, ...rest }) + '\n'
}
