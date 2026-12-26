// SPDX-License-Identifier: MIT
// Check the candidate before any destination receives this version.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { extract } from 'tar-stream'

/** The file `name` of the gzipped tar `bytes`, as text. */
async function member(bytes: Uint8Array, name: string): Promise<string> {
  const tar = extract()
  tar.end(gunzipSync(bytes))
  for await (const entry of tar) {
    if (entry.header.name !== name) { entry.resume(); continue }
    const parts: Uint8Array[] = []
    for await (const part of entry) parts.push((part as Uint8Array))
    return Buffer.concat(parts).toString()
  }
  throw new Error('Not in the archive: ' + name)
}

export async function checkNpmRelease(archive: string, fetchFn: typeof fetch = fetch) {
  const manifest = await member(readFileSync(archive), 'package/package.json')
  const { name, version } = JSON.parse(manifest)
  if (!/^@chronolog\/wasm-os(?:-apps|-tools)?$/u.test(name) || typeof version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(version)) throw new Error('Invalid Wasm OS release identity')
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
  const response = await fetchFn('https://registry.npmjs.org/' + name.replace('/', '%2f') + '/' + version, {
    redirect: 'error', signal: AbortSignal.timeout(30000),
  })
  if (response.status === 404) return { name, version, integrity, published: false }
  if (response.status !== 200) throw new Error('Unexpected npm registry status ' + response.status)
  const published = await response.json()
  if (published.name !== name || published.version !== version || published.dist?.integrity !== integrity) {
    throw new Error('Different archive already published for ' + name + '@' + version + '. Use a new version.')
  }
  return { name, version, integrity, published: true }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length < 3) throw new Error('Expected at least one Wasm OS archive')
  for (const archive of process.argv.slice(2)) console.log(JSON.stringify(await checkNpmRelease(archive)))
}
