"""Named shared memory, which processes that share no memory cannot have: multiprocessing asks for the module, and a
program that opens one hears that there is none.
"""
import errno
import os


def shm_open(path, flags, mode=0o777):
    raise OSError(errno.ENOSYS, os.strerror(errno.ENOSYS), path)


def shm_unlink(path):
    raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), path)
