"""The semaphores of multiprocessing, on pipes: a pipe holds a byte for each time it can still be taken.

CPython has them in C on named POSIX semaphores. Processes that share no memory cannot share one of those; the
descriptors of a pipe go to a fork or to a program that is started, and the runtime wakes whoever waits at it.
"""
import errno
import os
import select
import struct
import time
from fcntl import ioctl
from termios import FIONREAD
from threading import get_ident

RECURSIVE_MUTEX, SEMAPHORE = 0, 1
flags = {'HAVE_SEM_OPEN': 1, 'HAVE_SEM_TIMEDWAIT': 1}


def sem_unlink(name):
    raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), name)


class SemLock:
    # As many as fit in a pipe, and no fewer than POSIX asks for
    SEM_VALUE_MAX = 32767

    def __init__(self, kind, value, maxvalue, name, unlink):
        if kind not in (RECURSIVE_MUTEX, SEMAPHORE):
            raise ValueError('unrecognized kind')
        if not 0 <= value <= self.SEM_VALUE_MAX:
            raise OSError(errno.EINVAL, os.strerror(errno.EINVAL))
        self.kind, self.maxvalue, self.name = kind, maxvalue, None
        self._taken, self._owner = 0, None
        self._take, self._put = os.pipe()
        os.set_blocking(self._take, False)
        if value:
            os.write(self._put, bytes(value))

    def __del__(self):
        for fd in getattr(self, '_take', None), getattr(self, '_put', None):
            if fd is not None:
                os.close(fd)

    @property
    def handle(self):
        """What multiprocessing gives a process that it starts with the start method 'spawn'."""
        from multiprocessing.context import get_spawning_popen
        popen = get_spawning_popen()
        return self._take if popen is None else [popen.duplicate_for_child(fd) for fd in (self._take, self._put)]

    def _is_mine(self):
        return self._taken > 0 and self._owner == get_ident()

    def acquire(self, block=True, timeout=None):
        if self.kind == RECURSIVE_MUTEX and self._is_mine():
            self._taken += 1
            return True
        until = None if timeout is None else time.monotonic() + max(timeout, 0)
        while True:
            try:
                os.read(self._take, 1)
                break
            except BlockingIOError:
                left = None if until is None else until - time.monotonic()
                if not block or left is not None and left <= 0:
                    return False
            poll = select.poll()
            poll.register(self._take, select.POLLIN)
            poll.poll(None if left is None else left * 1000)
        self._taken += 1
        self._owner = get_ident()
        return True

    def release(self):
        if self.kind == RECURSIVE_MUTEX:
            if not self._is_mine():
                raise AssertionError('attempt to release recursive lock not owned by thread')
            if self._taken > 1:
                self._taken -= 1
                return
        elif self._get_value() >= self.maxvalue:
            raise ValueError('semaphore or lock released too many times')
        # First, since another thread may take it at once
        self._taken -= 1
        os.write(self._put, b'\0')

    def __enter__(self):
        return self.acquire()

    def __exit__(self, *exc):
        self.release()

    def _count(self):
        return self._taken

    def _get_value(self):
        return struct.unpack('i', ioctl(self._take, FIONREAD, b'\0' * 4))[0]

    def _is_zero(self):
        return self._get_value() == 0

    def _after_fork(self):
        self._taken = 0

    @classmethod
    def _rebuild(cls, handle, kind, maxvalue, name):
        self = cls.__new__(cls)
        self._take, self._put = handle
        # Whether a read waits is said of a process's own descriptor
        os.set_blocking(self._take, False)
        self.kind, self.maxvalue, self.name = kind, maxvalue, name
        self._taken, self._owner = 0, None
        return self
