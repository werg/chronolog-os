// The machine's 9P view of the drive: each home is its user's under its own modes, so Linux refuses
// a write into someone else's home; everything else stays open to every user.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { Drive } from '../packages/vm/src/machine-host/drive.mjs'
import { decodeP9Message, encodeP9Message, P9_TYPE } from '../packages/vm/src/machine-host/ninep.mjs'
import { bootMachine } from '../packages/vm/src/machine-host/run.mjs'
import { NinePServer, passwdLine, SHARED_GID, userReadsHold } from '../packages/vm/src/machine-host/server.mjs'
import { present } from './present.mjs'

const dir = (path, ino, mode = 0o755) => ({ kind: 'dir', ino, path, mode, version: 1, updatedAtMs: 0 })
const file = (path, ino, mode = 0o644) => ({ kind: 'file', ino, path, mode, version: 1, updatedAtMs: 0, base64: '', size: 0 })
const entries = Object.fromEntries([
  dir('/home', 2), dir('/home/ada', 3), file('/home/ada/notes', 4, 0o600), dir('/home/zed', 5), dir('/shared', 6), file('/shared/f', 7),
].map(e => [e.path, e]))
const vfs = {
  query(s, q) {
    if (q.query === 'stat') return q.path === '/' ? dir('/', 1) : (s.entries[q.path] ?? null)
    throw new Error(`query ${q.query}`)
  },
  reduce() { throw new Error('read only') },
}

test('drive owners: /home/<user> is the user\'s with its own modes; /home and unclaimed homes are root\'s; the rest is open', () => {
  const drive = new Drive({ vfs, state: { entries }, digest: s => createHash('sha256').update(s).digest('hex'), author: 'a', timeMs: 0, opId: 'op' })
  const ada = { principal: 'acct_ada', user: 'ada', uid: 1001 }
  const server = new NinePServer({ drive, timeMs: 0, users: [ada] })
  let tag = 1
  const call = msg => /** @type {any} the test knows which reply it asked for */ (decodeP9Message(server.handleFrame(encodeP9Message({ tag: tag++, ...msg }))))
  call({ type: P9_TYPE.Tversion, msize: 65536, version: '9P2000.L' })
  call({ type: P9_TYPE.Tattach, fid: 1, uname: 'root', aname: '', nUname: 0 })
  const attr = path => {
    const fid = tag + 100
    const walked = call({ type: P9_TYPE.Twalk, fid: 1, newfid: fid, wnames: path.split('/').filter(Boolean) })
    assert.equal(walked.type, P9_TYPE.Rwalk, path)
    const a = call({ type: P9_TYPE.Tgetattr, fid })
    return { uid: a.uid, gid: a.gid, perm: a.mode & 0o7777 }
  }
  assert.deepEqual(attr('/home'), { uid: 0, gid: 0, perm: 0o755 })
  assert.deepEqual(attr('/home/ada'), { uid: 1001, gid: SHARED_GID, perm: 0o755 })
  assert.deepEqual(attr('/home/ada/notes'), { uid: 1001, gid: SHARED_GID, perm: 0o600 })
  assert.deepEqual(attr('/home/zed'), { uid: 0, gid: 0, perm: 0o755 })
  assert.deepEqual(attr('/shared'), { uid: 0, gid: 0, perm: 0o777 })
  assert.deepEqual(attr('/shared/f'), { uid: 0, gid: 0, perm: 0o666 })
  assert.deepEqual(server.users.reads, { names: { ada: passwdLine(ada), zed: null }, uids: {} }, 'each home it looked at is a user lookup')
})

