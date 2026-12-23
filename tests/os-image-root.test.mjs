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
import { ContentAddressedStore, MemoryBytesStore, readWasiImage } from '@chronolog/peer-session/kernel'
import { createOs, osImageRoot, PREINSTALLED_DIR, putOsImageRoot, readOsImageRoot, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { createOsTestSession } from './helpers.mjs'
import { tempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

const hashOf = ref => ref.slice('cas:sha256-'.length)
const json = node => JSON.parse(new TextDecoder().decode(node.bytes))

test('an image root names the packages\' image, the shell, the OS descriptor and the job builds, which name the image; the packed files give the same root', { timeout: 300_000 }, async t => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const root = await osImageRoot(cas)
  const read = await readOsImageRoot(cas, root.ref)
  assert.deepEqual(read, { format: 'chronolog-os-image-root/v1', image: root.image, shell: root.shell, descriptor: root.descriptor, jobs: root.jobs, exceptions: null })

  // The descriptor names the image and pins only the shell: it is one small node
  const descriptor = present(await cas.get(hashOf(root.descriptor), 'public'))
  assert.equal(json(descriptor).image, root.image, 'the descriptor names the image')
  assert.deepEqual(Object.keys(json(descriptor).packages), ['sh'])
  assert.deepEqual([...descriptor.links], [hashOf(root.shell)])
  const packages = await readWasiImage(cas, root.image)
  assert.ok(Object.keys(packages).length > 40 && packages.hello && packages.python3, 'the image carries the nixpkgs commands and Python')
  const jobs = Object.values(root.jobs).map(job => typeof job === 'string' ? job : job.descriptor)
  assert.ok(jobs.length > 0, 'the image has job builds')
  for (const ref of new Set(jobs)) {
    const job = json(await cas.get(hashOf(ref), 'public'))
    assert.equal(job.image, root.image, `${ref} names the image`)
    assert.equal(job.packages, undefined, `${ref} pins no package of its own`)
  }

  // The files npm packs (the image tarball) give the same root as the checkout. npm compresses what it lists,
  // even for a dry run: it gets a tree of the same names with nothing in them.
  const names = tempDir(t, 'os-image-names-')
  for (const entry of readdirSync(PREINSTALLED_DIR, { recursive: true, withFileTypes: true })) {
    const path = relative(PREINSTALLED_DIR, join(entry.parentPath, entry.name))
    if (entry.isDirectory()) mkdirSync(join(names, path), { recursive: true })
    else {
      mkdirSync(dirname(join(names, path)), { recursive: true })
      writeFileSync(join(names, path), entry.name === 'package.json' || entry.name.endsWith('ignore') ? readFileSync(join(PREINSTALLED_DIR, path)) : '')
    }
  }
  const packed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: names, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }))[0].files.map(f => f.path)
  const copy = tempDir(t, 'os-image-root-')
  for (const path of packed) {
    mkdirSync(dirname(join(copy, path)), { recursive: true })
    symlinkSync(resolve(PREINSTALLED_DIR, path), join(copy, path))
  }
  assert.equal((await osImageRoot(cas, { dir: copy })).ref, root.ref)
  assert.notEqual((await osImageRoot(cas, { exceptions: 'wasm-eh-v1' })).ref, root.ref, 'the exceptions profile has its own root')

  // A root whose bytes or links are not exactly its fields is refused
  const forged = await cas.put(new TextEncoder().encode(new TextDecoder().decode(present((await cas.get(hashOf(root.ref), 'public'))).bytes)), [hashOf(root.image)], 'public')
  await assert.rejects(readOsImageRoot(cas, `cas:sha256-${forged}`), /OS_IMAGE_ROOT_INVALID/u)
  const other = await putOsImageRoot(cas, { ...read, jobs: {} })
  assert.notEqual(other, root.ref)
  await assert.rejects(readOsImageRoot(cas, 'cas:sha256-' + '0'.repeat(64)), /OS_IMAGE_ROOT_MISSING/u)
})

