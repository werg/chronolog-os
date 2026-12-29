// SPDX-License-Identifier: MIT
// Programs beside the shell: `program &` and `xargs -P` start them and go on, `wait` tells each
// one's status, and what they write comes in the same order every time.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.ts'
import { createOsTestSession } from './helpers.ts'
import { present } from './present.ts'

// As in bash, nothing is said of a job that SIGTERM ended, nor of what `timeout` ended.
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
while True: pass'; echo $?; timeout 5 python3 -c 'print("in time"); exit(3)'; echo $?`, 'on\n124\nin time\n3\n', 0],
  ['a script that is ended has written what it printed', `timeout 1 sh -c 'echo on; while :; do :; done'; echo $?`, 'on\n124\n', 0],
  ['a program with a redirection writes after what came before it', `echo one; python3 -c 'print("two")' 2>/dev/null; echo three`, 'one\ntwo\nthree\n', 0],
  ['so do its errors, where its output goes to a file', `sh -c 'echo one; python3 -c "import sys; print(2, file=sys.stderr)" >/dev/null; echo three' 2>&1`, 'one\n2\nthree\n', 0],
  ['and a program after exec has put errors elsewhere', `exec 2>/dev/null; echo one; python3 -c 'print("two")'; echo three`, 'one\ntwo\nthree\n', 0],
  ['also in a block', `exec 2>/dev/null; { echo one; python3 -c 'print("two")'; echo three; }`, 'one\ntwo\nthree\n', 0],
  ['and in a block that has the redirection', `{ echo one; python3 -c 'print("two")'; nosuchprogram; } 2>/dev/null; echo three`, 'one\ntwo\nthree\n', 0],
  ['a nested shell whose outputs are one keeps their order', `sh -c 'echo one; python3 -c "import sys; print(2, file=sys.stderr)"; echo three' 2>&1`, 'one\n2\nthree\n', 0],
  ['so does a block', `{ echo one; python3 -c "import sys; print(2, file=sys.stderr)"; echo three >&2; python3 -c 'print(4)'; } 2>&1`, 'one\n2\nthree\n4\n', 0],
  ['and output that goes to errors', `{ { echo one; python3 -c 'print(2)'; echo three; } >&2; } 2>&1`, 'one\n2\nthree\n', 0],
  ['and outputs that change places', `{ { echo one; python3 -c 'print(2)'; echo three; } 3>&1 1>&2 2>&3 3>&-; } 2>/dev/null; { { echo a; python3 -c 'import sys; print("b", file=sys.stderr)'; } 3>&1 1>&2 2>&3 3>&-; } 2>/dev/null`, 'b\n', 0],
  ['text kept for a file comes before what a program puts there', `{ echo one; python3 -c 'print("two")'; echo three; } > /mnt/f; cat /mnt/f`, 'one\ntwo\nthree\n', 0],
  ['errors in a command substitution come after the text before it', `sh -c 'echo one; x=$(python3 -c "import sys; print(2, file=sys.stderr); print(3)"); echo $x' 2>&1`, 'one\n2\n3\n', 0],
  ['a job in a block with one output keeps to it', `{ echo one; python3 -c 'import sys; print(3, file=sys.stderr)' & echo two; wait; echo four; } 2>&1`, 'one\ntwo\n3\nfour\n', 0],
  ['a list in the background begins once the shell waits', `{ echo job; python3 -c 'print("more")'; } & echo shell; wait; echo end`, 'shell\njob\nmore\nend\n', 0],
  ['what is not there is refused', `nosuchprogram & wait $!; echo $?`, '127\n', 0, 'nosuchprogram'],
  ['xargs -P keeps the order', `seq 1 12 | xargs -P 4 -n 1 sh -c 'echo n$0'`, Array.from({ length: 12 }, (_, i) => `n${i + 1}\n`).join(''), 0],
  ['xargs -P tells that one failed', `seq 1 3 | xargs -P 0 -I N python3 -c 'print(N); exit(N == 2)'; echo $?`, '1\n2\n3\n123\n', 0],
  // What a subshell started goes on when it ends; `sleep` gives it the time that shows which came first
  ['a subshell does not wait for what it started', `cd /tmp; (sh -c 'sleep 1; echo child >> o' &); echo parent >> o; sleep 2; cat o`, 'parent\nchild\n', 0],
  ['also where a command follows it', `cd /tmp; (sh -c 'sleep 1; echo child >> o' & true); echo parent >> o; sleep 2; cat o`, 'parent\nchild\n', 0],
  ['nor does a shell that runs in another', `cd /tmp; sh -c "sh -c 'sleep 1; echo child >> o' &"; echo parent >> o; sleep 2; cat o`, 'parent\nchild\n', 0],
  ['a reader of a FIFO left behind by a subshell meets the writer that comes after', `cd /tmp; mkfifo f; (cat f > out &); echo through > f; sleep 1; cat out`, 'through\n', 0],
  ['and need not have met it before the script ends', `cd /mnt; mkfifo ff; (cat ff > through &); echo later > ff`, '', 0],
  ['which leaves what came through it', `cat /mnt/through`, 'later\n', 0],
  ['what was left behind still has its output, at the end', `(sh -c 'sleep 1; echo left' &); echo first`, 'first\nleft\n', 0],
  ['a block that is written to a file gets it there', `cd /tmp; { (sh -c 'sleep 1; echo left' &); echo first; sleep 2; echo last; } > log; cat log`, 'first\nleft\nlast\n', 0],
  ['a substitution has what was left behind in it', `x=$( (sh -c 'sleep 1; echo in' &) ); echo "<$x>"`, '<in>\n', 0],
  ['and so has a pipe', `(sh -c 'sleep 1; echo in' &) | cat; echo end`, 'in\nend\n', 0],
  ['and the command of >(...)', `(sh -c 'sleep 1; echo in' &) > >(cat); echo end`, 'in\nend\n', 0],
  ['a substitution does not wait for what writes elsewhere', `cd /tmp; x=$(sh -c 'sleep 1; echo served' > log 2>&1 & echo started); echo $x; cat log; sleep 2; cat log`, 'started\nserved\n', 0],
  ['the shell around a subshell does not know its jobs', `cd /tmp; (sh -c 'sleep 1; echo child >> o' &); echo "[$!]"; jobs; wait; echo parent >> o; sleep 2; cat o`, '[]\nparent\nchild\n', 0],
  ['nor with set -m', `cd /tmp; set -m; (sh -c 'sleep 1; echo child >> o' &); echo "[$!]"; jobs; wait; echo parent >> o; sleep 2; cat o`, '[]\nparent\nchild\n', 0],
  ['where a subshell does not wait for the jobs around it', `cd /tmp; set -m; sh -c 'sleep 1; echo job >> o' & (true); echo parent >> o; wait; cat o`, 'parent\njob\n', 0],
  ['wait in a subshell waits', `cd /tmp; (sh -c 'sleep 1; echo child >> o' & wait); echo parent >> o; cat o`, 'child\nparent\n', 0],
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
