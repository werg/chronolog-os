"""zlib for an interpreter built without it, in pure Python.

An interpreter that has the C module never imports this file: built-in modules are found
first. Decompression is complete (raw deflate, zlib and gzip streams, per RFC 1950-1952).
Compression writes stored deflate blocks: valid streams that any reader inflates, without
size reduction. Inflate costs roughly a few thousand instructions per output byte, which suits
wheels and HTTP bodies of a few megabytes at most.
"""
from binascii import crc32 as _crc32

MAX_WBITS = 15
DEFLATED = 8
DEF_MEM_LEVEL = 8
DEF_BUF_SIZE = 16384
Z_NO_COMPRESSION = 0
Z_BEST_SPEED = 1
Z_BEST_COMPRESSION = 9
Z_DEFAULT_COMPRESSION = -1
Z_DEFAULT_STRATEGY = 0
Z_FILTERED = 1
Z_HUFFMAN_ONLY = 2
Z_RLE = 3
Z_FIXED = 4
Z_NO_FLUSH = 0
Z_PARTIAL_FLUSH = 1
Z_SYNC_FLUSH = 2
Z_FULL_FLUSH = 3
Z_FINISH = 4
Z_BLOCK = 5
Z_TREES = 6
ZLIB_VERSION = '1.3.1-chronolog-python'
ZLIB_RUNTIME_VERSION = ZLIB_VERSION


class error(Exception):
    pass


def crc32(data, value=0):
    return _crc32(data, value)


def adler32(data, value=1):
    a, b = value & 0xFFFF, (value >> 16) & 0xFFFF
    for i in range(0, len(data), 5552):
        for byte in data[i:i + 5552]:
            a += byte
            b += a
        a %= 65521
        b %= 65521
    return (b << 16) | a


class _Incomplete(Exception):
    pass


_LENGTH_BASE = (3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258)
_LENGTH_EXTRA = (0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0)
_DIST_BASE = (1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073,
              4097, 6145, 8193, 12289, 16385, 24577)
_DIST_EXTRA = (0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13)
_CL_ORDER = (16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15)


def _table(lengths):
    """A canonical Huffman decoding table: {(length, code): symbol} and the longest length."""
    count = [0] * 16
    for n in lengths:
        count[n] += 1
    count[0] = 0
    code, nxt = 0, [0] * 16
    for bits in range(1, 16):
        code = (code + count[bits - 1]) << 1
        nxt[bits] = code
    table = {}
    for symbol, n in enumerate(lengths):
        if n:
            table[(n, nxt[n])] = symbol
            nxt[n] += 1
    return table


_FIXED_LIT = _table([8] * 144 + [9] * 112 + [7] * 24 + [8] * 8)
_FIXED_DIST = _table([5] * 30)


class _Bits:
    __slots__ = ('data', 'pos', 'bit')

    def __init__(self, data, pos):
        self.data, self.pos, self.bit = data, pos, 0

    def get(self, n):
        value = 0
        for i in range(n):
            if self.pos >= len(self.data):
                raise _Incomplete
            value |= ((self.data[self.pos] >> self.bit) & 1) << i
            self.bit += 1
            if self.bit == 8:
                self.bit = 0
                self.pos += 1
        return value

    def symbol(self, table):
        code = length = 0
        while length < 16:
            if self.pos >= len(self.data):
                raise _Incomplete
            code = (code << 1) | ((self.data[self.pos] >> self.bit) & 1)
            self.bit += 1
            if self.bit == 8:
                self.bit = 0
                self.pos += 1
            length += 1
            symbol = table.get((length, code))
            if symbol is not None:
                return symbol
        raise error('invalid code in deflate stream')

    def align(self):
        if self.bit:
            self.bit = 0
            self.pos += 1


def _inflate(data, pos):
    """Inflate one raw deflate stream starting at data[pos]: (output, position after it)."""
    bits = _Bits(data, pos)
    out = bytearray()
    final = 0
    while not final:
        final = bits.get(1)
        kind = bits.get(2)
        if kind == 0:
            bits.align()
            if bits.pos + 4 > len(data):
                raise _Incomplete
            size = data[bits.pos] | (data[bits.pos + 1] << 8)
            if size ^ (data[bits.pos + 2] | (data[bits.pos + 3] << 8)) != 0xFFFF:
                raise error('invalid stored block lengths')
            start = bits.pos + 4
            if start + size > len(data):
                raise _Incomplete
            out += data[start:start + size]
            bits.pos = start + size
            continue
        if kind == 1:
            lit, dist = _FIXED_LIT, _FIXED_DIST
        elif kind == 2:
            hlit, hdist, hclen = bits.get(5) + 257, bits.get(5) + 1, bits.get(4) + 4
            cl = [0] * 19
            for i in range(hclen):
                cl[_CL_ORDER[i]] = bits.get(3)
            cl_table = _table(cl)
            lengths = []
            while len(lengths) < hlit + hdist:
                sym = bits.symbol(cl_table)
                if sym < 16:
                    lengths.append(sym)
                elif sym == 16:
                    if not lengths:
                        raise error('invalid bit length repeat')
                    lengths += [lengths[-1]] * (3 + bits.get(2))
                elif sym == 17:
                    lengths += [0] * (3 + bits.get(3))
                else:
                    lengths += [0] * (11 + bits.get(7))
            lit, dist = _table(lengths[:hlit]), _table(lengths[hlit:hlit + hdist])
        else:
            raise error('invalid block type')
        while True:
            sym = bits.symbol(lit)
            if sym < 256:
                out.append(sym)
            elif sym == 256:
                break
            else:
                sym -= 257
                if sym >= 29:
                    raise error('invalid literal/length code')
                length = _LENGTH_BASE[sym] + bits.get(_LENGTH_EXTRA[sym])
                d = bits.symbol(dist)
                if d >= 30:
                    raise error('invalid distance code')
                distance = _DIST_BASE[d] + bits.get(_DIST_EXTRA[d])
                if distance > len(out):
                    raise error('invalid distance too far back')
                start = len(out) - distance
                if distance >= length:
                    out += out[start:start + length]
                else:
                    for i in range(length):
                        out.append(out[start + i])
    bits.align()
    return bytes(out), bits.pos


