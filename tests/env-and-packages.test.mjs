// SPDX-License-Identifier: MIT
// P0 Verification Gate:
//   - Unified `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`, `tool: { bin, libRoot, env }`)
//   - Rebased SQLite+FTS5 `chronolog/registry` channels (`createPackageRegistry`, `searchRegistry`, `installFromRegistry`)
//   - Declarative `chronolog.env.json` + `chronolog.lock.json` (`lockEnv`, `applyEnv`, `ENV_PRESETS`)
//   - Upstream importers: PyPI pure-Python `.whl` (`importPyPiWheelToCas`), OCI 1.1 Wasm (`importOciWasmToCas`), CAS library trees
//   - Core Wasm-native packages: QuickJS-NG `js.wasm` (709 KiB), `jaq` `jq.wasm` (951 KiB),
//     Oxc `tendril-build.wasm` (`page`, `transpile`, `lint`, `ast`, `check`)!

import { readPreviewTree } from '../packages/wasm-os/src/preview.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { deflateRawSync } from 'node:zlib'
import {
  LogApplicationSession,
  LogService,
  createLog,
  createLogIdentity,
} from '@chronolog/peer-session'
import { MemoryBytesStore, decodePackageNode, parseCasRef } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import {
  SHELL_WASM_PATH,
  createOs,
  preinstalledPython,
  installOsPackage,
  runOnOs,
} from '../packages/wasm-os/src/os.mjs'
import { readStarterPackageBytes } from '../packages/wasm-os/src/packages.mjs'
import { quickSettlement } from './helpers.mjs'
import {
  createPackageRegistry,
  publishRegistryPackage,
  searchRegistry,
} from '../packages/wasm-os/src/registry.mjs'
import {
  ENV_MANIFEST_FORMAT,
  ENV_PRESETS,
  applyEnv,
  importLibraryTreeToCas,
  importOciWasmToCas,
  importPyPiWheelToCas,
  lockEnv,
} from '../packages/wasm-os/src/env.mjs'
import { present } from './present.mjs';

/** Build a valid minimal ZIP/wheel archive in memory (STORE + DEFLATE entries) for testing PyPI `.whl` ingestion. */
function buildTestZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, content, compress = true] of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const compBuf = compress ? deflateRawSync(rawBuf) : rawBuf
    const method = compress ? 8 : 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(compBuf.length, 18)
    local.writeUInt32LE(rawBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    localParts.push(local, nameBuf, compBuf)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(compBuf.length, 20)
    cd.writeUInt32LE(rawBuf.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    centralParts.push(cd, nameBuf)
    offset += 30 + nameBuf.length + compBuf.length
  }
  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]))
}

