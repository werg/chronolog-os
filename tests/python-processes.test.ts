// SPDX-License-Identifier: MIT
// What Python programs do with other processes, files they share and deep data, as on Linux.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.ts'
import { createOsTestSession } from './helpers.ts'
import { present } from './present.ts'

const CASES: [string, string, string][] = [
  ['terminate and kill end a child that computes', `
import subprocess, sys
for stop in 'terminate', 'kill':
    p = subprocess.Popen([sys.executable, '-c', 'while True: pass'])
    getattr(p, stop)()
    print(p.wait())`, '-15\n-9\n'],
  ['a timeout ends a wait, and run() ends the child', `
import subprocess, sys
try: subprocess.run([sys.executable, '-c', 'while True: pass'], timeout=1)
except subprocess.TimeoutExpired as e: print('expired', e.timeout)
print(subprocess.run([sys.executable, '-c', 'print(1)'], timeout=60, capture_output=True).stdout)`, "expired 1\nb'1\\n'\n"],
  ['a handler runs in a child that waits', `
import os, signal, subprocess, sys
p = subprocess.Popen([sys.executable, '-c', '''
import signal, sys
signal.signal(signal.SIGTERM, lambda *_: (print("bye", flush=True), sys.exit(3)))
print("up", flush=True)
sys.stdin.read()'''], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
print(p.stdout.readline(), end='')
os.kill(p.pid, signal.SIGTERM)
print(p.stdout.read(), end='')
print(p.wait())`, 'up\nbye\n3\n'],
  ['a conversation with cat, line by line', `
import subprocess
p = subprocess.Popen(['cat'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
for line in 'one', 'two':
    p.stdin.write(line + '\\n'); p.stdin.flush()
    print(p.stdout.readline(), end='')
p.stdin.close()
print(p.wait(), repr(p.stdout.read()))`, "one\ntwo\n0 ''\n"],
  ['a shell writes as it goes, and ends when nobody reads', `
import subprocess
p = subprocess.Popen(['sh', '-c', 'echo first; while :; do echo more; done'], stdout=subprocess.PIPE, text=True)
print(p.stdout.readline(), end='')
p.stdout.close()
print(p.wait())`, 'first\n-13\n'],
  ['raise_signal ends by the signal', `
import subprocess, sys
print(subprocess.run([sys.executable, '-c', 'import signal; signal.raise_signal(15)']).returncode)`, '-15\n'],
  ['exec keeps the PID', `
import os, subprocess, sys
p = subprocess.Popen([sys.executable, '-c', 'import os, sys; os.execv(sys.executable, ["python3", "-c", "import os; print(os.getpid())"])'], stdout=subprocess.PIPE)
print(int(p.communicate()[0]) == p.pid, p.returncode)`, 'True 0\n'],
  ['wait() takes the child that ends first', `
import os, subprocess, sys
slow = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(2); exit(1)'])
fast = subprocess.Popen([sys.executable, '-c', 'exit(2)'])
print([(pid == slow.pid, os.waitstatus_to_exitcode(s)) for pid, s in (os.wait(), os.wait())])`, '[(False, 2), (True, 1)]\n'],
  ['flock keeps another process out until it is given up', `
import fcntl, os, subprocess, sys
f = open('lock', 'w'); fcntl.flock(f, fcntl.LOCK_EX)
again = '''
import fcntl
f = open("lock", "w")
try: fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB); print("got it", flush=True)
except BlockingIOError: print("held", flush=True)'''
subprocess.run([sys.executable, '-c', again])
fcntl.flock(f, fcntl.LOCK_UN)
subprocess.run([sys.executable, '-c', again])
fcntl.lockf(f, fcntl.LOCK_EX)
subprocess.run([sys.executable, '-c', again])`, 'held\ngot it\nheld\n'],
  ['two programs that append to one file lose nothing of each other, and a removed file does not come back', `
import os, subprocess, sys
log = open('log', 'a', buffering=1)
log.write('one\\n')
subprocess.run([sys.executable, '-c', 'open("log", "a").write("two\\\\n")'])
log.write('three\\n')
print(open('log').read(), end='')
os.remove('log'); log.write('four\\n')
print(os.path.exists('log'))`, 'one\ntwo\nthree\nFalse\n'],
  ['mmap changes a file, for a child too, and one to read refuses', `
import mmap, subprocess, sys
open('m', 'wb').write(bytes(70000))
f = open('m', 'r+b')
m = mmap.mmap(f.fileno(), 0)
m[69990:69995] = b'later'; m[:5] = b'hello'
subprocess.run([sys.executable, '-c', 'print(open("m", "rb").read(5))'])
m.flush(); print(f.seek(69990), f.read(5), m.find(b'later'))
m.resize(80000); m[79999] = 33; m.close()
data = open('m', 'rb').read(); print(data[69990:69995], data[-1:], len(data))
r = mmap.mmap(f.fileno(), 5, access=mmap.ACCESS_READ)
try: r[0] = 1
except TypeError as e: print(e)
print(r[:], len(mmap.mmap(-1, 1 << 20)))`, "b'hello'\n69990 b'later' 69990\nb'later' b'!' 80000\nmmap can't modify a readonly memory map.\nb'hello' 1048576\n"],
  ['fork copies the program: files, pipes and what it had computed', `
import os
me = os.getpid(); seen = [1]; r, w = os.pipe(); f = open('f', 'w'); f.write('before '); f.flush()
if (child := os.fork()) == 0:
    seen.append(2); seen += [os.getppid() == me, os.getpid() != me]; f.write('child '); f.flush(); os.write(w, repr(seen).encode()); os._exit(7)
_, status = os.waitpid(child, 0)
f.write('parent'); f.close(); print(seen, os.read(r, 99), os.waitstatus_to_exitcode(status), open('f').read())
try: os.waitpid(child, 0)
except ChildProcessError as e: print(e.strerror)`, "[1] b'[1, 2, True, True]' 7 before child parent\nNo child process\n"],
  ['a child runs code of its own before exec, in a session of its own', `
import os, subprocess
def first(): os.setsid(); os.chdir('/tmp'); print('in the child', os.getpid() == os.getsid(0), flush=True)
print(subprocess.run(['sh', '-c', 'pwd; echo > here; exit 3'], preexec_fn=first, stdout=-1, text=True))
print(os.path.exists('/tmp/here'))
p = subprocess.Popen(['sleep', '100'], start_new_session=True); os.killpg(os.getpgid(p.pid), 15); print(p.wait())
def fails(): raise ValueError
try: subprocess.run(['true'], preexec_fn=fails)
except subprocess.SubprocessError as e: print(e)`, `CompletedProcess(args=['sh', '-c', 'pwd; echo > here; exit 3'], returncode=3, stdout='in the child True\\n/tmp\\n')
True
-15
Exception occurred in preexec_fn.
`],
  ['a program that is started has the mask of the one that starts it', `
import os, subprocess, sys
mode = lambda path: oct(os.stat(path).st_mode & 0o777)
os.umask(0o077); open('file', 'w').close(); os.mkdir('dir')
print(subprocess.run(['sh', '-c', 'umask; echo > shell; env | grep -c UMASK'], stdout=-1, text=True).stdout.split())
subprocess.run([sys.executable, '-c', 'open("child", "w")'])
os.umask(0o022); subprocess.run(['sh', '-c', 'echo > usual'])
print([mode(p) for p in ('file', 'dir', 'shell', 'child', 'usual')])`, "['0077', '0']\n['0o600', '0o700', '0o600', '0o600', '0o644']\n"],
  ['a program closes all descriptors and finds its files, as daemons do', `
import os, subprocess
open('kept', 'w').write('found'); here = os.getcwd()
os.closerange(3, 256); print(open('kept').read())
log = os.open('log', os.O_CREAT | os.O_WRONLY); os.dup2(log, 3)
print(open('kept').read(), subprocess.run(['cat', 'kept'], stdout=-1, pass_fds=[3]).stdout, os.listdir(here))`, "found\nfound b'found' ['kept', 'log', 't.py']\n"],
  ['multiprocessing shares work between processes with queues and locks', `
from multiprocessing import BoundedSemaphore, Lock, Pipe, Process, Queue, RLock, current_process
from queue import Empty, Full
def square(todo, done, lock):
    while (n := todo.get()) is not None: done.put((n, n * n))
    with lock: open('log', 'a').write(current_process().name + '\\n')
todo, done, lock = Queue(), Queue(), Lock()
team = [Process(target=square, args=(todo, done, lock)) for _ in range(3)]
for p in team: p.start()
for n in range(20): todo.put(n)
for p in team: todo.put(None)
print(sum(b for _, b in (done.get() for _ in range(20))))
for p in team: p.join()
print([p.exitcode for p in team], len(open('log').readlines()))
print(lock.acquire(), lock.acquire(False), lock.acquire(timeout=0.01)); lock.release()
for wrong in lock.release, RLock().release, BoundedSemaphore(2).release:
    try: wrong()
    except (ValueError, AssertionError) as e: print(e)
small = Queue(1); small.put('x')
try: small.put('y', timeout=0.01)
except Full: print('full', small.get())
try: small.get(timeout=0.01)
except Empty: print('empty')`, '2470\n[0, 0, 0] 3\nTrue False False\nsemaphore or lock released too many times\nattempt to release recursive lock not owned by thread\nsemaphore or lock released too many times\nfull x\nempty\n'],
  ['multiprocessing shares memory between processes: values, arrays, named blocks, barriers and conditions', `
import mmap, os
from multiprocessing import Array, Barrier, Condition, Process, Value
from multiprocessing.shared_memory import ShareableList, SharedMemory
def work(i, total, squares, barrier, name, ready, turn):
    for _ in range(50):
        with total.get_lock(): total.value += 1
    squares[i] = i * i
    barrier.wait()
    block = SharedMemory(name); block.buf[i] += 65 + i; block.close()
    with ready:
        while turn.value != i: ready.wait()
        turn.value += 1; ready.notify_all()
total, squares, barrier, ready, turn = Value('i', 0), Array('d', 4), Barrier(4), Condition(), Value('i', 0)
block, listed = SharedMemory(create=True, size=100), ShareableList([1, 'two', 3.5])
team = [Process(target=work, args=(i, total, squares, barrier, block.name, ready, turn)) for i in range(4)]
for p in team: p.start()
for p in team: p.join()
print([p.exitcode for p in team], total.value, squares[:], bytes(block.buf[:5]), turn.value)
if not os.fork(): listed[1] = 'own'; os._exit(0)
os.wait(); print(list(listed)); listed.shm.close(); listed.shm.unlink()
try: SharedMemory(block.name, create=True, size=1)
except FileExistsError: print('there')
block.close(); block.unlink()
try: SharedMemory(block.name)
except FileNotFoundError: print('gone')
own = mmap.mmap(-1, 10)
if not os.fork(): own[:5] = b'child'; os._exit(0)
os.wait(); print(own[:6])`, "[0, 0, 0, 0] 200 [0.0, 1.0, 4.0, 9.0] b'ABCD\\x00' 4\n[1, 'own', 3.5]\nthere\ngone\nb'child\\x00'\n"],
  ['who reads from a script gets its lines as time goes by', `
import subprocess, time
p, t = subprocess.Popen('for i in 1 2 3; do echo $i; sleep 1; done; time -p sleep 2', shell=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True), time.time()
for line in p.stdout: print(line.strip(), round(time.time() - t))
print(p.stderr.read().split()[:2], round(time.time() - t))`, "1 0\n2 1\n3 2\n['real', '2.00'] 5\n"],
  ['the end of a child is a signal for its parent, and waitpid tells of the child', `
import os, signal, time
ends = []
signal.signal(signal.SIGCHLD, lambda sig, frame: ends.append(os.waitpid(-1, 0)[1]))
if not os.fork(): os._exit(3)
signal.pause()
print([os.waitstatus_to_exitcode(e) for e in ends])
signal.signal(signal.SIGCHLD, lambda sig, frame: ends.append('told'))
if not (child := os.fork()): os._exit(4)
print(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), ends[1:])`, "[3]\n4 ['told']\n"],
  ['a server and its clients in other processes, over TCP and a path, and nobody else', `
import os, socket, stat, sys
def serve(s, n):
    for _ in range(n):
        c, _ = s.accept()
        with c, c.makefile('rwb') as f: f.write(f.readline().upper())
for s in socket.create_server(('', 0)), socket.socket(socket.AF_UNIX):
    if s.family == socket.AF_UNIX: s.bind('/tmp/s.sock'); s.listen()
    at = s.getsockname()
    if s.family == socket.AF_INET: at = 'localhost', at[1]
    for i in range(2):
        if not os.fork():
            c = socket.socket(s.family); c.connect(at); c.sendall(b'from %d\\n' % i); print(c.makefile().read(), end='', flush=True); os._exit(0)
    serve(s, 2)
    for i in range(2): os.wait()
print(stat.S_ISSOCK(os.stat('/tmp/s.sock').st_mode))
for host in 'example.com', '192.0.2.1':
    try: socket.create_connection((host, 80))
    except OSError as e: print(type(e).__name__, e.errno)`, 'FROM 0\nFROM 1\nFROM 0\nFROM 1\nTrue\ngaierror -3\nOSError 40\n'],
  ['a manager keeps data for other processes', `
from multiprocessing import Manager, Pool
def add(it): it[0][it[1]] = it[1] ** 2
with Manager() as m, Pool(2) as pool:
    d = m.dict()
    pool.map(add, [(d, n) for n in range(4)])
    print(sorted(d.items()))`, '[(0, 0), (1, 1), (2, 4), (3, 9)]\n'],
  ['processes that start as new programs share queues, locks, memory and pools', `
import multiprocessing as mp
from concurrent.futures import ProcessPoolExecutor
from multiprocessing.shared_memory import SharedMemory
def square(n): return n * n
def add(name, lock, value, queue, n):
    block = SharedMemory(name)
    with lock: block.buf[0] += n; value.value += n
    block.close(); queue.put(n)
if __name__ == '__main__':
    c = mp.get_context('spawn')
    block, lock, value, queue = SharedMemory(create=True, size=8), c.Lock(), c.Value('i', 5), c.Queue()
    ps = [c.Process(target=add, args=(block.name, lock, value, queue, n)) for n in (1, 2)]
    for p in ps: p.start()
    print(sorted(queue.get() for _ in ps))
    for p in ps: p.join()
    print([p.exitcode for p in ps], block.buf[0], value.value)
    block.close(); block.unlink()
    with ProcessPoolExecutor(2, mp_context=c) as pool: print(list(pool.map(square, range(4))))
    with mp.get_context('forkserver').Pool(2) as pool: print(pool.map(square, range(4)))`, '[1, 2]\n[0, 0] 3 8\n[0, 1, 4, 9]\n[0, 1, 4, 9]\n'],
  ['a FIFO joins two programs, and a process group ends as one', `
import os, signal, stat, subprocess, sys
os.mkfifo('pipe', 0o600)
print(stat.S_ISFIFO(os.stat('pipe').st_mode), stat.filemode(os.stat('pipe').st_mode))
p = subprocess.Popen(['sh', '-c', 'cat pipe; echo done'], stdout=subprocess.PIPE, text=True)
with open('pipe', 'w') as out: print('through', file=out)
print(p.communicate()[0], end='')
try: os.open('pipe', os.O_WRONLY | os.O_NONBLOCK)
except OSError as e: print(type(e).__name__, os.strerror(e.errno))
p = subprocess.Popen(['sh', '-c', 'sleep 100 & echo up; wait'], stdout=subprocess.PIPE, text=True, start_new_session=True)
print(p.stdout.readline(), end='')
print(os.getpgid(p.pid) == p.pid, os.getsid(p.pid) == p.pid)
os.killpg(p.pid, signal.SIGTERM)
print(p.wait(), repr(p.stdout.read()))`, "True prw-------\nthrough\ndone\nOSError No such device or address\nup\nTrue True\n-15 ''\n"],
  ['a file without the write bit is not written', `
import os
open('ro', 'w').write('kept'); os.chmod('ro', 0o444)
try: open('ro', 'w')
except PermissionError as e: print(e.strerror)
print(open('ro').read())
os.chmod('ro', 0o644); open('ro', 'w').write('new'); print(open('ro').read())`, 'Permission denied\nkept\nnew\n'],
  ['data nests deeply, and too deep is an error the program can catch', `
import json
print(len(json.dumps(json.loads('[' * 900 + ']' * 900))))
try: json.loads('[' * 100000 + ']' * 100000)
except RecursionError: print('too deep')
x = []
for _ in range(200000): x = [x]
del x
print('freed')`, '1800\ntoo deep\nfreed\n'],
  ['resource and sysconf tell the limits', `
import os, resource
print(resource.getrlimit(resource.RLIMIT_NOFILE), resource.getrusage(resource.RUSAGE_SELF).ru_utime >= 0)
print(os.sysconf('SC_OPEN_MAX'), os.sysconf('SC_PHYS_PAGES') * os.sysconf('SC_PAGESIZE') == 2 ** 30)`, '(1024, 1024) True\n1024 True\n'],
  ['devices open for reading and writing, and an event loop hears that a child is gone', `
import os, select, subprocess, sys
with open('/dev/null', 'r+') as null: print(null.write('gone'), null.seek(0), null.read() == '')
with open('/dev/urandom', 'rb', 0) as r: a, b = r.read(40), r.read(40)
print(len(a), len(b), a[32:] != b[:8], open('/dev/zero', 'rb', 0).read(3))
p = subprocess.Popen([sys.executable, '-c', 'input()'], stdin=subprocess.PIPE, stderr=subprocess.DEVNULL)
poll = select.poll(); poll.register(p.stdin, select.POLLIN)
print(poll.poll(50)); p.kill(); print([e for _, e in poll.poll(60000)] == [select.POLLERR], p.wait())`, "4 0 True\n40 40 True b'\\x00\\x00\\x00'\n[]\nTrue -9\n"],
]

test('Python programs work with other processes, locks and deep data', { timeout: 600_000 }, async t => {
  const { app } = await createOsTestSession()
  t.after(() => app.close())
  await createOs(app, { name: 'dev', image: (await osImageRoot(app.cas)).ref })
  for (const [index, [name, program, stdout]] of CASES.entries()) {
    await t.test(name, async () => {
      const run = present((await runOnOs(app, { name: 'dev', cmd: `mkdir -p /mnt/${index}; cd /mnt/${index}; cat > t.py <<'PROGRAM'\n${program}\nPROGRAM\npython3 t.py` })).result)
      assert.equal(run.stdout, stdout, run.stderr)
      assert.equal(run.exitCode, 0, run.stderr)
    })
  }
})