/** A host's log service: its pages' own store, plus one shared copy of the image (as a Tendriller host keeps). */
function watched(host, traffic) {
  return new Proxy(host, {
    get(target, prop) {
      if (prop === 'putContent') return async request => {
        for (const node of request.body.nodes) { traffic.put.push(node.hash); traffic.putBytes += node.encoded.byteLength }
        return target.putContent(request)
      }
      // Small fresh diffs ride inline on submitEntries instead of a separate putContent
      if (prop === 'submitEntries') return async (logId, params) => {
        for (const node of params.content?.body.nodes ?? []) { traffic.put.push(node.hash); traffic.putBytes += node.encoded.byteLength }
        return target.submitEntries(logId, params)
      }
      if (prop === 'getContent') return async (...args) => {
        const got = await target.getContent(...args)
        for (const node of got.nodes) { traffic.got.push(node.hash); traffic.gotBytes += node.encoded.byteLength }
        return got
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
const traffic = () => ({ put: /** @type {string[]} */ ([]), putBytes: 0, got: /** @type {string[]} */ ([]), gotBytes: 0 })

test('a device without the image creates an OS from the root alone, uploading none of it; a second page uploads none either; a run fetches only its command', { timeout: 300_000 }, async t => {
  const shared = new MemoryBytesStore()
  const hostCas = new ContentAddressedStore({ store: shared })
  const root = await osImageRoot(hostCas)
  const imageNodes = await hostCas.reachable([hashOf(root.ref)])
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(),
    sharedContent: { store: shared, holdsWhole: async hash => imageNodes.has(hash) } })

  const pages = []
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
    const bound = /** @type {any} */ (page.app.session.authority.latest().registers.bindings.get('os/dev')) // its config is a JSON value
    assert.equal(bound.config.osImage, root.ref, `${name}: the binding names the image root`)
    assert.deepEqual(JSON.parse(JSON.stringify(bound.config.jobs)), root.jobs)
    assert.deepEqual(seen.put.filter(hash => imageNodes.has(hash)), [], `${name}: the page uploads no node of the image`)
    // Of the image the device read only the root node
    assert.deepEqual(seen.got.filter(hash => imageNodes.has(hash)), [hashOf(root.ref)], `${name}: of the image the device read only the root node`)
    t.diagnostic(`${name} page: uploaded ${seen.put.length} nodes, ${seen.putBytes} bytes; the image is ${imageNodes.size} nodes`)
    pages.push({ ...page, seen })
  }

  // The runtime batches package manifests in one read. Only the shell and
  // hello may bring in their content. No other package tree is traversed.
  const { app, seen } = pages[0]
  seen.got.length = 0
  seen.gotBytes = 0
  const hello = await runOnOs(app, { name: 'dev', cmd: '/pkg/hello' })
  assert.ok(hello.result)
  assert.equal(hello.result.exitCode, 0, hello.result.stderr)
  assert.equal(hello.result.stdout, 'Hello, world!\n')
  const packages = await readWasiImage(hostCas, root.image)
  const helloNodes = /** @type {Iterable<string>} */ (await hostCas.reachable([hashOf(packages.hello)]))
  const manifests = new Set(Object.values(packages).map(hashOf))
  for (const hash of manifests) {
    // The unpacked wheel index is a flat tree of file references. Count
    // it separately so it cannot hide growth in unrelated packages.
    const wheelIndex = hash === hashOf(packages['wheel-files'])
    const node = present(await hostCas.get(hash, 'public'))
    assert.ok(node.links.length > 0 && node.bytes.length <= (wheelIndex ? 1_250_000 : 65_536), 'only bounded linked manifests may be prefetched')
  }
  const allowed = new Set([...manifests, hashOf(root.image), hashOf(root.descriptor), ...await hostCas.reachable([hashOf(root.shell)]), ...helloNodes])
  const fetched = new Set(seen.got.filter(hash => imageNodes.has(hash)))
  assert.deepEqual([...fetched].filter(hash => !allowed.has(hash)), [], 'no content below another package manifest')
  for (const hash of helloNodes) assert.ok(fetched.has(hash), `hello's node ${hash} was fetched`)
  t.diagnostic(`/pkg/hello fetched ${fetched.size} image nodes, ${seen.gotBytes} bytes`)

  // Without the root anywhere, the OS cannot be created from it
  const lone = await createOsTestSession({ host: new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }) })
  t.after(() => lone.app.close())
  await assert.rejects(createOs(lone.app, { name: 'dev', image: root.ref }), /OS_IMAGE_ROOT_MISSING|CONTENT/u)
  await assert.rejects(createOs(lone.app, { name: 'dev', image: root.ref, packages: {} }), /OS_IMAGE_OPTIONS_CONFLICT/u)
})