test('P0 Wasm-native packages core: QuickJS-NG, jaq, Oxc tendril-build (page/ast/lint/transpile), unified chronolog/registry, chronolog.env.json, PyPI wheel & OCI Wasm', {
  skip: !existsSync(SHELL_WASM_PATH) && 'run npm run build:wasm-os:all first',
  timeout: 90_000,
}, async () => {
  // 1. Signed `chronolog/registry` channel log (SQLite + FTS5)
  const regHost = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const publisher = createLogIdentity()
  const regGenesis = await createLog(regHost, { finality: quickSettlement(regHost),
    creator: publisher, creatorAccountId: 'core-publisher',
    domains: [{ domain: 'registry', isDefaultDomain: true, topics: ['packages'] }],
  })
  const regApp = await LogApplicationSession.open({
    genesis: regGenesis,
    identity: publisher,
    host: regHost,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
  })

  // 2. User workspace log
  const wsHost = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const dev = createLogIdentity()
  const wsGenesis = await createLog(wsHost, { finality: quickSettlement(wsHost),
    creator: dev, creatorAccountId: 'dev',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'db', 'source', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis: wsGenesis,
    identity: dev,
    host: wsHost,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })

  try {
    await regApp.sync()
    await createPackageRegistry(regApp, { topic: 'packages', domain: 'registry' })

    // Publish QuickJS-NG `js.wasm` into `chronolog/registry` WITH a read-only CAS `libFiles` tree + `tool.env`!
    const jsBytes = readStarterPackageBytes('js')
    assert.ok(jsBytes && jsBytes.byteLength < 1280 * 1024, `QuickJS-NG js.wasm must be < 1.25 MiB, got ${jsBytes?.byteLength}`)
    const schema = { format: 'chronolog-tool/v1', input: { type: 'string' } }
    const pubJs = await publishRegistryPackage(regApp, {
      topic: 'packages',
      domain: 'registry',
      name: 'quickjs-ng',
      version: '0.18.0',
      wasmBytes: jsBytes,
      binName: 'js',
      schema,
      libFiles: { 'hello.txt': new TextEncoder().encode('from-cas-libroot-v1') },
      env: { CHRONOLOG_JS_ENGINE: 'quickjs-ng-0.18.0' },
      description: 'Fast ES2023+ QuickJS-NG WASI runtime with chronolog_proc bindings',
    })
    assert.equal(pubJs.runtime, 'wasi-proc-v3')

    // Verify FTS5 full-text search on `chronolog/registry`!
    const hits = await searchRegistry(regApp, { query: 'QuickJS' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].name, 'quickjs-ng')

    // Setup user workspace OS
    await app.sync()
    const std = await seedStandardModules(app.cas)
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'db', module: std['chronolog/sql'], imports: std })).ok, true)
    await app.sync()
    // Only the wheel import needs a preinstalled tool. Everything else must
    // come from the tested environment or the shell itself.
    const { packages: { python3 } } = await preinstalledPython(app.cas)
    await createOs(app, { name: 'dev', domain: 'os', drive: 'vfs', packages: { python3 } })

    // 3. Declarative `chronolog.env.json` -> `lockEnv` -> `applyEnv`!
    const manifest = {
      format: ENV_MANIFEST_FORMAT,
      runtime: 'wasm-os',
      packages: {
        js: 'core:quickjs-ng@^0.18.0',
        jq: 'starter:jq',
        'tendril-build': 'starter:tendril-build',
        ast: 'starter:ast',
      },
    }
    assert.ok(ENV_PRESETS.web.packages['tendril-build'])
    const lock = await lockEnv(manifest, {
      cas: app.cas,
      channels: { core: { app: regApp, topic: 'packages' } },
      verifyPublishers: { core: publisher.publicKeyHex },
    })
    assert.equal(Object.keys(lock.packages).length, 4)
    assert.equal(lock.packages.js.version, '0.18.0')
    assert.deepEqual(lock.packages.js.schema, schema)
    const pkgNode = decodePackageNode(present((await app.cas.get(parseCasRef(lock.packages.js.ref)))).bytes)
    assert.ok(pkgNode.tool)
    assert.deepEqual(pkgNode.tool.schema, schema)
    const applied = await applyEnv(app, { lock, osName: 'dev', domain: 'os' })
    assert.equal(applied.installed.length, 4)

    // 4. Test QuickJS-NG `js.wasm` (ES2023+, Promise draining, Node-compat shim, SQL, AND lazy CAS libRoot + tool.env!)
    const rSqlInit = await runOnOs(app, {
      name: 'dev',
      writes: ['db'],
      cmd: `js -e 'chronolog.exec("CREATE TABLE kv(k TEXT, v INT)"); chronolog.exec("INSERT INTO kv VALUES (?, ?)", JSON.stringify(["score", 42])); console.log(process.env.CHRONOLOG_JS_ENGINE, fs.readFileSync("/pkg/js/lib/hello.txt", "utf8"), chronolog.sha256("abc").slice(0,8))'`,
    })
    assert.equal(rSqlInit.result?.exitCode, 0, rSqlInit.result?.stderr)
    assert.equal(rSqlInit.result?.stdout.trim(), 'quickjs-ng-0.18.0 from-cas-libroot-v1 ba7816bf')

    const rJsAsync = await runOnOs(app, {
      name: 'dev',
      cmd: `js -e 'Promise.resolve(JSON.parse(chronolog.sql("SELECT v FROM kv WHERE k = ?", JSON.stringify(["score"])))).then(r => console.log("score=" + r.rows[0][0]))'`,
    })
    assert.equal(rJsAsync.result?.exitCode, 0, rJsAsync.result?.stderr)
    assert.equal(rJsAsync.result?.stdout.trim(), 'score=42')

    // 5. Test `jq.wasm` (`jaq` — real jq filter engine!)
    const rJq = await runOnOs(app, {
      name: 'dev',
      cmd: `printf '{"items":[{"name":"a","n":2},{"name":"b","n":5},{"name":"c","n":1}]}' | jq -r --argjson min 2 '.items | map(select(.n >= $min) | .name) | join(",")'`,
    })
    assert.equal(rJq.result?.exitCode, 0, rJq.result?.stderr)
    assert.equal(rJq.result?.stdout.trim(), 'a,b')

    // 6. Test `tendril-build.wasm` (`ast`, `lint`, `transpile`, AND full on-sandbox `page` build!)
    // Seed a TypeScript Tendriller page + CAS-pinned importmap SDK tree at /pkg/tendriller-sdk/lib/!
    const sdkTree = await importLibraryTreeToCas(app.cas, {
      name: 'tendriller-sdk',
      version: '0.3.0',
      files: {
        'importmap.json': new TextEncoder().encode(JSON.stringify({
          imports: {
            '@tendriller/kit/helpers/page-worker': '/_runtime/kit-worker.mjs',
            '@tendriller/core/browser-owner': '/_runtime/browser-owner.mjs',
          },
        })),
      },
      description: 'Pre-bundled Tendriller runtime importmap in CAS',
    })
    await installOsPackage(app, { name: 'dev', pkgName: 'tendriller-sdk', ref: sdkTree.ref })

    const rSeed = await runOnOs(app, {
      name: 'dev',
      cmd: `
set -e
mkdir -p /mnt/myapp
cat <<'EOF' > /mnt/myapp/tendril.json
{"format":"tendriller-page/v1","name":"myapp","entry":"page.tsx","html":"index.html"}
EOF
cat <<'EOF' > /mnt/myapp/helper.ts
export function greet(who: string): string { return "Hello " + who; }
EOF
cat <<'EOF' > /mnt/myapp/page.tsx
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { greet } from './helper.ts';
export const msg: string = greet("chronolog");
console.log(openBrowserOwner, msg);
EOF
cat <<'EOF' > /mnt/myapp/domain.mjs
import { sha256 } from 'chronolog:crypto';
export const definition = { id: 'myapp' };
export function hashId(x) { return sha256(String(x)); }
EOF
cat <<'EOF' > /mnt/myapp/bad-reducer.mjs
export function broken() { return Date.now() + Math.random(); }
EOF
cat <<'EOF' > /mnt/myapp/index.html
<!doctype html><html><head><title>MyApp</title></head><body><script type="module" src="./page.mjs"></script></body></html>
EOF
`,
    })
    assert.equal(rSeed.result?.exitCode, 0, rSeed.result?.stderr)

    // 6a. LSP-grade AST symbol outline via `/pkg/ast`
    const rAst = await runOnOs(app, { name: 'dev', cmd: 'ast /mnt/myapp/helper.ts' })
    assert.equal(rAst.result?.exitCode, 0, rAst.result?.stderr)
    const astJson = JSON.parse(rAst.result.stdout)
    assert.equal(astJson.ok, true)
    assert.equal(astJson.language, 'typescript')
    assert.equal(astJson.symbols[0].name, 'greet')
    assert.equal(astJson.symbols[0].kind, 'function')
    assert.equal(astJson.symbols[0].exported, true)

    // 6b. Reducer determinism linter (passes clean reducer + detects `chronolog:crypto`, rejects `Date.now`/`Math.random`)
    const rLintOk = await runOnOs(app, { name: 'dev', cmd: 'tendril-build lint /mnt/myapp/domain.mjs' })
    assert.equal(rLintOk.result?.exitCode, 0, rLintOk.result?.stderr)
    const lintOk = JSON.parse(rLintOk.result.stdout)
    assert.equal(lintOk.ok, true)
    assert.deepEqual(lintOk.files[0].builtins, ['chronolog:crypto'])

    const rLintBad = await runOnOs(app, { name: 'dev', cmd: 'tendril-build lint /mnt/myapp/bad-reducer.mjs' })
    assert.equal(rLintBad.result?.exitCode, 1)
    const lintBad = JSON.parse(rLintBad.result.stdout)
    assert.equal(lintBad.ok, false)
    assert.ok(lintBad.files[0].violations.some(v => v.symbol === 'Date.now'))
    assert.ok(lintBad.files[0].violations.some(v => v.symbol === 'Math.random'))

    // 6c. Full ON-SANDBOX Tendriller page build (TS/TSX -> ES2022 minified, auto-generated worker.mjs, injected CAS importmap!)
    const tBuild = performance.now()
    const rPage = await runOnOs(app, {
      name: 'dev',
      cmd: 'tendril-build page /mnt/myapp --out /mnt/dist --importmap /pkg/tendriller-sdk/lib/importmap.json --minify',
    })
    const buildMs = performance.now() - tBuild
    assert.equal(rPage.result?.exitCode, 0, rPage.result?.stderr)
    const report = JSON.parse(rPage.result.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.protocol, 'tendriller-page-build/v3-wasm')
    assert.ok(report.files['page.mjs'])
    assert.ok(report.files['helper.mjs'])
    assert.ok(report.files['worker.mjs']?.generated === true)
    assert.ok(report.files['index.html'])
    assert.ok(report.files['tendriller-boot.json'])
    console.log(`# on-sandbox tendril-build page (TSX + importmap + minify): ${buildMs.toFixed(1)} ms (${report.totalBytes} B total!)`)

    const distHtml = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/dist/index.html && echo "---" && cat /mnt/dist/page.mjs' })
    assert.ok(distHtml.result)
    assert.ok(distHtml.result.stdout.includes('<script type="importmap">'))
    assert.ok(distHtml.result.stdout.includes('/_runtime/browser-owner.mjs'))
    assert.ok(distHtml.result.stdout.includes('./helper.mjs'), 'relative .ts import must be rewritten to .mjs')
    assert.ok(!distHtml.result.stdout.includes(': string'), 'TypeScript types must be stripped')

    const preview = await runOnOs(app, {
      name: 'dev', cmd: 'chronolog preview /mnt/myapp --branch review-1',
      env: { CHRONOLOG_PAGE_URL: 'https://example.org/' },
    })
    assert.equal(preview.result?.exitCode, 0, preview.result?.stderr)
    assert.equal(preview.result.stdout.trim(), 'https://example.org/~review-1/')
    const manifestRead = await runOnOs(app, { name: 'dev', cmd: 'cat .chronolog/previews/review-1.json' })
    assert.ok(manifestRead.result)
    const intent = JSON.parse(manifestRead.result.stdout)
    assert.equal(intent.format, 'chronolog-preview/v1')
    assert.equal(intent.topic, '$publications')
    assert.equal(intent.outDir, '/.chronolog/preview-output/review-1')
    assert.equal(intent.branch, 'review-1')
    const index = await runOnOs(app, { name: 'dev', cmd: `cat /mnt${intent.outDir}/index.html` })
    assert.ok(index.result)
    assert.match(index.result.stdout, /importmap/u)
    assert.equal(createHash('sha256').update(index.result.stdout).digest('hex'), intent.files['index.html'].sha256)
    const tree = await readPreviewTree(app, { branch: 'review-1' })
    assert.match(tree.treeRoot, /^cas:sha256-[a-f0-9]{64}$/u)
    assert.equal(Buffer.from(tree.files['index.html']).toString(), index.result.stdout)
    const queryOnly = /** @type {any} a partial app */ ({ query: (/** @type {[string, any?]} */ ...args) => app.query(...args) })
    assert.equal((await readPreviewTree(queryOnly, { branch: 'review-1' })).treeRoot, tree.treeRoot)
    await runOnOs(app, { name: 'dev', cmd: 'echo changed > /mnt/.chronolog/preview-output/review-1/index.html' })
    await assert.rejects(readPreviewTree(app, { branch: 'review-1' }), /PREVIEW_FILE_CHANGED/u)
    for (const branch of ['../escape', 'main', 'nested/name']) {
      const bad = await runOnOs(app, { name: 'dev', cmd: `chronolog preview /mnt/myapp --branch ${branch}` })
      assert.equal(bad.result?.exitCode, 1)
      assert.match(bad.result.stderr, /invalid preview branch/u)
    }

    // 7. PyPI pure-Python wheel importer -> mount read-only at `/pkg/myutil/lib` and import from the image's CPython at `/pkg/python3`!
    const whlBytes = buildTestZip([
      ['myutil/__init__.py', 'def shout(s):\n    return s.upper() + "!"\n'],
      ['myutil-1.0.0.dist-info/METADATA', 'Name: myutil\nVersion: 1.0.0\n'],
    ])
    const whlSha = createHash('sha256').update(whlBytes).digest('hex')
    const whlPkg = await importPyPiWheelToCas(app.cas, {
      name: 'myutil',
      version: '1.0.0',
      wheelBytes: whlBytes,
      expectedSha256: whlSha,
    })
    assert.equal(whlPkg.fileCount, 2)
    await installOsPackage(app, { name: 'dev', pkgName: 'myutil', ref: whlPkg.ref })

    const rPy = await runOnOs(app, {
      name: 'dev',
      cmd: `python3 -c 'import sys; sys.path.insert(0, "/pkg/myutil/lib"); import myutil; print(myutil.shout("pypi-cas"))'`,
    })
    assert.equal(rPy.result?.exitCode, 0, rPy.result?.stderr)
    assert.equal(rPy.result?.stdout.trim(), 'PYPI-CAS!')

    // 8. OCI 1.1 Wasm importer (`importOciWasmToCas`) with SHA-256 verification + tamper rejection
    const jqBytes = present(readStarterPackageBytes('jq'))
    const jqDigest = `sha256:${createHash('sha256').update(jqBytes).digest('hex')}`
    const ociManifest = JSON.stringify({
      schemaVersion: 2,
      layers: [{ mediaType: 'application/vnd.wasm.content.layer.v1+wasm', digest: jqDigest, size: jqBytes.byteLength }],
    })
    const mockFetch = async url => new Response(url.includes('/manifests/') ? ociManifest : jqBytes)
    const manifestDigest = 'sha256:' + createHash('sha256').update(ociManifest).digest('hex')
    const imageRef = 'oci://registry.example:8443/agent/jq@' + manifestDigest
    const pinned = await importOciWasmToCas(app.cas, { imageRef, fetchFn: mockFetch })
    assert.equal(pinned.manifestDigest, manifestDigest)
    await assert.rejects(importOciWasmToCas(app.cas, { imageRef, fetchFn: async () => new Response('{}') }),
      /OCI_MANIFEST_DIGEST_MISMATCH/)
    const ociPkg = await importOciWasmToCas(app.cas, { imageRef: 'oci://ghcr.io/chronolog/jq:2.2.1', fetchFn: mockFetch })
    assert.equal(ociPkg.manifest.runtime, 'wasi-proc-v3')
    assert.equal(ociPkg.digest, jqDigest)

    // Tampered OCI blob must fail digest verification!
    await assert.rejects(
      () => importOciWasmToCas(app.cas, {
        imageRef: 'oci://ghcr.io/chronolog/jq:2.2.1',
        fetchFn: async (url) => url.includes('/manifests/')
          ? mockFetch(url)
          : new Response(Uint8Array.of(0, 1, 2, 3)),
      }),
      /OCI_DIGEST_MISMATCH/,
    )
  } finally {
    await Promise.all([regApp.close(), app.close()])
  }
})

