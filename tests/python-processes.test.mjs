// SPDX-License-Identifier: MIT
// What Python programs do with other processes, files they share and deep data, as on Linux.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { createOsTestSession } from './helpers.mjs'
import { present } from './present.mjs'

/** @type {[string, string, string][]} name, program, what it prints */
const CASES = [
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
seen = [1]; r, w = os.pipe(); f = open('f', 'w'); f.write('before '); f.flush()
if (child := os.fork()) == 0:
    seen.append(2); f.write('child '); f.flush(); os.write(w, repr(seen).encode()); os._exit(7)
_, status = os.waitpid(child, 0)
f.write('parent'); f.close(); print(seen, os.read(r, 99), os.waitstatus_to_exitcode(status), open('f').read())
try: os.waitpid(child, 0)
except ChildProcessError as e: print(e.strerror)`, "[1] b'[1, 2]' 7 before child parent\nNo child process\n"],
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
except Empty: print('empty')
from multiprocessing.shared_memory import SharedMemory
try: SharedMemory(create=True, size=8)
except OSError as e: print(e.strerror)`, '2470\n[0, 0, 0] 3\nTrue False False\nsemaphore or lock released too many times\nattempt to release recursive lock not owned by thread\nsemaphore or lock released too many times\nfull x\nempty\nFunction not implemented\n'],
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
  ['resource tells the limits', `
import resource
print(resource.getrlimit(resource.RLIMIT_NOFILE), resource.getrusage(resource.RUSAGE_SELF).ru_utime >= 0)`, '(1024, 1024) True\n'],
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
