// SPDX-License-Identifier: MIT
// The OCI importer against a registry this test runs: an HTTP server on the loopback that plays
// the registry, its token service and the host that blobs are redirected to.
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFile } from 'node:fs/promises'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { pack } from 'tar-stream'
import type { Header as TarHeader } from 'tar-stream'
import {
  ContentAddressedStore, MemoryBytesStore, decodePackageNode, decodeTreeNode, executeWasiProcV3, parseCasRef, readBlobDag,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
} from '@chronolog/peer-session/kernel'
import { importOciImageToCas } from '../packages/wasm-os/src/oci.ts'
import type { ImportOciImageOptions } from '../packages/wasm-os/src/oci.ts'
import { present } from './present.ts'
import { createOs, installOsPackage, runOnOs } from '../packages/wasm-os/src/os.ts'
import { createOsTestSession } from './helpers.ts'

const EMPTY_WASM = Buffer.from('0061736d01000000', 'hex')
const COMPONENT = Buffer.from('0061736d0d000100', 'hex')
const digest = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => Buffer.from(JSON.stringify(value))

type Member = [header: Partial<TarHeader> & { name: string }, content?: string | Buffer]
async function tar(members: Member[]) {
  const writer = pack(), chunks: Buffer[] = []
  for (const [header, content] of members) {
    if (header.type === undefined || header.type === 'file') writer.entry(header, content ?? '')
    else writer.entry(header)
  }
  writer.finalize()
  for await (const chunk of writer) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

const TAR = 'application/vnd.oci.image.layer.v1.tar'
const PACKED = { plain: [TAR, (b: Buffer) => b], gzip: [TAR + '+gzip', gzipSync], zstd: [TAR + '+zstd', zstdCompressSync] } as const

interface Setup {
  token?: number // status of the token service
  challenge?: string
  redirect?: (digest: string) => string
  tamper?: Set<string>
}

async function registry(t: TestContext, setup: Setup = {}) {
  const documents = new Map<string, Buffer>() // digest or tag -> bytes
  const seen: { url: string, authorization: string | undefined }[] = []
  const server = createServer((request, response) => {
    const url = new URL('https:/' + request.url)
    seen.push({ url: url.href, authorization: request.headers.authorization })
    const send = (status: number, body: Uint8Array | string = '', headers: Record<string, string> = {}) => response.writeHead(status, headers).end(body)
    if (url.host === 'auth.test') return send(setup.token ?? 200, json({ token: 'anonymous-token' }))
    if (url.host === 'cdn.test') {
      const key = url.pathname.slice(1), found = documents.get(key)
      return found ? send(200, setup.tamper?.has(key) ? Buffer.alloc(found.length, 1) : found) : send(404)
    }
    if (request.headers.authorization !== 'Bearer anonymous-token') {
      return send(401, '', { 'www-authenticate': setup.challenge ?? 'Bearer realm="https://auth.test/token",service="registry.test"' })
    }
    const [, kind, key = ''] = /\/(manifests|blobs)\/(.+)$/u.exec(decodeURIComponent(url.pathname)) ?? []
    const found = documents.get(key)
    if (!found) return send(404)
    if (kind === 'blobs') return send(307, '', { location: setup.redirect?.(key) ?? 'https://cdn.test/' + key + '?signature=signed-secret' })
    return send(200, setup.tamper?.has(key) ? Buffer.concat([found, Buffer.from(' ')]) : found)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const { port } = server.address() as AddressInfo
  const fetchFn: typeof fetch = (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.protocol, 'https:')
    return fetch(`http://127.0.0.1:${port}/${url.host}${url.pathname}${url.search}`, init)
  }

  const put = (bytes: Buffer, mediaType: string) => {
    documents.set(digest(bytes), bytes)
    return { mediaType, digest: digest(bytes), size: bytes.length }
  }
  /** A manifest under `tag`; returns its descriptor. */
  function manifest(tag: string, config: { type: string, value: unknown } | null, layers: ReturnType<typeof put>[], extra = {}) {
    const bytes = json({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
      ...(config ? { config: put(json(config.value), config.type) } : {}), layers, ...extra })
    documents.set(tag, bytes)
    return put(bytes, 'application/vnd.oci.image.manifest.v1+json')
  }
  /** An image of tar layers, as Docker makes them. */
  async function image(tag: string, layers: { members: Member[], as?: keyof typeof PACKED, bytes?: Buffer }[], run: Record<string, unknown> = { Entrypoint: ['/app.wasm'] }, platform = { os: 'wasi', architecture: 'wasm' }, extra = {}) {
    const tars: Buffer[] = [], stored = []
    for (const { members, as = 'gzip', bytes } of layers) {
      const unpacked = await tar(members)
      tars.push(unpacked)
      stored.push(put(bytes ?? PACKED[as][1](unpacked), PACKED[as][0]))
    }
    return manifest(tag, { type: 'application/vnd.oci.image.config.v1+json', value: { ...platform, config: run, rootfs: { type: 'layers', diff_ids: tars.map(digest) } } }, stored, extra)
  }
  function index(tag: string, manifests: { mediaType: string, digest: string, size: number, platform: object }[]) {
    documents.set(tag, json({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests }))
  }

  const written: Buffer[] = []
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const casPut = cas.put.bind(cas)
  cas.put = (bytes, links, partition) => { written.push(Buffer.from(bytes)); return casPut(bytes, links, partition) }
  const load = (tag: string, options: Partial<ImportOciImageOptions> = {}) =>
    importOciImageToCas(cas, { imageRef: 'oci://registry.test/team/demo:' + tag, fetchFn, ...options })
  return { fetchFn, documents, seen, put, manifest, image, index, cas, written, load }
}

async function read(cas: ContentAddressedStore, ref: string) {
  return Buffer.from(present(await readBlobDag(cas, parseCasRef(ref), 'public')))
}
async function treeOf(cas: ContentAddressedStore, pkg: { manifest: { tool?: { libRoot?: string } } }) {
  const node = present(await cas.get(parseCasRef(present(pkg.manifest.tool?.libRoot)), 'public'))
  return decodeTreeNode(node.bytes).entries
}
const contents = async (cas: ContentAddressedStore, entries: Readonly<Record<string, string>>) =>
  Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([path, ref]) => [path, (await read(cas, ref)).toString()] as const)))