test('QuickJS loads relative, Node builtin and CAS-backed ESM modules in a real guest', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'developer',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev', packages: {} })
  const library = await importLibraryTreeToCas(app.cas, {
    name: 'lib', files: { 'index.mjs': 'export { value } from "./sub.mjs"', 'sub.mjs': 'export const value = "abc"' },
  })
  const lock = await lockEnv({
    format: ENV_MANIFEST_FORMAT,
    packages: { node: 'starter:node', lib: library.ref },
    policy: { env: { CHRONOLOG_JS_MODULES: JSON.stringify({ lib: '/pkg/lib/lib/index.mjs' }) } },
    seeds: {
      '/mnt/test/sub.mjs': 'export const suffix = "🙌"',
      '/mnt/test/main.mjs': `
        import {value} from 'lib'
        import {suffix} from './sub.mjs'
        import {Buffer} from 'node:buffer'
        import {createHash} from 'node:crypto'
        import {cwd} from 'node:process'
        import {fileURLToPath,pathToFileURL} from 'node:url'
        import {readFileSync,writeFileSync} from 'node:fs'
        import path from 'node:path'
        const pathName = path.join(cwd(), 'test', '..', 'a b')
        const file = fileURLToPath(pathToFileURL(pathName))
        writeFileSync(file, Buffer.from(await Promise.resolve(value+suffix)).toString())
        console.log(file, readFileSync(file, 'utf8'), createHash('sha256').update(value).digest('hex').slice(0, 8))
      `,
      '/mnt/test/fail.mjs': 'await Promise.reject(new Error("intentional failure"))',
    },
  }, { cas: app.cas })
  await applyEnv(app, { lock })
  const { result } = await runOnOs(app, { name: 'dev', cmd: 'node test/main.mjs' })
  assert.equal(present(result).exitCode, 0, present(result).stderr)
  assert.equal(present(result).stdout.trim(), '/mnt/a b abc🙌 ba7816bf')
  const failure = await runOnOs(app, { name: 'dev', cmd: 'node test/fail.mjs' })
  assert.ok(failure.result)
  assert.equal(failure.result.exitCode, 1)
  assert.match(failure.result.stderr, /intentional failure/)
})
