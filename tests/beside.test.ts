// SPDX-License-Identifier: MIT
// Programs beside the shell: `program &` and `xargs -P` start them and go on, `wait` tells each
// one's status, and what they write comes in the same order every time.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.ts'
import { createOsTestSession } from './helpers.ts'
import { present } from './present.ts'

const CASES: [string, string, string, number, string?][] = [
  ['a program goes on beside the shell, and wait passes on its output', `python3 -c 'print("job")' & echo shell; wait; echo end`, 'shell\njob\nend\n', 0],
  ['each status is its own', `python3 -c 'exit(3)' & a=$!; python3 -c 'exit(4)' & b=$!; wait $b; echo $?; wait $a; echo $?`, '4\n3\n', 0],
  ['its files are there after wait', `cd /mnt; for i in 1 2 3; do python3 -c "print($i * $i)" > sq$i & done; wait; cat sq1 sq2 sq3`, '1\n4\n9\n', 0],
  ['a script that does not wait still has the output, at its end', `python3 -c 'print("late")' & echo first`, 'first\nlate\n', 0],
  ['a shell of its own runs beside too', `sh -c 'echo inner; exit 5' & p=$!; echo outer; wait $p; echo $?`, 'outer\ninner\n5\n', 0],
  ['sleep gives it time, and then jobs has nothing', `python3 -c 'print(1)' > /mnt/o & sleep 1; jobs; cat /mnt/o`, '1\n', 0],
  ['a loop until the program is gone ends', `python3 -c 'print(2)' & while kill -0 $! 2>/dev/null; do :; done; wait; echo gone`, '2\ngone\n', 0],
  ['errors and output together keep their place', `cd /mnt; python3 -c 'import sys; print("o"); sys.stdout.flush(); print("e", file=sys.stderr)' > both 2>&1 & wait; cat /mnt/both`, 'o\ne\n', 0],
  ['a command substitution waits for what it started', `x=$(python3 -c 'print("in")' &); echo "<$x>"`, '<in>\n', 0],
  ['what a job writes to a FIFO comes out of it', `mkfifo p; (echo through > p) & cat p; wait; echo $?; cat p > out & echo one > p; wait; cat out`, 'through\n0\none\n', 0],
  ['a FIFO that another program made', `python3 -c 'import os; os.mkfifo("p")'; { for i in 1 2 3; do echo $i; done; } > p & python3 -c 'print(open("p").read().split())'; [ -p p ] && ls -F`, "['1', '2', '3']\np|\n", 0],
  ['a FIFO that is open both ways lets two jobs work at a time', `mkfifo t; exec 9<>t; for i in 1 2; do echo >&9; done
for n in 1 2 3 4; do read -u 9 _; { echo job $n >> log; echo >&9; } & done; wait; sort log`, 'job 1\njob 2\njob 3\njob 4\n', 0],
  ['two FIFOs ask and answer', `mkfifo a b; (read x < a; echo "$x back" > b) & echo hi > a; read y < b; echo $y`, 'hi back\n', 0],
  ['a FIFO that nothing was written to ends', `mkfifo p; : > p & cat p; tee p < /dev/null & wc -c < p; wait`, '0\n', 0],
  ['a list runs to its end at once', `python3 -c 'exit(1)' || echo no & wait $!; echo $?`, 'no\n0\n', 0],
  ['kill ends a program that computes for ever', `python3 -c 'while True: pass' & kill $!; wait $!; echo $?; kill -0 $! 2>&1`, '143\nsh: kill: (2) - No such process\n', 1],
  ['kill lets a program with a handler clean up', `cd /mnt; python3 -c 'import signal, sys, time
signal.signal(signal.SIGTERM, lambda *_: (print("bye"), sys.exit(7)))
open("up", "w").close()
while True: time.sleep(1)' & while [ ! -e up ]; do :; done; kill $!; wait %1; echo $?`, 'bye\n7\n', 0],
  ['$$, $PPID and $! are the numbers all programs know', `cd /mnt; sh -c 'echo $$ > n; echo $PPID > p; while :; do sleep 1; done' & while ! [ -s p ]; do sleep 1; done
[ $(cat n) = $! ] && [ $(cat p) = $$ ] && echo same; python3 -c 'import os, sys; print(os.getppid() == int(sys.argv[1])); os.kill(int(open("n").read()), 15)' $$; wait $!; echo $?`, 'same\nTrue\n143\n', 0],
  ['sleep passes beside a program that computes for ever', `python3 -c 'while True: pass' & sleep 1; echo up; kill -9 $!; wait $!; echo $?`, 'up\n137\n', 0, 'Killed'],
  ['timeout ends a program that computes for ever', `timeout 1 python3 -c 'print("on", flush=True)
while True: pass'; echo $?; timeout 5 python3 -c 'print("in time"); exit(3)'; echo $?`, 'on\n124\nin time\n3\n', 0, 'Terminated'],
  ['a script that is ended has written what it printed', `timeout 1 sh -c 'echo on; while :; do :; done'; echo $?`, 'on\n124\n', 0, 'Terminated'],
  ['a loop goes on beside the shell until it is ended', `while sleep 0.2; do echo tick; done & p=$!; sleep 0.7; kill $p; wait $p; echo $?`, 'tick\ntick\ntick\n143\n', 0],
  ['jobs that take different times end in the order of these', `for i in 3 1 2; do (sleep 0.$i; echo $i) & done; wait; echo all`, '1\n2\n3\nall\n', 0],
  ['a trap runs for a signal of another process, and ends a wait', `trap 'echo got' USR1; (sleep 0.2; kill -USR1 $$) & sleep 1 & wait $!; echo $?; wait; echo done`, 'got\n138\ndone\n', 0],
  ['a script that is told to end cleans up', `cd /mnt; trap 'echo bye' EXIT; trap 'echo term; exit 3' TERM; (sleep 0.2; kill $$) & wait; echo no`, 'term\nbye\n', 3],
  ['a subshell signals the shell around it', `trap 'echo usr1' USR1; (kill -USR1 $$; echo in); echo after; trap - USR1; (kill -USR1 $$; echo in); echo no`, 'in\nusr1\nafter\nin\n', 138],
  ['without a trap the signal ends it', `(sleep 0.1; kill $$) & sleep 1; echo no`, '', 143],
  ['a trap of a subshell and of a shell of its own', `(trap 'echo inner; exit 2' TERM; sleep 3 & wait) & sleep 0.2; kill %1; wait %1; echo $?
sh -c 'trap "echo own; exit 4" TERM; sleep 5 & wait' & sleep 0.3; kill $!; wait $!; echo $?`, 'inner\n2\nown\n4\n', 0],
  ['a server does not keep other jobs from their turn', `sleep 100 & s=$!; sh -c 'while :; do sleep 1; done' & t=$!; for i in $(seq 40); do (exit 0) & done; echo started; kill $s $t; wait; echo end`, 'started\nend\n', 0],
  ['what is not there is refused', `nosuchprogram & wait $!; echo $?`, '127\n', 0, 'nosuchprogram'],
  ['xargs -P keeps the order', `seq 1 12 | xargs -P 4 -n 1 sh -c 'echo n$0'`, Array.from({ length: 12 }, (_, i) => `n${i + 1}\n`).join(''), 0],
  ['xargs -P tells that one failed', `seq 1 3 | xargs -P 0 -I N python3 -c 'print(N); exit(N == 2)'; echo $?`, '1\n2\n3\n123\n', 0],
  ['more than run at a time', `for i in $(seq 1 20); do sh -c "exit $i" & done; for i in $(seq 1 20); do wait %$i; printf '%s ' $?; done; echo`, `${Array.from({ length: 20 }, (_, i) => `${i + 1} `).join('')}\n`, 0],
]

test('programs run beside the shell', { timeout: 300_000 }, async t => {
  const { app } = await createOsTestSession()
  t.after(() => app.close())
  await createOs(app, { name: 'dev', image: (await osImageRoot(app.cas)).ref })
  const sh = async (cmd: string) => present((await runOnOs(app, { name: 'dev', cmd })).result)
  for (const [name, script, stdout, exitCode, stderr] of CASES) {
    await t.test(name, async () => {
      const run = await sh(script)
      assert.deepEqual([run.stdout, run.exitCode], [stdout, exitCode], run.stderr)
      if (stderr === undefined) assert.equal(run.stderr, '')
      else assert.ok(run.stderr.includes(stderr), run.stderr)
    })
  }
})