test('an index, a token, redirected blobs and three kinds of tar layer become one tree that runs', async t => {
  const fd = await readFile(new URL('../packages/wasm-os-tools/artifacts/fd.wasm', import.meta.url))
  const r = await registry(t)
  const chosen = await r.image('wasm', [
    { as: 'gzip', members: [[{ name: './', type: 'directory' }], [{ name: './bin/', type: 'directory' }], [{ name: './bin/tool.wasm', mode: 0o755 }, fd], [{ name: 'data/empty/', type: 'directory', mode: 0o700 }],
      [{ name: 'data/kept' }, 'kept'], [{ name: 'data/removed' }, 'x'], [{ name: 'gone/a' }, 'a'], [{ name: 'gone/b' }, 'b'],
      [{ name: 'opaque/old' }, 'old'], [{ name: 'data/changed' }, 'first']] },
    { as: 'zstd', members: [[{ name: 'data/.wh.removed' }], [{ name: '.wh.gone' }], [{ name: 'opaque/new' }, 'new'], [{ name: 'opaque/.wh..wh..opq' }],
      [{ name: 'data/changed' }, 'second']] },
    { as: 'plain', members: [[{ name: 'data/soft', type: 'symlink', linkname: '../opaque/new' }], [{ name: 'data/hard', type: 'link', linkname: 'data/kept' }]] },
  ], { Entrypoint: ['tool.wasm'], Cmd: ['--version'], Env: ['PATH=/bin', 'GREETING=a=b', 'CHRONOLOG_EXECUTION_BACKEND=x'], WorkingDir: '/data' })
  r.index('1.0', [
    { mediaType: chosen.mediaType, digest: 'sha256:' + '0'.repeat(64), size: 2, platform: { os: 'linux', architecture: 'amd64' } },
    { ...chosen, platform: { os: 'wasi', architecture: 'wasm' } },
  ])
  const pkg = await r.load('1.0', { name: 'demo' })

  assert.equal(pkg.manifestDigest, chosen.digest)
  assert.equal(pkg.digest, digest(fd))
  const tree = await treeOf(r.cas, pkg)
  assert.equal(present(tree['bin/tool.wasm']), pkg.manifest.files['bin/demo.wasm'])
  const { 'bin/tool.wasm': _, ...rest } = tree
  assert.deepEqual(await contents(r.cas, rest), {
    'data/changed': 'second', 'data/hard': 'kept', 'data/kept': 'kept', 'data/soft': 'new', 'opaque/new': 'new',
  })
  assert.deepEqual(pkg.manifest.tool?.env, { PATH: '/bin', GREETING: 'a=b' })
  const { files, ...settings } = JSON.parse((await read(r.cas, present(pkg.manifest.files['image.json']))).toString())
  assert.deepEqual(settings, { entrypoint: ['tool.wasm'], cmd: ['--version'], env: { PATH: '/bin', GREETING: 'a=b' }, workingDir: '/data' })
  assert.deepEqual([files['bin/tool.wasm'], files.data, files['data/empty'], files['data/soft'], files.opaque, files['data/removed']], [
    { mode: 0o755 }, { mode: 0o755, type: 'dir' }, { mode: 0o700, type: 'dir' }, { type: 'link', target: '../opaque/new' }, { mode: 0o755, type: 'dir' }, undefined,
  ])
  assert.equal((await read(r.cas, present(pkg.manifest.files['bin/demo']))).toString(),
    "#!/bin/sh\ncd '/pkg/demo/lib/data' 2>/dev/null\n[ $# -gt 0 ] || set -- '--version'\nexec '/pkg/demo/lib/bin/tool.wasm' \"$@\"\n")
  assert.equal(decodePackageNode(present(await r.cas.get(pkg.hash, 'public')).bytes).name, 'demo')

  // the token went to the registry alone, and neither it nor a signed address was stored
  for (const { url, authorization } of r.seen) {
    if (!url.startsWith('https://registry.test/')) assert.equal(authorization, undefined, url)
  }
  assert.ok(r.seen.some(s => s.url.startsWith('https://cdn.test/')))
  assert.equal(r.seen.filter(s => s.url.startsWith('https://auth.test/')).length, 1)
  assert.equal(new URL(present(r.seen.find(s => s.url.startsWith('https://auth.test/'))).url).searchParams.get('scope'), 'repository:team/demo:pull')
  for (const bytes of r.written) assert.ok(!bytes.includes('anonymous-token') && !bytes.includes('signed-secret'))

  const { output } = await executeWasiProcV3({
    cas: r.cas, partition: 'public', context: {},
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: present(tree['bin/tool.wasm']), packages: { demo: pkg.ref }, maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 2_000_000_000 },
    inputs: { args: ['fd', '--type', 'f', 'kept', '/pkg/demo/lib'] },
  }) as { output: import('./helpers.ts').WasiRunOutput }
  assert.equal(output.exitCode, 0, output.stderr)
  assert.equal(output.stdout?.trim(), '/pkg/demo/lib/data/kept')
})

