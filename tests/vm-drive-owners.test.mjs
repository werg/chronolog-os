// The machine's 9P view of the drive: each home is its user's under its own modes, so Linux refuses
// a write into someone else's home; everything else stays open to every user.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { Drive } from '../packages/vm/src/machine-host/drive.mjs'
import { decodeP9Message, encodeP9Message, P9_TYPE } from '../packages/vm/src/machine-host/ninep.mjs'
import { NinePServer, SHARED_GID } from '../packages/vm/src/machine-host/server.mjs'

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
  const server = new NinePServer({ drive, timeMs: 0, homes: new Map([['ada', 1001]]) })
  let tag = 1
  const call = msg => decodeP9Message(server.handleFrame(encodeP9Message({ tag: tag++, ...msg })))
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
})
