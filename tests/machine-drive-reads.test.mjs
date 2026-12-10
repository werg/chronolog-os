//! Claims about machine commands must remain valid exactly when their observable run can be
//! replayed. Exercise the real pinned VFS in QuickJS, including writes between reads; no Linux
//! image or native executable is needed to test this consensus boundary.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { QuickJsSandbox, seedStandardModules } from '@chronolog/materializer'
import { DEFAULT_RUNTIME_MANIFEST } from '@chronolog/protocol'
import { ContentAddressedStore, MemoryBytesStore, putPackageDag } from '@chronolog/records'

const source = `
import { sha256 } from 'chronolog:crypto';
import { vfsComponent as vfs } from 'chronolog/vfs';
import { Drive, readsHold } from './drive.mjs';
import { NinePServer } from './server.mjs';
import { decodeP9Message, encodeP9Message, P9_TYPE } from './ninep.mjs';
const entry = e => e === null ? null : [e.kind ?? null, e.ino ?? null, e.version ?? null, e.mode ?? null,
  e.size ?? null, e.pageRoot ?? null, e.target ?? null, Math.floor(Number(e.updatedAtMs ?? 0) / 1000)];
function run(state, trace) {
  const drive = new Drive({ vfs, state, digest: sha256, author: 'alice', timeMs: 2000, opId: 'command' });
  const observations = [];
  for (const [kind, ...args] of trace) {
    if (kind === 'apply') observations.push(drive.apply(args[0]));
    else if (kind === 'stat') observations.push(entry(drive.stat(args[0])));
    else if (kind === 'read') observations.push(drive.read(...args));
    else if (kind === 'readdir') observations.push(drive.readdir(args[0]).map(e => [e.path, e.kind, e.ino, e.version]));
    else throw new Error('TRACE_OPERATION:' + kind);
  }
  return { state: drive.state, observations, reads: drive.readSet(), commands: drive.commands };
}
export default {
  derive(p) {
    if (p.ninep) {
      const drive = new Drive({ vfs, state: p.state, digest: sha256, author: 'alice', timeMs: 2000, opId: 'command' });
      const server = new NinePServer({ drive, timeMs: 2000 });
      let tag = 1;
      const call = m => decodeP9Message(server.handleFrame(encodeP9Message({ tag: tag++, ...m })));
      call({ type: P9_TYPE.Tattach, fid: 1 });
      call({ type: P9_TYPE.Twalk, fid: 1, newfid: 2, wnames: ['dir'] });
      // The server codec encodes replies, not every request. Send Linux's actual Tsetattr wire
      // layout (the trailing time fields are zero and valid selects mode only).
      const frame = new Uint8Array(67), dv = new DataView(frame.buffer);
      dv.setUint32(0, 67, true); dv.setUint8(4, P9_TYPE.Tsetattr); dv.setUint16(5, tag++, true);
      dv.setUint32(7, 2, true); dv.setUint32(11, 1, true); dv.setUint32(15, 448, true);
      const chmod = decodeP9Message(server.handleFrame(frame));
      call({ type: P9_TYPE.Twalk, fid: 2, newfid: 3, wnames: ['child'] });
      const read = call({ type: P9_TYPE.Tread, fid: 3, offset: 0n, count: 100 });
      return { reads: drive.readSet(), chmod: chmod.type, read: Array.from(read.data ?? []) };
    }
    if (p.cases) return p.cases.map(c => {
      const first = run(p.state, c.trace);
      const other = run(p.state, c.change).state;
      const second = run(other, c.trace);
      return { valid: readsHold(vfs, other, first.reads, sha256),
        equal: JSON.stringify(first.observations) === JSON.stringify(second.observations) &&
          JSON.stringify(first.commands) === JSON.stringify(second.commands),
        ownValid: readsHold(vfs, p.state, first.reads, sha256) };
    });
    return run(p.state ?? null, p.trace);
  },
  query(state, reads) { return readsHold(vfs, state, reads, sha256); }
};
`