test('images that share a layer share its stored files', async t => {
  const r = await registry(t)
  const base = { members: [[{ name: 'lib/shared' }, 'shared'.repeat(40000)]] as Member[] }
  await r.image('one', [base, { members: [[{ name: 'app.wasm' }, EMPTY_WASM]] }])
  await r.image('two', [base, { members: [[{ name: 'app.wasm' }, EMPTY_WASM], [{ name: 'own' }, 'own']] }])
  const one = await treeOf(r.cas, await r.load('one')), two = await treeOf(r.cas, await r.load('two'))
  assert.equal(present(one['lib/shared']), present(two['lib/shared']))
})

test('a CNCF Wasm artifact is imported from a wasip1 index entry; a component is refused', async t => {
  const r = await registry(t)
  const module = r.put(EMPTY_WASM, 'application/wasm')
  const made = r.manifest('plain', { type: 'application/vnd.wasm.config.v0+json', value: { architecture: 'wasm', os: 'wasip1', layerDigests: [module.digest] } }, [module])
  r.index('1', [{ ...made, platform: { os: 'wasip1', architecture: 'wasm' } }])
  const pkg = await r.load('1')
  assert.equal(pkg.digest, module.digest)
  assert.equal(pkg.manifest.tool?.libRoot, undefined)

  const component = r.put(COMPONENT, 'application/wasm')
  r.manifest('p2', { type: 'application/vnd.wasm.config.v0+json', value: { architecture: 'wasm', os: 'wasip2', component: {} } }, [component])
  await assert.rejects(r.load('p2'), /OCI_PLATFORM_UNSUPPORTED.*wasip2\/wasm.*component/u)
  r.manifest('bare', null, [component])
  await assert.rejects(r.load('bare'), /OCI_INVALID_WASM.*component/u)
  r.manifest('helm', null, [r.put(Buffer.from('x'), 'application/vnd.cncf.helm.chart.content.v1.tar+gzip')])
  await assert.rejects(r.load('helm'), /OCI_LAYER_UNSUPPORTED:application\/vnd\.cncf\.helm/u)
})