def _unwrap(data, wbits):
    """Inflate a whole stream in the format wbits names: (output, unused bytes after it)."""
    if wbits < 0:
        out, end = _inflate(data, 0)
        return out, data[end:]
    if wbits > 31:  # 32 + n: detect zlib or gzip
        wbits = 31 if data[:2] == b'\x1f\x8b' else 15
    if wbits > 15:
        if len(data) < 10:
            raise _Incomplete
        if data[:3] != b'\x1f\x8b\x08':
            raise error('incorrect header check')
        flags, pos = data[3], 10
        if flags & 4:
            if len(data) < pos + 2:
                raise _Incomplete
            pos += 2 + (data[pos] | (data[pos + 1] << 8))
        for flag in (8, 16):
            if flags & flag:
                end = data.find(b'\x00', pos)
                if end < 0:
                    raise _Incomplete
                pos = end + 1
        if flags & 2:
            pos += 2
        out, end = _inflate(data, pos)
        if len(data) < end + 8:
            raise _Incomplete
        if int.from_bytes(data[end:end + 4], 'little') != crc32(out):
            raise error('incorrect data check')
        return out, data[end + 8:]
    if len(data) < 2:
        raise _Incomplete
    if (data[0] * 256 + data[1]) % 31 or data[0] & 15 != 8:
        raise error('incorrect header check')
    if data[1] & 32:
        raise error('need dictionary')
    out, end = _inflate(data, 2)
    if len(data) < end + 4:
        raise _Incomplete
    if int.from_bytes(data[end:end + 4], 'big') != adler32(out):
        raise error('incorrect data check')
    return out, data[end + 4:]


def decompress(data, /, wbits=MAX_WBITS, bufsize=DEF_BUF_SIZE):
    try:
        out, _ = _unwrap(bytes(data), wbits)
    except _Incomplete:
        raise error('incomplete or truncated stream') from None
    return out


class _Decompress:
    """Buffers its input and inflates it once whole; output is returned in max_length pieces."""

    def __init__(self, wbits):
        self._wbits, self._input, self._tried = wbits, bytearray(), 0
        self._pending = b''
        self.eof = False
        self.unused_data = b''
        self.unconsumed_tail = b''

    def _try(self):
        try:
            out, rest = _unwrap(bytes(self._input), self._wbits)
        except _Incomplete:
            self._tried = len(self._input)
            return
        self._pending, self.unused_data, self.eof = out, bytes(rest), True
        self._input = bytearray()

    def decompress(self, data, /, max_length=0):
        if self.eof:
            self.unused_data += bytes(data)
        else:
            self._input += data
            # Retry only when the input has doubled since the last incomplete attempt.
            if len(self._input) >= 2 * self._tried:
                self._try()
        if max_length and len(self._pending) > max_length:
            out, self._pending = self._pending[:max_length], self._pending[max_length:]
            return out
        out, self._pending = self._pending, b''
        return out

    def flush(self, length=DEF_BUF_SIZE, /):
        if not self.eof and self._input:
            self._try()
            if not self.eof:
                raise error('incomplete or truncated stream')
        out, self._pending = self._pending, b''
        return out

    def copy(self):
        other = _Decompress(self._wbits)
        other._input, other._tried, other._pending = bytearray(self._input), self._tried, self._pending
        other.eof, other.unused_data = self.eof, self.unused_data
        return other


def decompressobj(wbits=MAX_WBITS, zdict=b''):
    if zdict:
        raise error('preset dictionaries are not supported')
    return _Decompress(wbits)


def _stored(data):
    out = bytearray()
    for i in range(0, max(len(data), 1), 65535):
        chunk = data[i:i + 65535]
        last = i + 65535 >= len(data)
        out += bytes((1 if last else 0,)) + len(chunk).to_bytes(2, 'little') + (len(chunk) ^ 0xFFFF).to_bytes(2, 'little') + chunk
    return bytes(out)


def _wrap(data, wbits):
    if wbits < 0:
        return _stored(data)
    if wbits > 15:
        return b'\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff' + _stored(data) + crc32(data).to_bytes(4, 'little') + (len(data) & 0xFFFFFFFF).to_bytes(4, 'little')
    return b'\x78\x01' + _stored(data) + adler32(data).to_bytes(4, 'big')


def compress(data, /, level=Z_DEFAULT_COMPRESSION, wbits=MAX_WBITS):
    return _wrap(bytes(data), wbits)


class _Compress:
    def __init__(self, wbits):
        self._wbits, self._data = wbits, bytearray()

    def compress(self, data, /):
        self._data += data
        return b''

    def flush(self, mode=Z_FINISH, /):
        if mode == Z_NO_FLUSH:
            return b''
        out, self._data = _wrap(bytes(self._data), self._wbits), bytearray()
        return out

    def copy(self):
        other = _Compress(self._wbits)
        other._data = bytearray(self._data)
        return other


def compressobj(level=Z_DEFAULT_COMPRESSION, method=DEFLATED, wbits=MAX_WBITS, memLevel=DEF_MEM_LEVEL,
                strategy=Z_DEFAULT_STRATEGY, zdict=None):
    return _Compress(wbits)
