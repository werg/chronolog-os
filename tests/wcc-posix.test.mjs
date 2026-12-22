// SPDX-License-Identifier: MIT
// wcc, the in-OS C compiler, links wlibc with libchronolog-posix's process, signal and terminal
// support: a program compiled inside the OS runs pipes, popen, system, posix_spawn, wait, signals
// and exec as an installed command. The compiler and sysroot are packages/wasm-os-tools/artifacts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { readDriveRange } from '../packages/wasm-os/src/drive-read.mjs'
import { extractZipEntries } from '../packages/wasm-os/src/env.mjs'
import { installOsPackageFromVfs } from '../packages/wasm-os/src/install-built.mjs'
import { createOs, installOsPackage, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { putWasiToolPackage } from '../packages/wasm-os/src/registry.mjs'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

const tools = new URL('../packages/wasm-os-tools/artifacts/', import.meta.url)

const program = String.raw`#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static volatile int got;
static void on_usr1(int sig) { got = sig; }

int main(void) {
  int fds[2], status;
  char buf[64];
  pipe(fds);
  write(fds[1], "through a pipe\n", 15);
  close(fds[1]);
  ssize_t n = read(fds[0], buf, sizeof(buf));
  printf("pipe: %.*s", (int)n, buf);
  FILE *p = popen("echo one; echo two", "r");
  while (fgets(buf, sizeof(buf), p) != NULL) printf("popen: %s", buf);
  printf("pclose: %d\n", WEXITSTATUS(pclose(p)));
  FILE *w = popen("wc -l", "w");
  fputs("a\nb\nc\n", w);
  printf("pclose w: %d\n", WEXITSTATUS(pclose(w)));
  status = system("exit 7");
  printf("system: exited=%d status=%d\n", WIFEXITED(status), WEXITSTATUS(status));
  pipe(fds);
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, fds[1], 1);
  char *argv[] = {"sh", "-c", "echo child-out; exit 3", NULL};
  pid_t pid;
  int rc = posix_spawn(&pid, "/bin/sh", &fa, NULL, argv, NULL);
  posix_spawn_file_actions_destroy(&fa);
  close(fds[1]);
  n = read(fds[0], buf, sizeof(buf));
  printf("spawn rc=%d child=%d: %.*s", rc, pid > getpid(), (int)n, buf);
  printf("waitpid: %d status=%d\n", waitpid(pid, &status, 0) == pid, WEXITSTATUS(status));
  printf("wait again: %d ECHILD=%d\n", wait(&status), errno == ECHILD);
  printf("missing: ENOENT=%d\n", posix_spawn(&pid, "/pkg/nope", NULL, NULL, argv, NULL) == ENOENT);
  struct termios t;
  struct winsize ws;
  printf("isatty=%d tcgetattr=%d ENOTTY=%d ioctl=%d\n", isatty(0), tcgetattr(0, &t), errno == ENOTTY, ioctl(1, TIOCGWINSZ, &ws));
  signal(SIGUSR1, on_usr1);
  raise(SIGUSR1);
  printf("raise: got=%d previous=%d\n", got, signal(SIGUSR1, SIG_IGN) == on_usr1);
  raise(SIGUSR1);
  fflush(stdout);
  char *again[] = {"sh", "-c", "echo exec-ran; exit 9", NULL};
  execvp("sh", again);
  return 99;
}
`

test('a C program compiled by wcc in the OS uses processes, pipes and signals', { timeout: 300_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'wcc',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
  await app.sync()
  const name = 'dev'
  await createOs(app, { name })
  const { ref } = await putWasiToolPackage(app.cas, {
    name: 'wcc', wasmBytes: readFileSync(new URL('wcc.wasm', tools)),
    libFiles: extractZipEntries(readFileSync(new URL('wcc.lib.zip', tools))),
  })
  await installOsPackage(app, { name, pkgName: 'wcc', ref })
  const run = async (cmd, stdin) => (await runOnOs(app, { name, cmd, stdin })).result

  assert.equal(present((await run('base64 -d > proc.c', Buffer.from(program).toString('base64')))).exitCode, 0)
  const built = present(await run('wcc proc.c -o proc.wasm'))
  assert.equal(built.exitCode, 0, built.stderr)
  // A wcc output over the inline write budget is stored by reference: read it from its blob.
  const file = present(await readDriveRange(app, (topic, input) => app.query(topic, input), 'vfs', { path: '/proc.wasm', length: 1 << 20 }))
  const bytes = Buffer.from(present(file.base64), 'base64')
  assert.equal(bytes.byteLength, file.size, 'the compiled program reads back whole')
  const wasiExt = WebAssembly.Module.imports(new WebAssembly.Module(new Uint8Array(bytes))).filter(i => i.module === 'wasi_ext').map(i => i.name).sort()
  assert.deepEqual(wasiExt, ['dup2', 'pipe', 'posix_spawn', 'proc_ids', 'sig_next', 'tty_get', 'tty_set', 'waitpid'])
  await installOsPackageFromVfs(app, { name, pkgName: 'proc', path: '/mnt/proc.wasm', sha256: createHash('sha256').update(bytes).digest('hex') })

  const result = present(await run('proc'))
  assert.equal(result.stdout, [
    'pipe: through a pipe', 'popen: one', 'popen: two', 'pclose: 0', '3', 'pclose w: 0', 'system: exited=1 status=7',
    'spawn rc=0 child=1: child-out', 'waitpid: 1 status=3', 'wait again: -1 ECHILD=1', 'missing: ENOENT=1',
    'isatty=0 tcgetattr=-1 ENOTTY=1 ioctl=-1', 'raise: got=10 previous=1', 'exec-ran', '',
  ].join('\n'))
  assert.equal(result.exitCode, 9, 'exec exits with the new program status')

  // The nearest rejected case: a program that leaves SIGPIPE at its default dies of it.
  const pipeDeath = '#include <unistd.h>\nint main(void) { int fds[2]; pipe(fds); close(fds[0]); write(fds[1], "x", 1); return 0; }\n'
  assert.equal(present((await run('base64 -d > sigpipe.c', Buffer.from(pipeDeath).toString('base64')))).exitCode, 0)
  assert.equal(present((await run('wcc sigpipe.c -o sigpipe.wasm'))).exitCode, 0)
  const died = await app.query('vfs', { query: 'readRange', arguments: { path: '/sigpipe.wasm', length: 1 << 20 } })
  const diedBytes = Buffer.from(died.base64, 'base64')
  await installOsPackageFromVfs(app, { name, pkgName: 'sigpipe', path: '/mnt/sigpipe.wasm', sha256: createHash('sha256').update(diedBytes).digest('hex') })
  assert.equal(present((await run('sigpipe'))).exitCode, 141)
})
