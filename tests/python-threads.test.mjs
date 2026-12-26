// SPDX-License-Identifier: MIT
// What Python programs do with threads, as on Linux.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { createOsTestSession } from './helpers.mjs'
import { present } from './present.mjs'

/** @type {[string, string, string][]} name, program, what it prints */
const CASES = [
  ['threads that compute take turns, and a lock keeps an update whole', `
import threading
n = 0
lock = threading.Lock()
def work():
    global n
    for _ in range(20000):
        with lock: n += 1
threads = [threading.Thread(target=work) for _ in range(4)]
for t in threads: t.start()
for t in threads: t.join()
print(n, threading.active_count(), len({t.ident for t in threads}))`, '80000 1 4\n'],
  ['a program that only computes lets a timer run', `
import threading, time
done = threading.Event()
threading.Timer(0.01, done.set).start()
rounds = 0
while not done.is_set(): rounds += 1
print(rounds > 0)`, 'True\n'],
  ['a queue between threads, a condition with a timeout, and a barrier', `
import queue, threading
todo, done = queue.Queue(2), queue.Queue()
def work():
    while (n := todo.get()) is not None: done.put(n * n); todo.task_done()
workers = [threading.Thread(target=work) for _ in range(3)]
for w in workers: w.start()
for n in range(10): todo.put(n)
todo.join()
for w in workers: todo.put(None)
for w in workers: w.join()
print(sorted(done.queue))
c = threading.Condition()
with c: print(c.wait(0.01))
barrier, order = threading.Barrier(3), []
def meet(): order.append(barrier.wait())
them = [threading.Thread(target=meet) for _ in range(3)]
for t in them: t.start()
for t in them: t.join()
print(sorted(order))`, '[0, 1, 4, 9, 16, 25, 36, 49, 64, 81]\nFalse\n[0, 1, 2]\n'],
  ['thread pools: results in order, an exception, and a timeout', `
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError, as_completed
with ThreadPoolExecutor(4) as pool:
    print(list(pool.map(lambda n: n ** 2, range(6))))
    f = pool.submit(int, 'x')
    print(type(f.exception()).__name__)
    slow = pool.submit(time.sleep, 0.2)
    try: slow.result(0.01)
    except TimeoutError: print('timed out')
    print(sorted(f.result() for f in as_completed([pool.submit(abs, -n) for n in range(3)])))`, '[0, 1, 4, 9, 16, 25]\nValueError\ntimed out\n[0, 1, 2]\n'],
  ['asyncio: work in a thread leaves the loop running, and another thread calls into it', `
import asyncio, threading, time
async def main():
    ticks = 0
    async def tick():
        nonlocal ticks
        while True: ticks += 1; await asyncio.sleep(0.01)
    beside = asyncio.create_task(tick())
    print(await asyncio.to_thread(lambda: (time.sleep(0.2), threading.current_thread() is threading.main_thread())[1]), ticks > 3)
    beside.cancel()
    loop, said = asyncio.get_running_loop(), asyncio.Event()
    threading.Timer(0.01, loop.call_soon_threadsafe, [said.set]).start()
    await said.wait()
    child = await asyncio.create_subprocess_exec('cat', stdin=-1, stdout=-1)
    print((await child.communicate(b'through'))[0], child.returncode)
asyncio.run(main())`, "False True\nb'through' 0\n"],
  ['each thread has its own values, its own errno and its own recursion', `
import errno, os, threading
own, seen = threading.local(), {}
own.x = 'main'
def work(n):
    own.x = n
    try: os.stat('/none')
    except OSError as e: seen[n] = (own.x, errno.errorcode[e.errno])
    def down(k): return 0 if k == 0 else 1 + down(k - 1)
    try: down(10**6)
    except RecursionError: seen[n] += ('deep',)
    nested = None
    for _ in range(4000): nested = [nested]
    seen[n] += (len(repr(nested)),) if n else ()
threads = [threading.Thread(target=work, args=[n]) for n in range(2)]
for t in threads: t.start()
for t in threads: t.join()
print(own.x, seen)`, "main {0: (0, 'ENOENT', 'deep'), 1: (1, 'ENOENT', 'deep', 8004)}\n"],
  ['the end: a thread that is waited for, a daemon that is not, and one that raises', `
import sys, threading, time
threading.excepthook = lambda a: print('raised', a.exc_type.__name__, flush=True)
t = threading.Thread(target=lambda: 1 / 0); t.start(); t.join()
threading.Thread(target=time.sleep, args=[1000], daemon=True).start()
def last(): time.sleep(0.05); print('last')
threading.Thread(target=last).start()
print('main ends')`, 'raised ZeroDivisionError\nmain ends\nlast\n'],
  ['a signal goes to the main thread while others wait', `
import os, signal, threading, time
got = threading.Event()
signal.signal(signal.SIGUSR1, lambda *_: (print(threading.current_thread() is threading.main_thread()), got.set()))
threading.Timer(0.02, os.kill, [os.getpid(), signal.SIGUSR1]).start()
time.sleep(0.2)
print(got.is_set())
signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGUSR2])
signal.pthread_kill(threading.get_ident(), signal.SIGUSR2)
print(signal.sigwait([signal.SIGUSR2]).name)`, 'True\nTrue\nSIGUSR2\n'],
  ['fork from a program with threads: the child has the one that forked', `
import os, threading, time
stop = threading.Event()
t = threading.Thread(target=stop.wait); t.start()
pid = os.fork()
if pid == 0:
    n = threading.Thread(target=lambda: None); n.start(); n.join()
    os._exit(10 + threading.active_count())
print(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), threading.active_count())
stop.set(); t.join()`, '11 2\n'],
  ['threads that start programs and read what they say', `
import subprocess, sys
from concurrent.futures import ThreadPoolExecutor
def ask(n): return subprocess.run([sys.executable, '-c', f'print({n} * 7)'], capture_output=True, text=True).stdout.strip()
with ThreadPoolExecutor(3) as pool: print(list(pool.map(ask, range(4))))`, "['0', '7', '14', '21']\n"],
  ['pools of processes, which threads feed', `
import multiprocessing, os
from concurrent.futures import ProcessPoolExecutor
def square(n): return n * n
def where(n): return os.getpid()
def fail(n): raise KeyError(n)
fork = multiprocessing.get_context('fork')
with fork.Pool(2) as pool:
    print(pool.map(square, range(8)), pool.apply_async(square, [9]).get(), list(pool.imap_unordered(square, [3])))
    try: pool.map(fail, [5])
    except KeyError as e: print('KeyError', e)
with ProcessPoolExecutor(2, mp_context=fork) as pool:
    print(list(pool.map(square, range(5))), os.getpid() in set(pool.map(where, range(4))), type(pool.submit(fail, 1).exception()).__name__)
with ProcessPoolExecutor(1, mp_context=fork) as pool:
    print(type(pool.submit(os._exit, 1).exception()).__name__)`, "[0, 1, 4, 9, 16, 25, 36, 49] 81 [9]\nKeyError 5\n[0, 1, 4, 9, 16] False KeyError\nBrokenProcessPool\n"],
  ['one database connection in several threads', `
import sqlite3, threading
db, lock = sqlite3.connect('t.db', check_same_thread=False), threading.Lock()
db.execute('create table t (n)')
print(sqlite3.threadsafety)
def add(n):
    for i in range(50):
        with lock: db.execute('insert into t values (?)', [n * i])
threads = [threading.Thread(target=add, args=[n]) for n in range(3)]
for t in threads: t.start()
for t in threads: t.join()
db.commit()
print(*db.execute('select count(*), sum(n) from t'))`, '3\n(150, 3675)\n'],
  ['two connections to one database exclude each other only while one writes', `
import sqlite3
a, b = (sqlite3.connect('two.db', timeout=0) for _ in range(2))
a.execute('create table t (n)'); a.execute('insert into t values (1)')
print(*b.execute('select count(*) from t'))
try: b.execute('insert into t values (2)')
except sqlite3.OperationalError as e: print(e)
a.commit()
b.execute('insert into t values (2)'); b.commit()
print(*a.execute('select sum(n) from t'))`, '(0,)\ndatabase is locked\n(3,)\n'],
]

test('Python programs work with threads', { timeout: 600_000 }, async t => {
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
