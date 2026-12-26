// SPDX-License-Identifier: MIT
// The image's CPython as a test's Python: one wasi-proc-v3 run, so no test needs a Python on the
// host. The script's files are written below its working directory, which is first on sys.path;
// /pkg holds what an OS mounts (pip at /pkg/pip/lib, the wheels unpacked at /pkg/wheel-files).
import assert from 'node:assert/strict'
import { readBlobDag } from '@chronolog/records'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { preinstalledPython } from '../packages/wasm-os/src/os.ts'

import type { WasiRunOutput } from './helpers.ts'

const RUN = `
import base64, io, json, os, sys, types
job = json.load(sys.stdin)
os.makedirs('/tmp/test', exist_ok=True)
os.chdir('/tmp/test')
for path, data in job['files'].items():
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    with open(path, 'wb') as f:
        f.write(base64.b64decode(data))
sys.path.insert(0, '/tmp/test')
# The OS's Python fills in what WASI lacks (getuid, umask); its pip hook is left out, so that a
# test's own chronolog_pip is the only one that patches pip.
import sitecustomize
sys.meta_path.remove(sitecustomize._Hook)
sys.argv = ['-c', *job['args']]
sys.stdin = io.TextIOWrapper(io.BytesIO(base64.b64decode(job['stdin'])), encoding='utf-8')
main = sys.modules['__main__'] = types.ModuleType('__main__')
exec(compile(job['script'], '<test>', 'exec'), main.__dict__)
`

let image: Promise<{ cas: ContentAddressedStore, packages: Record<string, string> }> | undefined
function load() {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 256 * 1024 * 1024 })
  // the casts: each vendored package declares its own copy of the class
  return preinstalledPython(cas as unknown as Parameters<typeof preinstalledPython>[0]).then(({ packages }) => ({ cas, packages }))
}

/**
 * Run `script` with `args` and `stdin`, without site (a test puts what it imports on sys.path), and
 * return what it printed. It must exit 0.
 */
export async function imagePython(script: string, { files = {}, args = [], stdin = '' }: { files?: Record<string, string | Uint8Array>, args?: string[], stdin?: string } = {}): Promise<string> {
  const { cas, packages } = await (image ??= load())
  const base64 = (data: string | Uint8Array) => Buffer.from(data).toString('base64')
  const job = { script, args, stdin: base64(stdin), files: Object.fromEntries(Object.entries(files).map(([path, data]) => [path, base64(data)])) }
  const { output } = await executeWasiProcV3({
    cas: cas as unknown as Parameters<typeof executeWasiProcV3>[0]['cas'], partition: 'public', context: {}, inputs: { args: ['python3', '-S', '-B', '-c', RUN], env: { HOME: '/tmp' }, stdin: JSON.stringify(job), timeMs: 1_765_720_000_000 },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: packages.python3 ?? '',
      packages, processes: 'posix-processes-v1', maxMemoryBytes: 256 * 1024 * 1024, maxFuel: 20_000_000_000,
    },
  }) as { output: WasiRunOutput }
  const stream = async (name: 'stdout' | 'stderr') => {
    const ref = name === 'stdout' ? output.stdoutRef : output.stderrRef
    return ref
      ? Buffer.from(await readBlobDag(cas as unknown as Parameters<typeof readBlobDag>[0], ref.slice(11), 'public') as Uint8Array).toString()
      : (output[name] ?? '')
  }
  assert.equal(output.exitCode, 0, output.rejected ?? await stream('stderr'))
  return stream('stdout')
}