test('drive users: the share answers one user at a time, and a run depends only on those it looked up', () => {
  const ada = { principal: 'acct_ada', user: 'ada', uid: 1001 }
  const bob = { principal: 'acct_bob', user: 'bob', uid: 1002 }
  const drive = new Drive({ vfs, state: { entries }, digest: s => s, author: 'a', timeMs: 0, opId: 'op' })
  const server = new NinePServer({ drive, timeMs: 0, users: [ada, bob] })
  let tag = 1
  const call = msg => /** @type {any} the test knows which reply it asked for */ (decodeP9Message(server.handleFrame(encodeP9Message({ tag: tag++, ...msg }))))
  call({ type: P9_TYPE.Tversion, msize: 65536, version: '9P2000.L' })
  call({ type: P9_TYPE.Tattach, fid: 1, uname: 'root', aname: '', nUname: 0 })
  const read = path => {
    const fid = tag + 100
    const walked = call({ type: P9_TYPE.Twalk, fid: 1, newfid: fid, wnames: path.split('/').filter(Boolean) })
    if (walked.type !== P9_TYPE.Rwalk || walked.qids.length !== path.split('/').filter(Boolean).length) return null
    call({ type: P9_TYPE.Tlopen, fid, flags: 0 })
    const r = call({ type: P9_TYPE.Tread, fid, offset: 0n, count: 4096 })
    call({ type: P9_TYPE.Tclunk, fid })
    return Buffer.from(r.data).toString()
  }
  // What `chronolog nscd` answers: the user, never the account behind it (an empty GECOS field)
  const answer = present(read('/chronolog/users/uid/1002'))
  assert.doesNotMatch(answer, /acct_bob|chronolog=/u, 'no user can read another user\'s account id')
  assert.equal(answer, 'bob:x:1002:1000::/home/bob:/bin/bash\n')
  assert.equal(read('/chronolog/users/name/carol'), null)
  assert.deepEqual(server.users.reads, { names: { carol: null }, uids: { 1002: passwdLine(bob) } })
  // Valid while those lookups give the same: a new user nobody looked up changes nothing
  const carol = { principal: 'acct_carol', user: 'carol', uid: 1003 }
  assert.equal(userReadsHold([ada, bob], server.users.reads), true)
  assert.equal(userReadsHold([bob], server.users.reads), true, 'ada was never looked up')
  assert.equal(userReadsHold([ada, bob, { ...carol, uid: 1004 }], server.users.reads), false, 'carol now exists')
  assert.equal(userReadsHold([ada], server.users.reads), false, 'uid 1002 is gone')
  assert.equal(userReadsHold([ada], undefined), true, 'a run that recorded no lookups')
})

test('a refused boot still says which users it looked up, so its claim holds on another replica', () => {
  const drive = new Drive({ vfs, state: { entries }, digest: s => s, author: 'a', timeMs: 0, opId: 'op' })
  const users = [{ principal: 'acct_ada', user: 'ada', uid: 1001 }]
  const step = kind => ({ kind, cycles: 0, mtime: 0 })
  const booting = kinds => ({ step: () => step(kinds.shift() ?? 'budget'), uart: () => new Uint8Array(0), vsockPush() {}, vsockDrain: () => [], read9p: () => new Uint8Array(0), complete9p() {} })
  for (const [kinds, maxCycles, rejected] of /** @type {[string[], number, string][]} */ ([[['budget', 'halted'], 10, 'boot_halted'], [['budget'], 0, 'boot_out_of_fuel']])) {
    const out = bootMachine({ machine: /** @type {any} a machine that only steps */ (booting(kinds)), drive, users, timeMs: 0, maxCycles })
    assert.equal(out.rejected, rejected)
    assert.deepEqual(out.users, { names: {}, uids: {} })
    assert.equal(userReadsHold(users, out.users), true)
  }
})

test('control files: one fid carries a request and its answer, which starts where its first read starts', async () => {
  const { LogPort } = await import('../packages/vm/src/machine-host/log-port.mjs')
  const drive = new Drive({ vfs, state: { entries }, digest: s => s, author: 'a', timeMs: 0, opId: 'op' })
  const log = new LogPort({ query: () => ({ answered: true }), writes: [], digest: s => s })
  const server = new NinePServer({ drive, timeMs: 0, log })
  let tag = 1
  const call = msg => /** @type {any} the test knows which reply it asked for */ (decodeP9Message(server.handleFrame(encodeP9Message({ tag: tag++, ...msg }))))
  call({ type: P9_TYPE.Tversion, msize: 65536, version: '9P2000.L' })
  call({ type: P9_TYPE.Tattach, fid: 1, uname: 'root', aname: '', nUname: 0 })
  assert.equal(call({ type: P9_TYPE.Twalk, fid: 1, newfid: 2, wnames: ['chronolog', 'log', 'query'] }).type, P9_TYPE.Rwalk)
  call({ type: P9_TYPE.Tlopen, fid: 2, flags: 2 })
  const request = Buffer.from('{"topic":"vfs","query":{"query":"x"}}')
  call({ type: P9_TYPE.Twrite, fid: 2, offset: 0n, data: request })
  // The reader is the writer's fd: it reads on from the end of what it wrote
  const at = BigInt(request.byteLength)
  const first = Buffer.from(call({ type: P9_TYPE.Tread, fid: 2, offset: at, count: 5 }).data).toString()
  const rest = Buffer.from(call({ type: P9_TYPE.Tread, fid: 2, offset: at + 5n, count: 4096 }).data).toString()
  assert.deepEqual(JSON.parse(first + rest), { ok: true, value: { answered: true } })
  assert.equal(call({ type: P9_TYPE.Tread, fid: 2, offset: at + BigInt((first + rest).length), count: 4096 }).data.byteLength, 0, 'then the end')
})
