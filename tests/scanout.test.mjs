import assert from 'node:assert/strict'
import test from 'node:test'
import { inflateRawSync } from 'node:zlib'
import { readScanout } from '../packages/riscv-core/ts/scanout.mjs'

// Device snapshots emitted by serialize_device_snapshot and serialize_arm64_snapshot.
// Each populated machine has nonempty UART FIFOs, an in-flight 9P request,
// and a selected GPU resource whose pixels differ from the last flushed frame.
// The ARM64 snapshot also has an active GIC interrupt stack.
const fixtures = {
  riscv: {
    frame: 'cw4KC/YLMDBlZGBwYICCBhDBzDAKRoECAwPXQLuBCPAfCgbaHVQA6F5hHGCMC3AyMDAUVVgpZOYVlJaA0khJhZVCfmlJQWkJUf4Eme1AUBErAwMDD8im1MQUhYLUvJTMvHQmiE5wKcXCAGaA2RzUspUQYCLGEIIKmKEmgQLy/dnVnemuyowSICcyMbOwsrFzcHJx8/Dy8QsICgmLiIqJSzBC1cL0gdSuxgFAag9Ag0WCbj5KYGBgkCHCNhhgpoqtRAU00YARDWihyQMA',
    empty: 'cw4KC/YLMDBlZGBwYICCBhDBzDAKRoECAwPXQLuBCPAfCgbaHVQA6F5hHGBMFQAyyIEIdXQwhYkYQwjbwkJ+EUkdFyQwMDDIkGArM1VsJaiApDBhRANaaPIA',
  },
  arm64: {
    frame: 'c3Y0Mwn2CzBkYHBgGAVg0ABjHGBmYGBkHFC3jILBCzguGAy0E0gBHBTq/w8FmDJMYFncOpkZqFO6gMxgpBCsWrVqFbrbFRgYGBQZGBg4GRgYiiqsFDLzCkpLuBgYGEoqrBTyS0sKSkuIch8jMf5kZGVgYOAB2ZSamKJQkJqXkpmXzgTRCS55WBjADDCbmDgjylZCgIkYQwgqYIaaBArI92dXd6a7KjNKgJzIxMzCysbOwcnFzcPLxy8gKCQsIiomLsEIVQvTB1K7GgcAqT0ADRYJuvkogYGBQYYI22CAqKROnYBGBuipXAtNHgA=',
    empty: 'c3Y0Mwn2CzBkYHBgGAVg0ABjHGBmYGBkHFC3jILBCzguGAy0E0gBHBTq/w8FmDJMYFn8uqlRuoDMYKQQrFq1ahVFjmCkimeoYgoTMYYQtoWFgYGBeSBdkMDAwCBDgq3MVLGVoAL0MEFPSlpo8gA=',
  },
}
const unpack = base64 => inflateRawSync(Buffer.from(base64, 'base64'))
const pixels = Uint8Array.from({ length: 24 }, (_, i) => i + 1)

for (const [isa, fixture] of Object.entries(fixtures)) {
  test(`${isa} extracts the flushed BGRA frame and leaves the device snapshot intact`, () => {
    const snapshot = unpack(fixture.frame)
    const wrapped = Buffer.concat([Buffer.from([42]), snapshot, Buffer.from([84])])
    const canonical = wrapped.subarray(1, -1)
    const frame = readScanout(canonical)
    assert.deepEqual(frame, { width: 3, height: 2, sequence: 0x0123456789abcdefn, pixels })
    frame.pixels.fill(0)
    assert.deepEqual(canonical, snapshot)
    assert.deepEqual(readScanout(canonical).pixels, pixels)
  })

  test(`${isa} reports no scanout before the first flush and rejects an interrupted frame`, () => {
    assert.equal(readScanout(unpack(fixture.empty)), null)
    const snapshot = unpack(fixture.frame)
    const start = snapshot.indexOf(pixels)
    assert.ok(start > 24)
    assert.throws(() => readScanout(snapshot.subarray(0, start + pixels.length - 1)), /SCANOUT_TRUNCATED/)

    snapshot.writeUInt32LE(4, start - 24) // Replace the width while keeping the pixel payload intact.
    assert.throws(() => readScanout(snapshot), /SCANOUT_BAD_DIMENSIONS/)
  })
}

test('scanout accepts an uninitialized machine and rejects an unknown snapshot version', () => {
  assert.equal(readScanout(new Uint8Array()), null)
  assert.throws(() => readScanout(Buffer.from('CRVSNP06')), /SCANOUT_BAD_MAGIC/)
})

test('display presents only the latest pending frame, supports rewind, and cancels on close', async t => {
  const {createDisplay} = await import('../packages/riscv-core/ts/display.mjs')
  let draw
  globalThis.requestAnimationFrame = callback => {
    assert.equal(draw, undefined)
    draw = callback
    return 0
  }
  globalThis.cancelAnimationFrame = id => { assert.equal(id, 0); draw = undefined }
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame })
  const rendered = []
  const cpu = {
    createImageData: (width,height) => ({width, height, data: new Uint8ClampedArray(width * height * 4)}),
    putImageData: image => rendered.push([...image.data]),
  }
  const canvas = { getContext: type => type === '2d' ? cpu : null }
  const display = await createDisplay(canvas, {gpu: null})
  assert.equal(display.backend, 'canvas2d')
  assert.equal(display.snapshot(unpack(fixtures.riscv.empty)), null)
  assert.equal(draw, undefined)
  assert.equal(display.snapshot(unpack(fixtures.arm64.frame)), 0x0123456789abcdefn)
  assert.throws(() => display.present({width: 2, height: 2, pixels}), /DISPLAY_INVALID_FRAME/)
  display.present({width: 1, height: 1, pixels: Uint8Array.of(12, 34, 56, 0)})
  draw()
  draw = undefined
  assert.deepEqual(rendered, [[56, 34, 12, 255]])
  display.snapshot(unpack(fixtures.arm64.frame))
  display.destroy()
  assert.equal(draw, undefined)
  assert.throws(() => display.snapshot(unpack(fixtures.arm64.frame)), /DISPLAY_CLOSED/)
})
