#!/usr/bin/env node
// Build the canonical `chronolog-os-release/v1` catalog from packed OS archives
// and record it unidirectionally onto the team's Chronolog release log (when
// RELEASE_CHANNELS is configured). Self-contained: zero cross-repo checkout.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const OS_NAMES = ['', '-apps', '-nixpkgs', '-tools'].map(suffix => '@chronolog/wasm-os' + suffix)
const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

export function buildOsCatalog(dir: string, commit: string) {
  if (!/^[a-f0-9]{40}$/u.test(commit ?? '')) throw new Error('Invalid OS source commit')
  const files = readdirSync(dir).filter(f => f.endsWith('.tgz')).sort()
  const archives = files.map(file => {
    const path = join(dir, file)
    const pkg = JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8' }))
    if (!OS_NAMES.includes(pkg.name) || pkg.repository?.url !== 'git+https://github.com/werg/chronolog-os.git' ||
        file !== pkg.name.replace('@chronolog/', 'chronolog-') + '-' + pkg.version + '.tgz') {
      throw new Error('Wrong OS archive ' + file)
    }
    return {
      name: pkg.name,
      version: pkg.version,
      integrity: 'sha512-' + createHash('sha512').update(readFileSync(path)).digest('base64'),
    }
  }).sort((a, b) => OS_NAMES.indexOf(a.name) - OS_NAMES.indexOf(b.name))
  if (archives.length !== OS_NAMES.length || archives.some((a, i) => a.name !== OS_NAMES[i])) {
    throw new Error('Expected the complete OS package set: ' + OS_NAMES.join(', '))
  }
  const catalog = { format: 'chronolog-os-release/v1', source_commit: commit, archives }
  const text = JSON.stringify(catalog) + '\n'
  const tag = 'os-set-' + sha256(JSON.stringify(archives))
  return { catalog, text, tag, digest: sha256(text) }
}

async function fetchJson(url: string | URL, options: RequestInit = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'error', cache: 'no-store', ...options })
  const data = await res.json()
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${typeof data?.error === 'string' ? data.error : JSON.stringify(data)}`)
  return data
}

async function recordOs(catalogPath: string) {
  const text = readFileSync(catalogPath, 'utf8')
  if (!process.env.RELEASE_CHANNELS) {
    console.log('RELEASE_CHANNELS not configured; skipping Chronolog OS release log record.')
    return
  }
  const { base, pins } = JSON.parse(process.env.RELEASE_CHANNELS)
  const status = await fetchJson(`${base}/status`)
  if (!status.enabled || status.pins?.['chronolog-os'] !== pins?.['chronolog-os']) {
    throw new Error('Inactive or mismatched Chronolog OS release channel')
  }
  const action = 'record-os'
  const revision = status.revision
  const aud = `${base}/${sha256(JSON.stringify([status.policy, revision, action, sha256(text)]))}`
  const tokenUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL
  if (!tokenUrl) throw new Error('RELEASE_OIDC_UNAVAILABLE: ACTIONS_ID_TOKEN_REQUEST_URL is unset (the job needs id-token: write)')
  const oidcUrl = new URL(tokenUrl)
  oidcUrl.searchParams.set('audience', aud)
  const { value: token } = await fetchJson(oidcUrl, {
    headers: { Authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  })
  const recorded = await fetchJson(`${base}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action, revision, text }),
  })
  console.log(`Recorded Chronolog OS release on release log: ${recorded.id}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [cmd, a, b] = process.argv.slice(2)
  if (cmd === 'catalog') {
    if (!a || !b) throw new Error('Usage: node scripts/record-release.ts catalog <dir> <commit>')
    const out = buildOsCatalog(a, b)
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `tag=${out.tag}\ndigest=${out.digest}\n`)
    }
    process.stdout.write(out.text)
  } else if (cmd === 'record') {
    if (!a) throw new Error('Usage: node scripts/record-release.ts record <os.json>')
    await recordOs(a)
  } else {
    throw new Error('Usage: node scripts/record-release.ts <catalog <dir> <commit> | record <os.json>>')
  }
}
