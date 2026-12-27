// SPDX-License-Identifier: MIT
// The OS image root (docs/design/SHARED_OS_IMAGE.md in Tendriller): one node names the image's
// packages (Chronolog's `putWasiImage`), the shell, the OS descriptor and the job builds, and the
// descriptors name the image instead of pinning its packages. A host keeps one copy; a device
// without the image creates an OS from the root alone, uploads none of it, and a run fetches only
// package manifests and the command's content.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { createLogIdentity, LogService } from '@chronolog/peer-session'
import { contentInStore } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore, readWasiImage } from '@chronolog/peer-session/kernel'
import { createOs, installOsHost, osImageRoot, preinstalledPackages, PREINSTALLED_DIR, runOnOs } from '../packages/wasm-os/src/os.ts'
import type { OsConfig } from '../packages/wasm-os/src/shapes.ts'
import { createOsTestSession } from './helpers.ts'
import { tempDir } from './temp-dir.ts'
import { present } from './present.ts'

const hashOf = (ref: string) => ref.slice('cas:sha256-'.length)

test('the files npm packs (the image tarball) give the same image root as the checkout', { timeout: 300_000 }, async t => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const root = await osImageRoot(cas)
  // npm compresses what it lists, even for a dry run: it gets a tree of the same names with nothing in them.
  const names = tempDir(t, 'os-image-names-')
  for (const entry of readdirSync(PREINSTALLED_DIR, { recursive: true, withFileTypes: true })) {
    const path = relative(PREINSTALLED_DIR, join(entry.parentPath, entry.name))
    if (entry.isDirectory()) mkdirSync(join(names, path), { recursive: true })
    else {
      mkdirSync(dirname(join(names, path)), { recursive: true })
      writeFileSync(join(names, path), entry.name === 'package.json' || entry.name.endsWith('ignore') ? readFileSync(join(PREINSTALLED_DIR, path)) : '')
    }
  }
  const packed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: names, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }))[0].files.map((f: { path: string }) => f.path)
  const copy = tempDir(t, 'os-image-root-')
  for (const path of packed) {
    mkdirSync(dirname(join(copy, path)), { recursive: true })
    symlinkSync(resolve(PREINSTALLED_DIR, path), join(copy, path))
  }
  assert.equal((await osImageRoot(cas, { dir: copy })).ref, root.ref)
})