test('x86 and ARM images are refused with what they are for and what they would need', async t => {
  const r = await registry(t)
  const app = { members: [[{ name: 'app.wasm' }, EMPTY_WASM]] as Member[] }
  const linux = await r.image('x86', [app], undefined, { os: 'linux', architecture: 'amd64' })
  r.index('multi', [
    { ...linux, platform: { os: 'linux', architecture: 'amd64' } },
    { ...linux, platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
    { ...linux, platform: { os: 'unknown', architecture: 'unknown' } },
  ])
  await assert.rejects(r.load('multi'), /OCI_PLATFORM_UNSUPPORTED:the image is for linux\/amd64, linux\/arm64\/v8\. .*x86 or ARM.*WebAssembly build/u)
  await assert.rejects(r.load('x86'), /OCI_PLATFORM_UNSUPPORTED:the image is for linux\/amd64\./u)
  // crun's mark of a Wasm image that says it is for Linux
  await r.image('compat', [app], undefined, { os: 'linux', architecture: 'amd64' }, { annotations: { 'module.wasm.image/variant': 'compat' } })
  assert.equal((await r.load('compat')).digest, digest(EMPTY_WASM))
})

test('only anonymous access over https, and redirects only to https', async t => {
  const app = { members: [[{ name: 'app.wasm' }, EMPTY_WASM]] as Member[] }
  for (const [setup, expected] of [
    [{ token: 401 }, /OCI_AUTH_REFUSED:401.*private registries/u],
    [{ challenge: 'Basic realm="registry"' }, /OCI_AUTH_UNSUPPORTED/u],
    [{ challenge: 'Bearer realm="http://auth.test/token"' }, /OCI_AUTH_UNSUPPORTED:the token address is not https/u],
    [{ redirect: (key: string) => 'http://cdn.test/' + key }, /OCI_REDIRECT_REFUSED:only to an https/u],
    [{ redirect: (key: string) => 'https://registry.test/v2/team/demo/blobs/' + key }, /OCI_REDIRECT_REFUSED:too many/u],
  ] as [Setup, RegExp][]) {
    const r = await registry(t, setup)
    await r.image('1', [app])
    await assert.rejects(r.load('1'), expected)
  }
})

test('every document and layer is held to its digest', async t => {
  const tamper = new Set<string>()
  const r = await registry(t, { tamper })
  const layer = { members: [[{ name: 'app.wasm' }, EMPTY_WASM]] as Member[] }
  const made = await r.image('1', [layer])
  r.index('indexed', [{ ...made, platform: { os: 'wasi', architecture: 'wasm' } }])
  const parsed = JSON.parse(present(r.documents.get(made.digest)).toString())
  for (const key of [parsed.config.digest, parsed.layers[0].digest]) {
    tamper.add(key)
    await assert.rejects(r.load('1'), /OCI_DIGEST_MISMATCH/u)
    tamper.delete(key)
  }
  tamper.add(made.digest)
  await assert.rejects(r.load('indexed'), /OCI_MANIFEST_DIGEST_MISMATCH/u)
  await assert.rejects(r.load('1', { imageRef: 'oci://registry.test/team/demo:1@' + made.digest }), /OCI_MANIFEST_DIGEST_MISMATCH/u)
  tamper.delete(made.digest)
  r.manifest('diff', { type: 'application/vnd.oci.image.config.v1+json', value: { os: 'wasi', architecture: 'wasm', rootfs: { diff_ids: [digest(EMPTY_WASM)] } } }, parsed.layers)
  await assert.rejects(r.load('diff'), /OCI_DIGEST_MISMATCH:unpacked layer 0/u)
})

test('limits of size, entries, paths, links and compression', async t => {
  const r = await registry(t)
  const app: Member = [{ name: 'app.wasm' }, EMPTY_WASM]
  const big: Member = [{ name: 'zeros' }, Buffer.alloc(1 << 20)]
  let n = 0
  async function refused(members: Member[], expected: RegExp, options: Partial<ImportOciImageOptions> = {}, extra: { as?: keyof typeof PACKED, bytes?: Buffer } = {}) {
    const tag = 't' + n++
    await r.image(tag, [{ members: [app, ...members], ...extra }])
    await assert.rejects(r.load(tag, options), expected, tag)
  }
  for (const as of ['plain', 'gzip', 'zstd'] as const) {
    await refused([big], /OCI_IMAGE_TOO_LARGE/u, { limits: { maxBytes: 100_000 } }, { as })
  }
  await refused([], /OCI_IMAGE_TOO_LARGE/u, { limits: { maxBlobBytes: 40 } })
  await refused([[{ name: 'a' }], [{ name: 'b' }]], /OCI_TOO_MANY_ENTRIES:2/u, { limits: { maxEntries: 2 } })

  await refused([[{ name: '../up' }]], /OCI_PATH_REFUSED/u)
  await refused([[{ name: 'a/../../up' }]], /OCI_PATH_REFUSED/u)
  await refused([[{ name: '/etc/passwd' }]], /OCI_PATH_REFUSED/u)
  await refused([[{ name: 'a/.wh...' }]], /OCI_PATH_REFUSED/u)
  await refused([[{ name: 'l', type: 'symlink', linkname: '/etc/passwd' }]], /OCI_LINK_REFUSED.*leads out/u)
  await refused([[{ name: 'd/l', type: 'symlink', linkname: '../../x' }]], /OCI_LINK_REFUSED.*leads out/u)
  await refused([[{ name: 'h', type: 'link', linkname: '../x' }]], /OCI_PATH_REFUSED/u)
  await refused([[{ name: 'l', type: 'symlink', linkname: 'nothing' }]], /OCI_LINK_REFUSED.*nothing/u)
  await refused([[{ name: 'd/f' }], [{ name: 'l', type: 'symlink', linkname: 'd' }]], /OCI_LINK_REFUSED.*directory/u)
  await refused([[{ name: 'a', type: 'symlink', linkname: 'b' }], [{ name: 'b', type: 'symlink', linkname: 'a' }]], /OCI_LINK_REFUSED.*loop/u)
  await refused([[{ name: 'd', type: 'directory' }], [{ name: 'l', type: 'symlink', linkname: 'd' }], [{ name: 'l/f' }]], /OCI_PATH_REFUSED.*no directory/u)
  await refused([[{ name: 'dev', type: 'character-device' }]], /OCI_ENTRY_UNSUPPORTED/u)

  const inner = await tar([app])
  for (const twice of [gzipSync(gzipSync(inner)), gzipSync(zstdCompressSync(inner))]) {
    await refused([], /OCI_LAYER_NESTED_COMPRESSION/u, {}, { bytes: twice })
  }
  await refused([], /OCI_LAYER_NESTED_COMPRESSION/u, {}, { as: 'plain', bytes: gzipSync(inner) })
})

test('the program an image names must be there and be a Wasm module', async t => {
  const r = await registry(t)
  const members: Member[] = [[{ name: 'app.wasm' }, EMPTY_WASM], [{ name: 'bin/native' }, Buffer.from('\x7fELF....')]]
  await r.image('missing', [{ members }], { Entrypoint: ['/other.wasm'] })
  await assert.rejects(r.load('missing'), /OCI_ENTRYPOINT_MISSING/u)
  await r.image('native', [{ members }], { Entrypoint: ['/bin/native'] })
  await assert.rejects(r.load('native'), /OCI_INVALID_WASM.*x86 or ARM/u)
  await r.image('unnamed', [{ members }], {})
  assert.equal((await r.load('unnamed')).digest, digest(EMPTY_WASM))
  await r.image('none', [{ members: [[{ name: 'readme' }]] }], {})
  await assert.rejects(r.load('none'), /OCI_NO_ENTRYPOINT/u)
})

test('the command of an image with arguments, started in an OS in three ways', async t => {
  const fd = await readFile(new URL('../packages/wasm-os-tools/artifacts/fd.wasm', import.meta.url))
  const r = await registry(t)
  // fd as the image's program: `fd --type f <pattern>`, in /data
  await r.image('1', [{ members: [[{ name: 'fd.wasm' }, fd], [{ name: 'data/alpha' }], [{ name: 'data/beta' }]] }],
    { Entrypoint: ['/fd.wasm', '--type', 'f'], Cmd: ['alp'], WorkingDir: '/data' })
  const { app } = await createOsTestSession()
  t.after(() => app.close())
  await createOs(app, { name: 'dev', packages: {} })
  const pkg = await importOciImageToCas(app.cas, { imageRef: 'oci://registry.test/team/demo:1', fetchFn: r.fetchFn, name: 'find-in' })
  await installOsPackage(app, { name: 'dev', pkgName: 'find-in', ref: pkg.ref })
  const ways = {
    'shell': { cmd: 'find-in' }, 'shell with an argument': { cmd: 'find-in bet' },
    'argv': { argv: ['find-in'] }, 'argv with an argument': { argv: ['find-in', 'bet'] },
    'sh -c': { argv: ['sh', '-c', 'find-in bet'] }, 'env': { cmd: 'env find-in bet' }, 'xargs': { cmd: 'echo bet | xargs find-in' },
    'the script by sh': { cmd: 'sh /pkg/find-in/bin/find-in bet' },
  }
  for (const [way, command] of Object.entries(ways)) {
    await t.test(way, async () => {
      const ran = await runOnOs(app, { name: 'dev', ...command })
      assert.equal(ran.result?.exitCode, 0, JSON.stringify(ran).slice(0, 600))
      assert.equal(ran.result.stdout.trim(), way === 'shell' || way === 'argv' ? 'alpha' : 'beta')
    })
  }
})