async function harness(t) {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const sandbox = new QuickJsSandbox()
  t.after(() => sandbox.dispose())
  const imports = await seedStandardModules(cas)
  const files = { 'index.mjs': source }
  for (const file of ['drive.mjs', 'bytes.mjs', 'server.mjs', 'ninep.mjs', 'log-port.mjs', 'sql-text.mjs']) {
    files[file] = readFileSync(new URL(`../packages/vm/src/machine-host/${file}`, import.meta.url), 'utf8')
  }
  const pkg = await putPackageDag(cas, { name: 'test/drive', version: '1.0.0', runtime: 'esm-quickjs',
    files, exports: { '.': 'index.mjs' }, builtins: ['chronolog:crypto'] }, 'public')
  const base = { imports: { ...imports, 'test/drive': pkg.ref }, builtins: DEFAULT_RUNTIME_MANIFEST.builtins,
    moduleSpecifier: 'test/drive', exportName: 'default', logId: null, topics: {}, executionState: null,
    publicOnly: true, cas, casPartition: 'public', maxMemoryBytes: 256 * 1024 * 1024, maxFuel: 1_000_000_000 }
  const invoke = async (method, state, payload) => {
    const result = await sandbox.invoke({ ...base, method, state, payload, readOnly: method === 'query' })
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  return { run: (state, trace) => invoke('derive', null, { state, trace }),
    valid: (state, reads) => invoke('query', state, reads),
    ninep: state => invoke('derive', null, { state, ninep: true }),
    cases: (state, cases) => invoke('derive', null, { state, cases }) }
}
const apply = (command, args) => ['apply', { command, arguments: args }]
const write = (path, text, more = {}) => apply('writeFile', { path, text, ...more })
const read = path => ['read', path, 0, 100]
const baseTrace = [apply('mkdir', { path: '/dir' }), write('/dir/child', 'original'),
  apply('mkdir', { path: '/empty' }), write('/unrelated', 'side')]

async function base(h) { return (await h.run(null, baseTrace)).state }

test('drive claim: directory chmod cannot hide a later child read, including the 9P path', async t => {
  const h = await harness(t)
  const state = await base(h)
  const trace = [apply('chmod', { path: '/dir', mode: 0o700 }), read('/dir/child')]
  const first = await h.run(state, trace)
  const changed = (await h.run(state, [write('/dir/child', 'changed')])).state
  assert.equal(await h.valid(state, first.reads), true)
  assert.equal(await h.valid(changed, first.reads), false)
  const wire = await h.ninep(state)
  assert.equal(wire.chmod, 27, 'the real 9P directory chmod succeeded')
  assert.equal(Buffer.from(wire.read).toString(), 'original')
  assert.equal(await h.valid(state, wire.reads), true)
  assert.equal(await h.valid(changed, wire.reads), false)
})

test('drive claim: reads and listings after writes name the original drive', async t => {
  const h = await harness(t)
  const state = await base(h)
  const trace = [write('/dir/new', 'new'), ['readdir', '/dir'], read('/dir/new'),
    apply('move', { from: '/dir', to: '/moved', overwrite: true }), ['readdir', '/moved'],
    read('/moved/child'), apply('chmod', { path: '/moved', mode: 0o700 }), ['stat', '/moved/child']]
  const first = await h.run(state, trace)
  assert.equal(await h.valid(state, first.reads), true, 'own mutations must not invalidate an honest claim')
  assert.deepEqual((await h.run(state, trace)).observations, first.observations)
  const changed = (await h.run(state, [write('/dir/child', 'changed')])).state
  assert.equal(await h.valid(changed, first.reads), false)
  const sibling = (await h.run(state, [write('/unrelated', 'updated')])).state
  assert.equal(await h.valid(sibling, first.reads), true, 'an unrelated existing file is independent')
})

test('drive claim: moved directory destination emptiness and mutation failures are inputs', async t => {
  const h = await harness(t)
  const state = await base(h)
  const trace = [apply('move', { from: '/dir', to: '/empty', overwrite: true }), read('/empty/child')]
  const first = await h.run(state, trace)
  assert.equal(first.observations[0], null)
  const changed = (await h.run(state, [write('/empty/concurrent', 'created')])).state
  assert.equal(await h.valid(changed, first.reads), false)
  assert.equal((await h.run(changed, trace)).observations[0], 'vfs:destination_not_empty')
  const failed = await h.run(changed, trace)
  assert.equal(await h.valid(changed, failed.reads), true)
  assert.equal(await h.valid(state, failed.reads), false)
})

test('drive claim: an allocated inode depends on the allocator only when observed', async t => {
  const h = await harness(t)
  const state = await base(h)
  const changed = (await h.run(state, [write('/elsewhere', 'allocated')])).state
  const writesOnly = await h.run(state, [write('/dir/new', 'new')])
  assert.equal(writesOnly.reads.nextIno, null)
  assert.equal(await h.valid(changed, writesOnly.reads), true, 'writing disjoint paths does not itself observe inode allocation')
  for (const observe of [['stat', '/dir/new'], ['readdir', '/dir']]) {
    const trace = [write('/dir/new', 'new'), observe]
    const first = await h.run(state, trace)
    assert.equal(first.reads.nextIno, state.nextIno)
    assert.equal(await h.valid(state, first.reads), true)
    assert.equal(await h.valid(changed, first.reads), false)
    assert.notDeepEqual(first.observations, (await h.run(changed, trace)).observations)
  }
  const existing = await h.run(state, [write('/dir/new', 'new'), read('/unrelated')])
  assert.equal(existing.reads.nextIno, null, 'reading an older inode keeps the allocator independent')
  assert.equal(await h.valid(changed, existing.reads), true)
})

test('drive claim: implicit parents, no-op mkdir, guards and malformed claims fail safely', async t => {
  const h = await harness(t)
  const state = await base(h)
  const first = await h.run(state, [apply('mkdir', { path: '/dir' }), read('/dir/child')])
  const changed = (await h.run(state, [write('/dir/child', 'different')])).state
  const aliases = await h.run(state, [['stat', 'dir//child'], ['readdir', null], ['stat', null], ['stat', '../invalid']])
  assert.equal(await h.valid(state, aliases.reads), true, 'read dependencies use the VFS normalized paths')
  assert.equal(await h.valid(changed, aliases.reads), false)
  assert.equal(await h.valid(changed, first.reads), false)
  const nested = await h.run(state, [write('/new/deep/file', 'content'), ['readdir', '/new']])
  assert.equal(await h.valid(state, nested.reads), true)
  const obstruction = (await h.run(state, [write('/new', 'not a directory')])).state
  assert.equal(await h.valid(obstruction, nested.reads), false)
  const guarded = await h.run(state, [write('/guarded', 'content', { basedOnReads: { '/dir/child': 1 } })])
  assert.equal(await h.valid(changed, guarded.reads), false)
  for (const bad of [null, {}, { ...first.reads, format: 'old' }, { ...first.reads, entries: [] },
    { ...first.reads, writes: null }, { ...first.reads, nextIno: -1 }, { ...first.reads, context: 'not-a-digest' },
    { ...first.reads, entries: { '/dir': 42 } }, { ...first.reads, listings: { '/': null } }]) {
    assert.equal(await h.valid(state, bad), false)
  }
})

test('drive claim: generated interleaved mutation/read traces agree with independent replay', async t => {
  const h = await harness(t)
  const state = await base(h)
  const writes = [write('/dir/child', 'local'), write('/dir/new', 'local'),
    apply('chmod', { path: '/dir', mode: 0o700 }), apply('mkdir', { path: '/dir' }),
    apply('mkdir', { path: '/dir/sub' }), apply('delete', { path: '/dir/child' }),
    apply('move', { from: '/dir', to: '/empty', overwrite: true }),
    apply('symlink', { path: '/link', target: '/dir/child' }), write('relative/nested', 'new')]
  const observations = [['stat', '/dir'], read('/dir/child'), ['readdir', '/dir'],
    ['stat', '/dir/new'], ['readdir', '/empty'], read('/empty/child'), ['stat', '/relative/nested']]
  const changes = [write('/dir/child', 'concurrent'), write('/dir/new', 'concurrent'),
    apply('chmod', { path: '/dir', mode: 0o711 }), write('/empty/child', 'concurrent'),
    write('/unrelated', 'concurrent'), write('/outside', 'concurrent'), apply('delete', { path: '/dir/child' })]
  let seed = 0x5eed1234
  const pick = list => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return list[seed % list.length] }
  const cases = []
  for (let i = 0; i < 80; i++) {
    const trace = []
    for (let j = 0; j < 5; j++) trace.push(pick(writes), pick(observations))
    cases.push({ trace, change: [pick(changes)] })
  }
  const results = await h.cases(state, cases)
  let reused = 0, stale = 0
  for (const [i, result] of results.entries()) {
    assert.equal(result.ownValid, true, `seed 0x5eed1234, trace ${i}: own reads invalid`)
    if (result.valid) {
      reused++
      assert.equal(result.equal, true, `seed 0x5eed1234, trace ${i}: stale claim accepted ${JSON.stringify(cases[i])}`)
    } else stale++
  }
  assert.ok(reused > 0 && stale > 0, `generated corpus exercised ${reused} valid and ${stale} stale claims`)
})