/** A host's log service: its pages' own store, plus one shared copy of the image (as a Tendriller host keeps). */
type Traffic = { put: string[], putBytes: number, got: string[], gotBytes: number }
function watched(host: LogService, traffic: Traffic) {
  return new Proxy(host, {
    get(target, prop) {
      if (prop === 'putContent') return async (request: Parameters<LogService['putContent']>[0]) => {
        for (const node of request.body.nodes) { traffic.put.push(node.hash); traffic.putBytes += node.encoded.byteLength }
        return target.putContent(request)
      }
      // Small fresh diffs ride inline on submitEntries instead of a separate putContent
      if (prop === 'submitEntries') return async (logId: Parameters<LogService['submitEntries']>[0], params: Parameters<LogService['submitEntries']>[1]) => {
        for (const node of params.content?.body.nodes ?? []) { traffic.put.push(node.hash); traffic.putBytes += node.encoded.byteLength }
        return target.submitEntries(logId, params)
      }
      if (prop === 'getContent') return async (...args: Parameters<LogService['getContent']>) => {
        const got = await target.getContent(...args)
        for (const node of got.nodes) { traffic.got.push(node.hash); traffic.gotBytes += node.encoded.byteLength }
        return got
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
const traffic = (): Traffic => ({ put: [], putBytes: 0, got: [], gotBytes: 0 })

test('a device without the image creates an OS from the root alone, uploading only the descriptor it made; a second page likewise; a run fetches only its command', { timeout: 300_000 }, async t => {
  const shared = new MemoryBytesStore()
  const hostCas = new ContentAddressedStore({ store: shared })
  const root = await osImageRoot(hostCas)
  assert.deepEqual(root.programs, Object.keys(await preinstalledPackages(hostCas)).sort(), 'the names no member may take')
  const imageNodes = await hostCas.reachable([hashOf(root.ref)])
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(),
    content: [contentInStore({ store: shared, whole: async hashes => hashes.map(hash => imageNodes.has(hash)) })] })

  const pages: (Awaited<ReturnType<typeof createOsTestSession>> & { seen: ReturnType<typeof traffic> })[] = []
  for (const name of ['first', 'second']) {
    const seen = traffic()
    const page = await createOsTestSession({ host: watched(host, seen) })
    assert.ok(page.app.session.authority)
    t.after(() => page.app.close())
    // Reject a recursive root request before it materializes the entire image.
    // The traffic checks below also verify what the service actually delivered.
    const session = page.app.session
    const fetchContent = session.fetchContent
    session.fetchContent = function (hashes, partition, options) {
      if (hashes.includes(hashOf(root.ref))) {
        assert.equal(options?.links, false, 'of the image the device read only the root node')
      }
      return fetchContent.call(this, hashes, partition, options)
    }
    const created = await createOs(page.app, { name: 'dev', image: root.ref })
    session.fetchContent = fetchContent
    assert.equal(created.descriptor, root.descriptor, `${name}: the default limits give the root's own descriptor`)
    const boundConfig = present(page.app.session.authority.latest().registers.bindings.get('os/dev')).config as OsConfig
    assert.equal(boundConfig.osImage, root.ref, `${name}: the binding names the image root`)
    assert.deepEqual(boundConfig.programs, root.programs, `${name}: the OS knows the image's names`)
    assert.deepEqual(JSON.parse(JSON.stringify(boundConfig.jobs)), root.jobs)
    // It builds the descriptor itself and holds nothing below it, so Chronolog sends so small a graph
    // without asking what the host holds: that one node, and no other of the image.
    assert.deepEqual(seen.put.filter(hash => imageNodes.has(hash)), [hashOf(root.descriptor)], `${name}: of the image the page uploads only its descriptor`)
    // Of the image the device read only the root node
    assert.deepEqual(seen.got.filter(hash => imageNodes.has(hash)), [hashOf(root.ref)], `${name}: of the image the device read only the root node`)
    t.diagnostic(`${name} page: uploaded ${seen.put.length} nodes, ${seen.putBytes} bytes; the image is ${imageNodes.size} nodes`)
    pages.push({ ...page, seen })
  }

  // The runtime batches package manifests in one read. Only the shell and
  // hello may bring in their content. No other package tree is traversed.
  const { app, seen } = present(pages[0])
  seen.got.length = 0
  seen.gotBytes = 0
  const hello = await runOnOs(app, { name: 'dev', cmd: '/pkg/hello' })
  assert.ok(hello.result)
  assert.equal(hello.result.exitCode, 0, hello.result.stderr)
  assert.equal(hello.result.stdout, 'Hello, world!\n')
  const packages = await readWasiImage(hostCas, root.image)
  const helloNodes = (await hostCas.reachable([hashOf(present(packages.hello))]) as Iterable<string>)
  const manifests = new Set(Object.values(packages).map(hashOf))
  for (const hash of manifests) {
    // The unpacked wheel index is a flat tree of file references. Count
    // it separately so it cannot hide growth in unrelated packages.
    const wheelIndex = hash === hashOf(present(packages['wheel-files']))
    // The interpreter pins the finished build of each of its extension modules by key
    const interpreter = hash === hashOf(present(packages.python3))
    const node = present(await hostCas.get(hash, 'public'))
    assert.ok(node.links.length > 0 && node.bytes.length <= (wheelIndex ? 1_250_000 : interpreter ? 98_304 : 65_536), 'only bounded linked manifests may be prefetched')
  }
  const allowed = new Set([...manifests, hashOf(root.image), hashOf(root.descriptor), ...await hostCas.reachable([hashOf(root.shell)]), ...helloNodes])
  const fetched = new Set(seen.got.filter((hash: string) => imageNodes.has(hash)))
  assert.deepEqual([...fetched].filter(hash => !allowed.has(hash)), [], 'no content below another package manifest')
  for (const hash of helloNodes) assert.ok(fetched.has(hash), `hello's node ${hash} was fetched`)
  t.diagnostic(`/pkg/hello fetched ${fetched.size} image nodes, ${seen.gotBytes} bytes`)

  // Without the root anywhere, the OS cannot be created from it
  const lone = await createOsTestSession({ host: new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }) })
  t.after(() => lone.app.close())
  await assert.rejects(createOs(lone.app, { name: 'dev', image: root.ref }), /OS_IMAGE_ROOT_MISSING|CONTENT/u)
})

test('an OS takes the preinstalled packages with more of its own, past what one descriptor pins', { timeout: 300_000 }, async t => {
  const first = await createOsTestSession(), { app } = first
  t.after(() => app.close())
  const image = await preinstalledPackages(app.cas)
  const own = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`own${i}`, present(image.hello)]))
  await createOs(app, { name: 'many', packages: { ...image, ...own } })
  for (const cmd of ['hello', 'own0', 'own255', 'sh -c own255']) {
    const { result } = await runOnOs(app, { name: 'many', cmd })
    assert.equal(present(result).stdout, 'Hello, world!\n', cmd)
  }
  // A device that holds nothing gets the packages from the log.
  await app.sync()
  const other = (await createOsTestSession({ host: first.host, identity: first.identity, genesis: first.genesis })).app
  t.after(() => other.close())
  assert.equal(present((await runOnOs(other, { name: 'many', cmd: 'own7' })).result).stdout, 'Hello, world!\n')
  // A map that a descriptor holds stays in it, and a name that is no package's is refused in both.
  const few = await installOsHost(app.cas, { packages: { hello: present(image.hello) } })
  assert.equal(few.osImage, undefined)
  for (const packages of [{ 'no/name': present(image.hello) }, { ...image, ...own, 'no/name': present(image.hello) }]) {
    await assert.rejects(installOsHost(app.cas, { packages }), /PACKAGES_INVALID|WASI_IMAGE_INVALID/u)
  }
})
