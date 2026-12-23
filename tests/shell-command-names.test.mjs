// SPDX-License-Identifier: MIT
// The shell's own commands are programs of the image (`SHELL_COMMANDS`: /pkg/ls is the shell's
// package once more), so a program that starts `ls` or `rm` itself finds it, without a shell line.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, runOnOs, SHELL_COMMANDS } from '../packages/wasm-os/src/os.mjs'
import { PYTHON_FUEL } from '../packages/wasm-os/src/jobs.mjs'
import { createOsTestSession } from './helpers.mjs'
import { present } from './present.mjs'

test('programs start the shell\'s commands by name; a name that is none is not found', { timeout: 600_000 }, async t => {
  const { app } = await createOsTestSession()
  t.after(() => app.close())
  await createOs(app, { name: 'dev', maxFuel: PYTHON_FUEL })
  const python = async (/** @type {string} */ source, /** @type {string} */ rest = '') => {
    const { result } = await runOnOs(app, { name: 'dev', cwd: '/tmp', cmd: `cat > t.py <<'PY'\n${source}\nPY\n${rest || 'python3 t.py'}` })
    assert.equal(result?.exitCode, 0, result?.stderr)
    return present(result).stdout
  }

  assert.deepEqual(JSON.parse(await python(`import json, os, subprocess
def run(*argv, **more):
    done = subprocess.run(argv, capture_output=True, text=True, **more)
    return [done.returncode, done.stdout, done.stderr]
said = [run('mkdir', '-p', 'a/b'), run('touch', 'a/b/c'), run('ls', 'a/b'), run('rm', '-r', 'a'), run('echo', 'x y'), run('bash', '-c', 'echo $((6*7)); exit 3'),
        run('sort', input='b\\na\\n'), run('false')]
try: run('nosuch')
except FileNotFoundError: said.append('not found')
print(json.dumps([said, os.path.exists('a')]))`)), [
    [[0, '', ''], [0, '', ''], [0, 'c\n', ''], [0, '', ''], [0, 'x y\n', ''], [3, '42\n', ''], [0, 'a\nb\n', ''], [1, '', ''], 'not found'], false])

  // A command reads its input where it wants it; the rest stays for the program that started it
  assert.deepEqual(JSON.parse(await python(`import json, subprocess, sys
def run(*argv, **more): return subprocess.run(argv, capture_output=True, text=True, **more).stdout
open('f', 'w').write('in the file\\n')
said = [run(*argv, input='b x\\na\\n') for argv in [['cat'], ['cat', '-'], ['grep', 'x'], ['sort'], ['wc', '-l'], ['head', '-n', '1'], ['sed', 's/a/c/'], ['bash'], ['env', 'cat']]]
said.append(run('xargs', 'mkdir', input='d1 d2'))
for argv in (['mkdir', 'd'], ['rm', '-r', 'd', 'd1', 'd2'], ['ls'], ['cat', 'f'], ['grep', 'file', 'f'], ['find', '.', '-name', 'f'], ['git', 'init', '-q', 'repo'], ['git', '-C', 'repo', 'status']):
    subprocess.run(argv, check=True, stdout=subprocess.DEVNULL)
print(json.dumps([said, sys.stdin.read()]))`, 'echo kept | python3 t.py')), [
    ['b x\na\n', 'b x\na\n', 'b x\n', 'a\nb x\n', '2\n', 'b x\n', 'b x\nc\n', '', 'b x\na\n', ''], 'kept\n'])

  // Its status and its error text are those the shell gives
  const { result: inShell } = await runOnOs(app, { name: 'dev', cmd: 'ls /none' })
  assert.deepEqual(JSON.parse(await python(`import json, subprocess
done = subprocess.run(['ls', '/none'], capture_output=True, text=True)
try: subprocess.run(['ls', '/none'], check=True, stderr=subprocess.DEVNULL)
except subprocess.CalledProcessError as error: print(json.dumps([done.returncode, done.stderr, error.returncode]))`)),
    [inShell?.exitCode, inShell?.stderr, inShell?.exitCode])
  assert.match(present(inShell).stderr, /\/none/u)

  // git, and what shutil.which finds starts
  assert.deepEqual(JSON.parse(await python(`import json, os, shutil, subprocess
def run(*argv): return subprocess.run(argv, capture_output=True, text=True, check=True).stdout
os.makedirs('w'); os.chdir('w'); run('git', 'init', '-q'); open('new', 'w').close()
print(json.dumps([run('git', 'status', '--porcelain'), run(shutil.which('ls')), '(GNU sed)' in run(shutil.which('sed'), '--version'), run('/bin/ls'), shutil.which('nosuch'), shutil.which('wheels')]))`)),
    ['?? new\n', 'new\n', true, 'new\n', null, null])

  // What the shell's own command lacks is refused once, by that command
  const [status, refused] = JSON.parse(await python(`import json, subprocess
done = subprocess.run(['ls', '--hyperlink=always'], capture_output=True, text=True)
print(json.dumps([done.returncode, done.stderr]))`))
  assert.notEqual(status, 0)
  assert.equal(refused.match(/hyperlink/gu)?.length, 1, refused)

  // Every name starts a command
  assert.deepEqual(JSON.parse(await python(`import json, subprocess
print(json.dumps([name for name in ${JSON.stringify(SHELL_COMMANDS)}
    if subprocess.run([name, '--help'], stdin=subprocess.DEVNULL, capture_output=True).returncode in (126, 127)]))`)), [])

  // In the shell they stay its own
  const { result } = await runOnOs(app, { name: 'dev', cmd: 'which ls; command -v rm; /pkg/basename a/b; /bin/echo c; bash -c "echo d"' })
  assert.deepEqual([result?.stdout, result?.stderr, result?.exitCode], ['builtin:ls\nrm\nb\nc\nd\n', '', 0])
})
