// SPDX-License-Identifier: MIT
// One command changes thousands of drive files, and gives a removed name to something of another kind.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs } from '../packages/wasm-os/src/os.ts'
import { openSandbox } from '../packages/wasm-os/src/sandbox.ts'
import { createOsTestSession } from './helpers.ts'

async function shell(t: test.TestContext) {
  const { app } = await createOsTestSession()
  t.after(() => app.close())
  await createOs(app, { name: 'dev', packages: {} })
  const sandbox = await openSandbox(app, { name: 'dev' })
  return async (cmd: string) => {
    const ran = await sandbox.exec(`cd /mnt; ${cmd}`)
    assert.equal(ran.code ?? null, null, `${cmd}: ${ran.code}`)
    return ran.stdout + ran.stderr
  }
}

const TREE = 'mkdir big; for d in $(seq 62); do mkdir -p big/d$d; for i in $(seq 50); do echo $i > big/d$d/f$i; done; done; find big -type f | wc -l'

test('3,100 files are written, read, packed and removed by one command each', async t => {
  const sh = await shell(t)
  assert.equal(await sh(TREE), '3100\n')
  assert.equal(await sh('cat big/*/* | wc -l'), '3100\n')
  assert.equal(await sh('tar cf /tmp/big.tar big && mkdir /tmp/out && tar xf /tmp/big.tar -C /tmp/out && find /tmp/out -type f | wc -l'), '3100\n')
  assert.equal(await sh('mkdir keep; echo k > keep/k; rm -rf big; ls'), 'keep\n')
  assert.equal(await sh('find . -type f; cat keep/k'), './keep/k\nk\n')
  // Made anew by the command that removes it, a folder keeps only what is new
  assert.equal(await sh(TREE), '3100\n')
  assert.equal(await sh('rm -rf big && mkdir big && echo new > big/only'), '')
  assert.equal(await sh('find big; cat big/only'), 'big\nbig/only\nnew\n')
})

test('thousands of files go while their folders and what else is in them stay', async t => {
  const sh = await shell(t)
  await sh('mkdir -p src/deep; echo keep > src/keep.c; echo run > src/tool; for i in $(seq 2500); do echo $i > src/deep/f$i.o; echo $i > src/g$i.o; done')
  assert.equal(await sh("find src -name '*.o' | wc -l; find src -name '*.o' -delete"), '5000\n')
  assert.equal(await sh('find src'), 'src\nsrc/deep\nsrc/keep.c\nsrc/tool\n')
  // A mode set by the same command stays with a file that is not on the list, and is dropped with one that is
  await sh('for i in $(seq 1500); do echo $i > src/deep/f$i.o; done')
  assert.equal(await sh('chmod 755 src/tool src/deep/f7.o && rm src/deep/*.o'), '')
  assert.equal(await sh('ls src/deep | wc -l; stat -c "%a %n" src/tool src/keep.c'), '0\n755 src/tool\n644 src/keep.c\n')
})

test('a command gives the name of what it removed to a file, a folder or a link', async t => {
  const sh = await shell(t)
  await sh('echo a > f; mkdir -p d/s; echo b > d/x; echo c > d/s/y; echo l > g')
  assert.equal(await sh('rm f && mkdir f && echo in > f/new'), '')
  assert.equal(await sh('cat f/new'), 'in\n')
  assert.equal(await sh('rm -r d && echo now > d'), '')
  assert.equal(await sh('cat d; ls'), 'now\nd\nf\ng\n')
  assert.equal(await sh('rm -r f && ln -s g f'), '')
  assert.equal(await sh('cat f; rm f && mkdir f && echo z > f/z'), 'l\n')
  assert.equal(await sh('find f; cat g'), 'f\nf/z\nl\n')
  // Without a removal the kinds stay apart, and the command says so
  assert.equal(await sh('mkdir g; cat g'), "l\nmkdir: cannot create directory 'g': File exists\n")
  for (const cmd of ['echo x > f', 'echo x >> f', 'cat < f', 'echo x | tee f > /dev/null']) {
    assert.match(await sh(`${cmd}; echo "status $?"`), /^status 1\n(sh|tee): f: Is a directory\n$/u, cmd)
  }
  assert.equal(await sh('find f'), 'f\nf/z\n')
})
