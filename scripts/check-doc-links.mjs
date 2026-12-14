#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Check relative links and #anchors in the repository's Markdown.
//
//   node scripts/check-doc-links.mjs              README.md and docs/**/*.md
//   node scripts/check-doc-links.mjs a.md b/      the named files and folders
//
// A link target must exist in the checkout. An anchor in a Markdown file must
// match a heading (GitHub's slug rules) or an explicit id or name attribute.
// External URLs are not fetched. Prints each broken link and exits 1 if any.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')

// GitHub's heading slug: lowercase, drop punctuation except - and _, spaces become -.
// HTML tags drop out, but text inside a code span stays literal.
export function slug(text) {
  return text
    .split(/(`+[^`]*?`+)/)
    .map((part, i) => (i % 2 ? part : part.replace(/<[^>]+>/g, '')))
    .join('')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*~]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')
}

// Lines outside fenced code blocks. Link scanning blanks inline code spans;
// heading slugs keep their text.
function proseLines(source, { keepCode = false } = {}) {
  const out = []
  let fence = null
  for (const line of source.split('\n')) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (marker) {
      if (!fence) fence = marker[1][0]
      else if (marker[1][0] === fence) fence = null
      out.push('')
      continue
    }
    out.push(fence ? '' : keepCode ? line : line.replace(/(`+)[^`]*?\1/g, m => ' '.repeat(m.length)))
  }
  return out
}

export function anchors(source) {
  const found = new Set()
  const seen = new Map()
  for (const line of proseLines(source, { keepCode: true })) {
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/)
    if (heading) {
      const base = slug(heading[1])
      const n = seen.get(base) ?? 0
      seen.set(base, n + 1)
      found.add(n ? base + '-' + n : base)
    }
    for (const m of line.matchAll(/<[a-z][^>]*\s(?:id|name)=["']([^"']+)["']/gi)) found.add(m[1])
  }
  return found
}

export function links(source) {
  const found = []
  proseLines(source).forEach((line, i) => {
    for (const m of line.matchAll(/!?\[(?:[^\]]|\][^(])*?\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) found.push({ target: m[1], line: i + 1 })
    for (const m of line.matchAll(/^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/g)) found.push({ target: m[1], line: i + 1 })
    for (const m of line.matchAll(/<(?:a|img|source)\s[^>]*?(?:href|src)=["']([^"']+)["']/gi)) found.push({ target: m[1], line: i + 1 })
  })
  return found
}

function markdownFiles(path) {
  const stat = statSync(path)
  if (stat.isFile()) return path.endsWith('.md') ? [path] : []
  return readdirSync(path, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .flatMap(entry => markdownFiles(join(path, entry.name)))
}

export function checkFiles(files) {
  const cache = new Map()
  const anchorsOf = file => {
    if (!cache.has(file)) cache.set(file, anchors(readFileSync(file, 'utf8')))
    return cache.get(file)
  }
  const broken = []
  for (const file of files) {
    for (const { target, line } of links(readFileSync(file, 'utf8'))) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) continue
      const [rawPath, fragment] = target.split('#', 2)
      let path
      try { path = decodeURIComponent(rawPath) } catch { path = rawPath }
      const dest = path ? resolve(path.startsWith('/') ? root : dirname(file), path.replace(/^\//, '')) : file
      const where = relative(root, file) + ':' + line
      if (!existsSync(dest)) { broken.push(where + ' ' + target + ' (missing file)'); continue }
      if (fragment === undefined || !dest.endsWith('.md') || !statSync(dest).isFile()) continue
      let id
      try { id = decodeURIComponent(fragment) } catch { id = fragment }
      if (!anchorsOf(dest).has(id)) broken.push(where + ' ' + target + ' (missing anchor)')
    }
  }
  return broken
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const roots = args.length ? args.map(a => resolve(a)) : [join(root, 'README.md'), join(root, 'docs')]
  const files = roots.flatMap(markdownFiles)
  const broken = checkFiles(files)
  for (const entry of broken) console.log(entry)
  console.log(files.length + ' files, ' + broken.length + ' broken links')
  process.exit(broken.length ? 1 : 0)
}
