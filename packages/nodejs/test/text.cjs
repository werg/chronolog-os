// Text between JavaScript and native code: every length around the eight characters that are taken at a time, each kind of character at each
// place, wrong UTF-8, half pairs, and buffers that end within a character. What it expects is worked out here, one character after the other.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')

const encode = text => {
  const out = []
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i)
    const next = text.charCodeAt(i + 1)
    if (c >= 0xd800 && c < 0xe000) c = c < 0xdc00 && next >= 0xdc00 && next < 0xe000 ? (i++, 0x10000 + ((c - 0xd800) << 10) + next - 0xdc00) : 0xfffd
    if (c < 0x80) out.push([c])
    else if (c < 0x800) out.push([0xc0 | c >> 6, 0x80 | c & 63])
    else if (c < 0x10000) out.push([0xe0 | c >> 12, 0x80 | c >> 6 & 63, 0x80 | c & 63])
    else out.push([0xf0 | c >> 18, 0x80 | c >> 12 & 63, 0x80 | c >> 6 & 63, 0x80 | c & 63])
  }
  return out
}
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'text-')), 'text'), encoder = new TextEncoder()
let texts = 0
const check = text => {
  const characters = encode(text), bytes = characters.flat(), whole = Buffer.from(bytes), plain = text.toWellFormed()
  texts++
  assert.equal(Buffer.byteLength(text), bytes.length)
  assert.deepEqual([...Buffer.from(text)], bytes)
  assert.deepEqual([...encoder.encode(text)], bytes)
  assert.equal(whole.toString(), plain)
  assert.deepEqual([...Buffer.from(text, 'latin1')], [...text].flatMap(c => c.split('')).map(c => c.charCodeAt(0) & 255))
  assert.equal(Buffer.from(text, 'utf16le').toString('utf16le'), text)
  // A buffer that ends within a character has the whole ones before it
  for (const room of new Set([0, 1, 7, 8, 9, bytes.length - 1, bytes.length - 2, bytes.length - 3])) {
    if (room < 0) continue
    const target = Buffer.alloc(room, 0xee)
    let fits = 0
    for (const c of characters) { if (fits + c.length > room) break; fits += c.length }
    assert.equal(target.write(text), fits)
    assert.deepEqual([...target], [...bytes.slice(0, fits), ...Array(room - fits).fill(0xee)])
  }
  fs.writeFileSync(file, text)
  assert.ok(fs.readFileSync(file).equals(whole))
  assert.equal(fs.readFileSync(file, 'utf8'), plain)
}
const kinds = ['é', '\x80', 'ÿ', 'Ā', 'ł', '–', '\uffff', '😀', '\u{10ffff}', '\ud83d', '\udc00']
for (let length = 0; length <= 20; length++) {
  check('abcdefghijklmnopqrst'.slice(0, length))
  for (const kind of length % 4 === 0 || length > 14 ? kinds : kinds.slice(0, 6)) for (const at of new Set([0, 1, 7, 8, length - 1, length])) if (at >= 0 && at <= length) check('x'.repeat(at) + kind + 'y'.repeat(length - at))
}
check('Größe – 日本語のテキスト, naïve café 😀 '.repeat(3000))
check((['a', 'b'].join('é') + 'x').repeat(5) + ['rope', 'of', 'parts'].reduce((a, b) => a + b.repeat(200) + 'ü', ''))

// Wrong UTF-8: U+FFFD for each longest part that could have begun a character
for (const [bytes, text] of [
  [[0x80], '\ufffd'], [[0xc0, 0xaf], '\ufffd\ufffd'], [[0xc3], '\ufffd'], [[0xe2, 0x82], '\ufffd'], [[0xe2, 0x82, 0x41], '\ufffdA'], [[0xe0, 0x80, 0x80], '\ufffd\ufffd\ufffd'],
  [[0xed, 0xa0, 0x80], '\ufffd\ufffd\ufffd'], [[0xf0, 0x9f, 0x98], '\ufffd'], [[0xf0, 0x80, 0x80, 0x80], '\ufffd\ufffd\ufffd\ufffd'], [[0xf4, 0x90, 0x80, 0x80], '\ufffd\ufffd\ufffd\ufffd'], [[0xff, 0xfe], '\ufffd\ufffd'],
]) for (const before of [0, 1, 7, 8, 9, 17]) {
  assert.equal(Buffer.concat([Buffer.alloc(before, 'q'), Buffer.from(bytes), Buffer.from('abcdefghij')]).toString(), 'q'.repeat(before) + text + 'abcdefghij')
  assert.equal(Buffer.concat([Buffer.alloc(before, 'q'), Buffer.from(bytes)]).toString(), 'q'.repeat(before) + text.replace(/A$/, 'A'))
}
fs.rmSync(path.dirname(file), { recursive: true })
console.log(`text ok: ${texts}`)
