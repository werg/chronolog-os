#!/usr/bin/env node
// All `@chronolog/*` dependencies are now pinned as exact npm registry versions in
// `package.json` and `package-lock.json` (no gitignored `.tgz` downloads needed).
// Kept as a no-op shim for scripts or workflows that still invoke `node scripts/fetch-chronolog.mjs`.
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

export function cacheDir() { return '' }
export async function fetchChronolog() { return [] }

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log('fetch-chronolog: @chronolog/* packages are installed directly from npm via package-lock.json (nothing to fetch).')
}
