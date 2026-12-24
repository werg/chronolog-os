// SPDX-License-Identifier: MIT
// A registry of generated packages that depend on each other, behind a `fetch` that answers late.
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'

/** @param {Record<string, string>} files */
function tarball(files) {
  const blocks = []
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text), head = Buffer.alloc(512)
    head.write('package/' + name, 0)
    head.write('0000644\0', 100)
    head.write('0000000\0', 108)
    head.write('0000000\0', 116)
    head.write(body.length.toString(8).padStart(11, '0') + '\0', 124)
    head.write('00000000000\0', 136)
    head.write('        ', 148)
    head.write('0', 156)
    head.write('ustar\0' + '00', 257)
    head.write(head.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148)
    blocks.push(head, body, Buffer.alloc((512 - body.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

/** Text that compresses about as source does. */
function source(/** @type {string} */ seed, /** @type {number} */ bytes) {
  let text = '', state = createHash('sha256').update(seed).digest('hex')
  while (text.length < bytes) {
    state = createHash('sha256').update(state).digest('hex')
    text += `export function f_${state.slice(0, 12)}(value) { return value.map(item => item.${state.slice(12, 20)} ?? '${state.slice(20)}') }\n`
  }
  return text
}

/**
 * `count` packages `p0`, `p1`…: `p0` to `p3` are the project's, and each needs up to four of the later ones,
 * so the tree is about `log(count)` deep. Every package has a 1.x and a 2.x; one in four is asked for as ^1,
 * which `latest` does not satisfy.
 * @param {{ count?: number, delayMs?: number, bytes?: number, files?: number, jitter?: (url: string) => number }} [options] `jitter`: more delay for a URL; `files`: small files in each archive besides its own
 */
export function fakeNpmRegistry({ count = 60, delayMs = 0, bytes = 20_000, files = 0, jitter = () => 0 } = {}) {
  const origin = 'https://registry.npmjs.org'
  const range = (/** @type {number} */ i) => i % 4 === 3 ? '^1.0.0' : '^2.0.0'
  /** @type {Map<string, { body: Uint8Array | string, type: string }>} */
  const pages = new Map()
  for (let i = 0; i < count; i++) {
    const name = 'p' + i
    /** @type {Record<string, any>} */
    const versions = {}
    for (const major of [1, 2]) {
      for (let minor = 0; minor < 12; minor++) {
        const version = `${major}.${minor}.0`
        const dependencies = Object.fromEntries([1, 2, 3, 4].map(k => 4 * i + k + 3).filter(j => j < count).map(j => ['p' + j, range(j)]))
        const about = { name, version, description: 'package ' + name, dependencies, repository: { type: 'git', url: 'git+https://example.org/' + name }, maintainers: [{ name: 'someone', email: 'someone@example.org' }] }
        const tarballUrl = `${origin}/${name}/-/${name}-${version}.tgz`
        let integrity = 'sha512-' + createHash('sha512').update(version).digest('base64')
        if (minor === 11) {
          const tgz = tarball({ 'package.json': JSON.stringify({ name, version, main: 'index.js', dependencies }), 'index.js': source(name + version, bytes), 'lib/util.js': source(name + version + 'u', bytes / 4), 'README.md': '# ' + name + '\n',
            ...Object.fromEntries(Array.from({ length: files }, (_, n) => [`more/m${n}.js`, `export default '${name}-${n}'\n`])) })
          integrity = 'sha512-' + createHash('sha512').update(tgz).digest('base64')
          pages.set(tarballUrl, { body: tgz, type: 'application/octet-stream' })
        }
        versions[version] = { ...about, dist: { tarball: tarballUrl, integrity } }
        pages.set(`${origin}/${name}/${version}`, { body: JSON.stringify(versions[version]), type: 'application/json' })
      }
    }
    pages.set(`${origin}/${name}/latest`, { body: JSON.stringify(versions['2.11.0']), type: 'application/json' })
    pages.set(`${origin}/${name}`, { body: JSON.stringify({ name, 'dist-tags': { latest: '2.11.0' }, versions }), type: 'application/json' })
  }
  /** @type {string[]} */
  const asked = []
  const stats = { bytes: 0, inFlight: 0, most: 0 }
  const fetchFn = async (/** @type {string | URL} */ url) => {
    asked.push(String(url))
    stats.most = Math.max(stats.most, ++stats.inFlight)
    await new Promise(resolve => setTimeout(resolve, delayMs + jitter(String(url))))
    stats.inFlight--
    const page = pages.get(String(url))
    stats.bytes += page?.body.length ?? 0
    return page ? new Response(/** @type {BodyInit} */ (page.body), { headers: { 'content-type': page.type } }) : new Response('{}', { status: 404 })
  }
  const dependencies = Object.fromEntries([0, 1, 2, 3].filter(i => i < count).map(i => ['p' + i, range(i)]))
  return { asked, stats, fetchFn: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchFn)), dependencies }
}
