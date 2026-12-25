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
