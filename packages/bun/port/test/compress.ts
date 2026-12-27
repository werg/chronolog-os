// What Bun's compressors make: the same bytes as in Bun 1.5.0 for Linux, and what they were made of comes back.
// `bun compress.ts`; with `list` it prints each case, to compare two programs line by line.
import zlib from 'node:zlib'

type Packed = Uint8Array<ArrayBuffer>
/** What this file uses of Bun's own global. */
declare const Bun: {
  gzipSync(from: Uint8Array, options: { level: number, library: string }): Packed; gunzipSync(from: Uint8Array): Packed
  zstdCompressSync(from: Uint8Array, options: { level: number }): Packed; zstdDecompressSync(from: Uint8Array): Packed
  hash(of: Uint8Array | string): bigint
}
const NATIVE = '8c42e8ed2cfa8a96'
let seed = 7
const random = (): number => (seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0) >>> 0
const bytes = (length: number, of: (i: number) => number): Uint8Array => Uint8Array.from({ length }, (_, i) => of(i))
const words = Array.from({ length: 700 }, () => Array.from({ length: 2 + random() % 8 }, () => 'etaoinshrdlucmfwypé'[random() % 19]).join(''))
const prose = Array.from({ length: 30_000 }, (_, i) => words[Math.min(random() % 700, random() % 700)] + (i % 11 ? ' ' : i % 3 ? ', ' : '.\n')).join('')
const text = new TextEncoder().encode(prose)
const inputs: Record<string, Uint8Array> = {
  'text 1000': text.subarray(0, 1000),
  'text 20000': text.subarray(0, 20_000),
  'text 150000': text.subarray(0, 150_000),
  records: new TextEncoder().encode(Array.from({ length: 4000 }, (_, i) => `{"id":${i},"name":"user ${random() % 500}","ok":${random() % 2 === 0}}`).join('\n')),
  numbers: new Uint8Array(Int32Array.from({ length: 20_000 }, (_, i) => i * 3 + random() % 4).buffer),
  zeros: new Uint8Array(100_000),
  noise: bytes(40_000, () => random() >>> 9),
  empty: new Uint8Array(0),
}
type Codec = [name: string, pack: (from: Uint8Array) => Uint8Array, unpack: (from: Uint8Array) => Uint8Array]
const quality = zlib.constants.BROTLI_PARAM_QUALITY
const codecs: Codec[] = [
  ...[0, 1, 2, 3, 4, 5, 9].map((level): Codec => [`brotli ${level}`, from => zlib.brotliCompressSync(from, { params: { [quality]: level } }), from => zlib.brotliDecompressSync(from)]),
  ...[1, 6, 9].map((level): Codec => [`node gzip ${level}`, from => zlib.gzipSync(from, { level }), from => zlib.gunzipSync(from)]),
  ...[1, 6, 9, 10, 12].map((level): Codec => [`gzip ${level}`, from => Bun.gzipSync(from, { level, library: 'libdeflate' }), from => Bun.gunzipSync(from)]),
  ...[1, 2, 3, 4, 5, 8, 12, 19].map((level): Codec => [`zstd ${level}`, from => Bun.zstdCompressSync(from, { level }), from => Bun.zstdDecompressSync(from)]),
]
const said: string[] = []
let lost = 0
for (const [input, from] of Object.entries(inputs)) for (const [codec, pack, unpack] of codecs) {
  const packed = pack(from)
  let back = 'read back'
  try { if (Buffer.compare(unpack(packed), from)) back = 'READS BACK WRONG' } catch (error) { back = `UNREADABLE ${error}` }
  if (back !== 'read back') lost++
  said.push(`${input}, ${codec}: ${packed.length} bytes ${Bun.hash(packed).toString(16)}, ${back}`)
}
if (process.argv[2] === 'list') console.log(said.join('\n'))
const all = Bun.hash(said.join('\n')).toString(16)
console.log(`${said.length} cases, ${lost} lost, ${all === NATIVE ? 'the same bytes as native Bun' : `not the bytes of native Bun: ${all}`}`)
process.exit(lost || all !== NATIVE ? 1 : 0)
