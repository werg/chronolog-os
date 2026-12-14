"""mmap for WASI, which has no memory mapping: a read-only map is a copy of the file's bytes.

Enough for code that maps a file only to read it (pip's vendored cachecontrol and rich import
mmap at module level). A writable map raises OSError(ENOTSUP).
"""
import errno
import os

ACCESS_DEFAULT = 0
ACCESS_READ = 1
ACCESS_WRITE = 2
ACCESS_COPY = 3
PAGESIZE = ALLOCATIONGRANULARITY = 65536
MAP_SHARED = 1
MAP_PRIVATE = 2
PROT_READ = 1
PROT_WRITE = 2
error = OSError


class mmap(bytes):
    def __new__(cls, fileno, length, *args, access=ACCESS_DEFAULT, offset=0, **kwargs):
        prot = kwargs.get('prot', args[1] if len(args) > 1 else PROT_READ | PROT_WRITE)
        if access != ACCESS_READ and (access != ACCESS_DEFAULT or prot & PROT_WRITE):
            raise OSError(errno.ENOTSUP, 'WASI has no memory mapping; only read-only maps (ACCESS_READ) are copies')
        size = os.fstat(fileno).st_size - offset
        if length:
            size = min(size, length)
        parts, at = [], offset
        while at < offset + size:
            part = os.pread(fileno, offset + size - at, at)
            if not part:
                break
            parts.append(part)
            at += len(part)
        return super().__new__(cls, b''.join(parts))

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    @property
    def closed(self):
        return False

    def size(self):
        return len(self)
