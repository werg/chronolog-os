// SPDX-License-Identifier: MIT

// Hand-encoded so the fixture uses standardized try_table, independent of WAT tools.
export function wasmEhGuest({ exportTag = false, uncaught = false } = {}) {
  const section = (id: number, payload: number[]) => [id, payload.length, ...payload]
  const string = (value: string) => [value.length, ...Buffer.from(value)]
  const recursiveThrow = [
    0, // locals
    0x20, 0, 0x45, 0x04, 0x40, // if the counter is zero
    0x08, 0, 0x0b,             // throw tag 0
    0x20, 0, 0x41, 1, 0x6b, 0x10, 1, // recurse with counter - 1
    0x0b,
  ]
  const call = [0x41, 4, 0x10, 1]
  const start = [
    0,
    ...(uncaught ? call : [
      0x02, 0x40,                         // block
      0x1f, 0x40, 1, 0, 0, 0,             // try_table (catch tag 0 -> block)
      ...call, 0x0b, 0x00, 0x0b,           // require the catch to run
      0x41, 1, 0x41, 0, 0x41, 1, 0x41, 8, 0x10, 0, 0x1a, // fd_write
    ]),
    0x0b,
  ]
  return Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [3, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0, 0x60, 0, 0]),
    ...section(2, [1, ...string('wasi_snapshot_preview1'), ...string('fd_write'), 0, 0]),
    ...section(3, [2, 1, 2]),
    ...section(5, [1, 0, 1]),
    ...section(13, [1, 0, 2]),
    ...section(7, [exportTag ? 3 : 2, ...string('memory'), 2, 0, ...string('_start'), 0, 2,
      ...(exportTag ? [...string('exception'), 4, 0] : [])]),
    ...section(10, [2, recursiveThrow.length, ...recursiveThrow, start.length, ...start]),
    ...section(11, [1, 0, 0x41, 0, 0x0b, 15, 12, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 69, 72, 10]),
  )
}
