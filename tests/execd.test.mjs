// SPDX-License-Identifier: MIT
// chronolog-execd's account rules, run on the image's Python against a scratch /etc: an exec without
// an account is refused before anything runs, and the passwd line it writes names no account.
// The guest side of the same rules is checked in machine-host-sandbox (linux group).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { imagePython } from './image-python.mjs'

const EXECD = resolve(import.meta.dirname, '../packages/linux-image/src/chronolog-execd.py')

// Load execd as a module with a scratch /etc, no mounts and a recording subprocess.run, then run
// the scenario and print what happened as JSON.
const SCENARIO = String.raw`
import importlib.util, json, os, sys, types
for name in ("pwd", "resource"):  # WASI has no accounts or limits; what execd does with them is stood in or not run
    sys.modules[name] = types.ModuleType(name)
spec = importlib.util.spec_from_file_location("execd", sys.argv[1])
execd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(execd)
etc = sys.argv[2]
os.makedirs(etc)
execd.ETC = etc
with open(os.path.join(etc, "passwd"), "w") as f:
    f.write("root:x:0:0:root:/root:/bin/sh\n")
    f.write("daemon:x:2:2:daemon:/sbin:/sbin/nologin\n")
    f.write("olduser:x:1001:1000:,chronolog=acct_old_secret:/home/olduser:/bin/bash\n")
    f.write("nobody:x:65534:65534:nobody:/:/sbin/nologin\n")
with open(os.path.join(etc, "group"), "w") as f:
    f.write("root:x:0:\n")
execd._ensure_home_and_nscd = lambda user, uid: None
def getpwnam(name):
    for line in open(os.path.join(etc, "passwd")):
        p = line.rstrip("\n").split(":")
        if p[0] == name:
            return types.SimpleNamespace(pw_name=p[0], pw_uid=int(p[2]), pw_gid=int(p[3]), pw_dir=p[5], pw_shell=p[6])
    raise KeyError(name)
execd.pwd = types.SimpleNamespace(getpwnam=getpwnam)
ran = []
execd.subprocess = types.SimpleNamespace(run=lambda argv, **kw: ran.append(argv) or types.SimpleNamespace(returncode=0, stdout=b"", stderr=b""))

class Conn:
    def __init__(self, data): self.data, self.sent = data, b""
    def recv(self, n, flags=0):
        out = self.data[:n]
        if not flags: self.data = self.data[n:]
        return out
    def sendall(self, b): self.sent += b
    def close(self): pass

def exchange(req):
    conn = Conn((json.dumps(req) + "\n").encode())
    execd.handle_client(conn)
    return json.loads(conn.sent.decode())

out = {"noAccount": exchange({"op": "exec", "cmd": "id -u"}), "ranWithoutAccount": list(ran)}
out["withAccount"] = exchange({"op": "exec", "cmd": "id -u", "account": {"user": "ada", "uid": 1002, "principal": "acct_ada_secret"}})
out["ran"] = ran
out["passwd"] = open(os.path.join(etc, "passwd")).read()
bad = {}
for uid in (0, 999, 65534, True):
    try:
        execd.ensure_run_account({"user": "eve", "uid": uid})
        bad[str(uid)] = "accepted"
    except ValueError as e:
        bad[str(uid)] = str(e)
out["badUids"] = bad
print(json.dumps(out))
`

async function scenario() {
  return JSON.parse(await imagePython(SCENARIO, { files: { 'execd.py': readFileSync(EXECD) }, args: ['/tmp/test/execd.py', '/tmp/test/etc'] }))
}

test('execd refuses an exec without an account and writes no account id into /etc/passwd', async () => {
  const out = await scenario()
  assert.deepEqual(out.noAccount, { ok: false, error: 'EXEC_NO_ACCOUNT' }, 'an exec without an account is refused')
  assert.deepEqual(out.ranWithoutAccount, [], 'an exec without an account is refused')
  // The nearest accepted case: an exec as a Chronolog user runs, as that user
  assert.equal(out.withAccount.ok, true, JSON.stringify(out.withAccount))
  assert.deepEqual(out.ran, [['/bin/bash', '-c', 'id -u']])
  assert.doesNotMatch(out.passwd, /acct_|chronolog=/u, 'no account id in /etc/passwd')
  assert.equal(out.passwd, 'root:x:0:0:root:/root:/bin/sh\ndaemon:x:2:2:daemon:/sbin:/sbin/nologin\n' +
    'nobody:x:65534:65534:nobody:/:/sbin/nologin\nada:x:1002:1000::/home/ada:/bin/bash\n',
    'the image\'s users stay, an earlier Chronolog user goes, and the GECOS field is empty')
  assert.deepEqual(out.badUids, { 0: 'BAD_UID:0', 999: 'BAD_UID:999', 65534: 'BAD_UID:65534', True: 'BAD_UID:True' },
    'root, system and nobody uids are never a Chronolog user')
})
