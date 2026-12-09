//! A guest's side of the 9P bridge without booting Linux: open control files, run JSON requests.

import assert from 'node:assert/strict'
import { decodeUtf8, utf8 } from '../packages/os-runtime/src/bytes.mjs'
import { decodeP9Message, encodeP9Message, P9_TYPE } from '../packages/virtio-9p/src/protocol.mjs'

export async function call9p(bridge, msg) {
  return decodeP9Message(await bridge.handleFrame(encodeP9Message(msg)))
}

export async function guest9p(bridge) {
  let tag = 1
  let nextFid = 100
  await call9p(bridge, { type: P9_TYPE.Tversion, tag: tag++, msize: 65536, version: '9P2000.L' })
  await call9p(bridge, { type: P9_TYPE.Tattach, tag: tag++, fid: 1 })
  const open = async (...wnames) => {
    const fid = nextFid++
    const walked = await call9p(bridge, { type: P9_TYPE.Twalk, tag: tag++, fid: 1, newfid: fid, wnames })
    assert.equal(walked.type, P9_TYPE.Rwalk, `walk ${wnames.join('/')}`)
    await call9p(bridge, { type: P9_TYPE.Tlopen, tag: tag++, fid, flags: 2 })
    return fid
  }
  const write = (fid, offset, data) => call9p(bridge, { type: P9_TYPE.Twrite, tag: tag++, fid, offset: BigInt(offset), data })
  const read = async fid => {
    let out = ''
    for (let offset = 0n; ; ) {
      const r = await call9p(bridge, { type: P9_TYPE.Tread, tag: tag++, fid, offset, count: 8192 })
      assert.equal(r.type, P9_TYPE.Rread)
      if (r.data.byteLength === 0) return out
      out += decodeUtf8(r.data)
      offset += BigInt(r.data.byteLength)
    }
  }
  const clunk = fid => call9p(bridge, { type: P9_TYPE.Tclunk, tag: tag++, fid })
  const rpc = async (path, request) => {
    const fid = await open(...path.split('/'))
    await write(fid, 0, utf8(JSON.stringify(request)))
    const answer = JSON.parse(await read(fid))
    await clunk(fid)
    return answer
  }
  return { open, write, read, clunk, rpc }
}
