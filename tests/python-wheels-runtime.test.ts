// SPDX-License-Identifier: MIT
// The scientific wheels at run time: the dynamic interpreter (`.#autoport.python.image.dynamic`)
// runs as a one-shot wasi-proc-v3 process, and Chronolog's loader (dlopen, dylink.0 side modules)
// loads the extension modules of the wheelhouse (`.#autoport.python.wheelhouse`):
// - numpy solves a 50×50 system through OpenBLAS, which scipy-openblas32 loads with RTLD_GLOBAL;
//   before that, an extension that calls LAPACK fails to load, naming a missing symbol;
// - scipy factors with LU, solves a linear program with HiGHS (one worker) and takes an FFT;
// - ctypes calls C through the port's libffi (cast, memmove, data_as, struct results, variadic
//   snprintf), refuses a Python callback, and scipy and pandas import it;
// - matplotlib draws a line plot with Agg and writes a PNG, which Pillow reads back;
// - pip installs numpy and pandas from /pkg/wheels into a venv (the user site, PYTHONUSERBASE),
//   and the same process imports them from there;
// - pip installs six from /pkg/wheels into the shared venv on the drive: a one-shot run cannot link
//   the image's unpacked wheel there (only a process can), so pip writes the files, and they are
//   the run's drive writes.
// The wheels for the first four are unpacked here into a site-packages mounted at /pkg/sci/lib;
// pip unpacks them itself in the last. A second, warm run of the numpy process gives the same
// output, stdout, drive writes and usage as the first.
//
// Needs PYTHON_DYNAMIC_IMAGE and PYTHON_WHEELHOUSE (the outputs of those two nix builds) and the
// image's pip library (packages/nix-autoport/artifacts/python-libs/pip).
import test from 'node:test'
import assert from 'node:assert/strict'
import { present } from './present.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { librariesPth, PYTHON_LIBRARIES_PTH } from '../packages/wasm-os/src/cpython.ts'
import { PYTHON_EXECUTABLE, PYTHON_FUEL, PYTHON_USER_BASE, pythonEnv } from '../packages/wasm-os/src/jobs.ts'
import { PREINSTALLED_DIR, requireImageFiles } from '../packages/wasm-os/src/os.ts'
import { PYTHON_IMAGE_FORMAT, pythonImagePackages } from '../packages/wasm-os/src/preinstalled.ts'
import { imageSlot, readWheelhouse } from '../scripts/build-python-image.ts'

const imageDir = process.env.PYTHON_DYNAMIC_IMAGE
const wheelhouseDir = process.env.PYTHON_WHEELHOUSE
assert.ok(imageDir, 'set PYTHON_DYNAMIC_IMAGE to the output of nix build .#autoport.python.image.dynamic')
assert.ok(wheelhouseDir, 'set PYTHON_WHEELHOUSE to the output of nix build .#autoport.python.wheelhouse')
const SCI = '/pkg/sci/lib'
const timeout = 1_800_000

/** The files of a wheel (a zip of stored or deflated members). */
function unzip(bytes: Uint8Array) {
  const buf = Buffer.from(bytes)
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.ok(end >= 0, 'a zip file')
  const files: Record<string, Uint8Array> = {}
  for (let i = 0, p = buf.readUInt32LE(end + 16); i < buf.readUInt16LE(end + 10); i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50)
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), local = buf.readUInt32LE(p + 42)
    const nameLength = buf.readUInt16LE(p + 28)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLength)
    p += 46 + nameLength + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32)
    if (name.endsWith('/')) continue
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const data = buf.subarray(start, start + size)
    assert.ok(method === 0 || method === 8, `${name}: compression method ${method}`)
    files[name] = new Uint8Array(method === 0 ? data : inflateRawSync(data))
  }
  return files
}

/** site-packages with every wheel of the wheelhouse installed as pip lays it out. */
function sitePackages(house: ReturnType<typeof readWheelhouse>) {
  const tree: Record<string, Uint8Array> = {}
  for (const [file, bytes] of Object.entries(house.files)) {
    if (!file.endsWith('.whl')) continue
    for (const [path, data] of Object.entries(unzip(bytes as Uint8Array))) {
      if (/^[^/]+\.data\//u.test(path) && !/^[^/]+\.data\/(?:purelib|platlib)\//u.test(path)) continue
      tree[path.replace(/^[^/]+\.data\/(?:purelib|platlib)\//u, '')] = data
    }
  }
  return tree
}

type RuntimeCas = Parameters<typeof executeWasiProcV3>[0]['cas']
let setup: Promise<{ cas: RuntimeCas, map: Record<string, string> }> | null = null
/** The packages every run mounts: python3 (the dynamic image), pip, /pkg/wheels and /pkg/sci. */
function packages() {
  setup ??= (async () => {
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 1024 * 1024 * 1024 }) as unknown as RuntimeCas // each vendored package declares its own copy of the class
    requireImageFiles()
    const committed = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8'))
    const pip = committed.libraries.find((lib: { name: string }) => lib.name === 'pip')
    assert.ok(pip, 'the image index lists pip')
    const slot = imageSlot(present(imageDir))
    slot.files['lib/' + PYTHON_LIBRARIES_PTH] = librariesPth(['pip'])
    const house = readWheelhouse(present(wheelhouseDir))
    const listed = (files: Record<string, unknown>) => Object.fromEntries(Object.keys(files).map(path => [path, '']))
    const index = {
      format: PYTHON_IMAGE_FORMAT,
      python: { dir: 'python3', version: slot.version, source: slot.source, files: listed(slot.files) },
      libraries: [pip],
      wheelhouse: { dir: 'python-wheels', source: house.source, files: listed(house.files) },
    }
    const readFile = async (path: string) => {
      if (path.startsWith('python3/')) return new Uint8Array(present(slot.files[path.slice('python3/'.length)]))
      if (path.startsWith('python-wheels/')) return new Uint8Array(present(house.files[path.slice('python-wheels/'.length)]))
      return new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts', path)))
    }
    const peerCas = cas as unknown as Parameters<typeof pythonImagePackages>[0]
    const map = await pythonImagePackages(peerCas, { index, readFile })
    assert.ok(map.python3 && map.pip && map.wheels, Object.keys(map).join(','))
    map.sci = (await putPackageDag(peerCas, {
      name: 'sci', version: '1', runtime: 'wasi-proc-v3',
      files: { 'manifest.json': JSON.stringify({ format: 'chronolog-lib-tree/v1', name: 'sci', version: '1' }) },
      tool: { libRoot: (await putTreeDag(peerCas, sitePackages(house), 'public')).ref, description: 'the wheelhouse, unpacked' },
    }, 'public')).ref
    return { cas, map }
  })()
  return setup
}

/** One run of the dynamic interpreter: `python -c source`, with a job's fuel unless `maxFuel` says otherwise. */
async function python(source: string, env: Record<string, string> = {}, { maxFuel = PYTHON_FUEL, processes = ('posix-processes-v1' as 'posix-processes-v1' | null), workers }: { maxFuel?: number, processes?: 'posix-processes-v1' | null, workers?: Parameters<typeof executeWasiProcV3>[0]['workers'] } = {}) {
  const { cas, map } = await packages()
  const result = await executeWasiProcV3({
    cas, partition: 'public', context: {}, ...(workers === undefined ? {} : { workers }),
    inputs: { args: [PYTHON_EXECUTABLE, '-c', source], env: { ...pythonEnv(), UID: '1000', HOME: '/mnt/home/alice', ...env } },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: present(map.python3), packages: map,
      maxMemoryBytes: 2 * 1024 ** 3, maxFuel, ...(processes === null ? {} : { processes }) },
  })
  const out = ((result.output ?? result) as import('./helpers.ts').WasiRunOutput)
  assert.ok(!out.stdoutRef && !out.stderrRef, 'the output fits inline')
  assert.equal(out.rejected, undefined, ran(out, 'python'))
  const { stdout } = out
  assert.ok(typeof stdout === 'string', ran(out, 'python'))
  return { ...out, stdout }
}
/** A run's outcome for an assertion message: a refusal (`rejected`), or its exit, ops and output. */
const ran = (out: import('./helpers.ts').WasiRunOutput, label: string) => out.rejected !== undefined ? `${label}: rejected ${out.rejected}`
  : `${label}: exit ${out.exitCode}, ${out.usage?.wasmOps} ops\n${String(out.stdout ?? '').slice(-2000)}\n${String(out.stderr ?? '').slice(-4000)}`

const NUMPY = `import sys
sys.path.insert(0, ${JSON.stringify(SCI)})
import importlib.util
# Nearest refusal: numpy's LAPACK module before OpenBLAS is loaded globally.
spec = importlib.util.spec_from_file_location('numpy.linalg._umath_linalg',
    ${JSON.stringify(SCI)} + '/numpy/linalg/_umath_linalg.cpython-313-wasm32-wasi-threads.so')
try:
    importlib.util.module_from_spec(spec)
    print('loaded without OpenBLAS')
except ImportError as e:
    print('refused:', e)
import numpy as np
print('openblas', 'scipy_openblas32._openblas' in sys.modules)
print('blas', np.__config__.CONFIG['Build Dependencies']['blas']['name'])
rng = np.random.default_rng(0)
a = rng.standard_normal((50, 50)) + 50 * np.eye(50)
b = rng.standard_normal(50)
x = np.linalg.solve(a, b)
print('residual', bool(np.max(np.abs(a @ x - b)) < 1e-12))
print('x', float(x.sum()).hex())
`

test('numpy solves a 50×50 system through the global OpenBLAS, which a LAPACK caller cannot load without', { timeout }, async () => {
  const out = await python(NUMPY)
  assert.equal(out.exitCode, 0, ran(out, 'numpy'))
  assert.match(out.stdout, /^refused: [^\n]*_umath_linalg[^\n]*: symbol not found: \w+$/mu, ran(out, 'numpy'))
  assert.match(out.stdout, /^openblas True$/mu)
  assert.match(out.stdout, /^blas scipy-openblas$/mu)
  assert.match(out.stdout, /^residual True$/mu)
  assert.match(out.stdout, /^x -?0x1\.[0-9a-f]+p[-+]\d+$/mu)
  // Warm (compiled modules cached): the same output, writes and usage.
  assert.deepEqual(await python(NUMPY), out)
})

test('numpy in several threads gives what it gives in one', { timeout }, async () => {
  const out = await python(`import sys
sys.path.insert(0, ${JSON.stringify(SCI)})
import numpy as np
from concurrent.futures import ThreadPoolExecutor
a = np.arange(90000, dtype=float).reshape(300, 300) % 97
work = lambda n: (float((a @ a.T)[n, n]), float(np.sort(a, axis=None)[n * 1000]), float(np.linalg.solve(a @ a.T + np.eye(300) * 1e6, a[n])[0] > -1))
with ThreadPoolExecutor(4) as pool: print(list(pool.map(work, range(6))) == [work(n) for n in range(6)])
try: np.zeros(3) + np.zeros(4)
except ValueError as e: print(str(e)[:38])`)
  assert.equal(out.stdout, 'True\noperands could not be broadcast togeth\n', ran(out, 'numpy'))
})

test("numpy's vector exp, log, sin, cos and tanh have the bits of the C library's", { timeout }, async () => {
  const out = await python(`import sys
sys.path.insert(0, ${JSON.stringify(SCI)})
import math
import numpy as np
rng = np.random.default_rng(1)
special = [0.0, -0.0, 5e-324, -5e-324, 1e-310, 1.0, -1.0, 0.5 * math.pi, 1.75 * math.pi, 2.25 * math.pi, 1e-9, 22.0, -22.0]
wide = np.concatenate([special, rng.uniform(-700, 700, 3000), rng.uniform(-8, 8, 3000), rng.uniform(-1e-3, 1e-3, 500), 10.0 ** rng.uniform(-300, 300, 500)])
for name in ('exp', 'log', 'sin', 'cos', 'tanh'):
    ours, libm = getattr(np, name), getattr(math, name)
    x = wide[wide < 709] if name == 'exp' else np.abs(wide[wide != 0]) if name == 'log' else wide
    want = np.array([libm(v) for v in x.tolist()])
    same = ours(x).view('u8') == want.view('u8')
    # One at a time, and with gaps between, a number gives what it gives in a row
    f = x[np.abs(x) < 1e30].astype('f4')
    f = f[f > 0] if name == 'log' else f[f < 88]
    row = ours(f).view('u4')
    alone = np.array([ours(f[i:i + 1])[0] for i in range(0, len(f), 7)], 'f4').view('u4')
    near = np.abs(ours(f).astype('f8') - ours(f.astype('f8'))) <= 3 * np.spacing(np.abs(ours(f))).astype('f8')
    print(name, bool(same.all()), bool((ours(x[::3]).view('u8') == want[::3].copy().view('u8')).all()), bool((alone == row[::7]).all()), bool(near.all()))
with np.errstate(all='ignore'):
    edge = np.array([np.inf, -np.inf, np.nan, 710.0, -746.0])
    print('exp', np.exp(edge).tolist())
    print('log', np.log(np.array([np.inf, -1.0, np.nan, 0.0])).tolist())
    print('sin', np.sin(edge[:3]).tolist())
`)
  assert.equal(out.exitCode, 0, ran(out, 'numpy maths'))
  assert.deepEqual(out.stdout.trimEnd().split('\n'), [
    ...['exp', 'log', 'sin', 'cos', 'tanh'].map(name => `${name} True True True True`),
    'exp [inf, 0.0, nan, inf, 0.0]', 'log [inf, nan, nan, -inf]', 'sin [nan, nan, nan]',
  ])
})

test('numpy sorts numbers of every type as Python does, NaN last, and argsort names the same order', { timeout }, async () => {
  const out = await python(`import sys
sys.path.insert(0, ${JSON.stringify(SCI)})
import numpy as np
rng = np.random.default_rng(2)
for t in ('i2', 'u2', 'i4', 'u4', 'i8', 'u8', 'f2', 'f4', 'f8'):
    good = []
    for n in (0, 1, 2, 191, 192, 193, 1000, 20000):
        if t[0] == 'f':
            a = (rng.standard_normal(n) * 100).astype(t)
            a[rng.random(n) < 0.02] = np.nan
            a[rng.random(n) < 0.02] = np.inf
            a[rng.random(n) < 0.02] = -np.inf
        else:
            a = rng.integers(np.iinfo(t).min, np.iinfo(t).max, n, dtype=t, endpoint=True)
            a[rng.random(n) < 0.3] = 7
        numbers = [v for v in a.tolist() if v == v]
        want = np.array(sorted(numbers) + [float('nan')] * (n - len(numbers)), t)
        for kind in ('quicksort', 'stable'):
            good.append(np.array_equal(np.sort(a, kind=kind), want, equal_nan=t[0] == 'f'))
            order = np.argsort(a, kind=kind)
            good.append(sorted(order.tolist()) == list(range(n)) and np.array_equal(a[order], want, equal_nan=t[0] == 'f'))
        strided = np.zeros((n, 3), t)
        strided[:, 1] = a
        strided[:, 1].sort()
        good.append(np.array_equal(strided[:, 1], want, equal_nan=t[0] == 'f') and not strided[:, ::2].any())
    print(t, all(good))
`)
  assert.equal(out.exitCode, 0, ran(out, 'numpy sort'))
  assert.deepEqual(out.stdout.trimEnd().split('\n'), ['i2', 'u2', 'i4', 'u4', 'i8', 'u8', 'f2', 'f4', 'f8'].map(t => `${t} True`))
})

test('a large product goes in parts to helper processes, with the bits of one process, and in one where they cannot start', { timeout }, async () => {
  const source = (count: number) => `import sys, os
sys.path.insert(0, ${JSON.stringify(SCI)})
${count === 1 ? 'os.environ["OPENBLAS_NUM_THREADS"] = "1"' : ''}
import numpy as np, hashlib
rng = np.random.default_rng(3)
def one_more():
    pid = os.posix_spawn(sys.path[0] + '/scipy_openblas32/openblas-part', ['openblas-part', '1'], os.environ, file_actions=[(os.POSIX_SPAWN_OPEN, 0, '/dev/null', os.O_RDONLY, 0)])
    os.waitpid(pid, 0)
    return pid
before = one_more() if ${count === 4 ? 'True' : 'False'} else 0
said = []
for t, m, k, n in (('d', 1400, 1250, 1200), ('f', 2800, 600, 1300), ('d', 300, 2600, 2700)):
    a, b = rng.standard_normal((m, k)).astype(t), rng.standard_normal((k, n)).astype(t)
    for x, y in ((a, b), (np.asfortranarray(a), b), (a, np.asfortranarray(b)), (np.asfortranarray(a), np.asfortranarray(b))):
        said.append(hashlib.sha256((x @ y).tobytes()).hexdigest()[:16])
print(len(set(said)), *said)
if before:
    # PIDs come from one counter: how many processes there were
    print('helpers', one_more() - before - 1)
`
  const alone = await python(source(1)), without = await python(source(0), {}, { processes: null }), parts = await python(source(4))
  assert.equal(alone.exitCode, 0, ran(alone, 'one process'))
  assert.match(alone.stdout, /^3( [0-9a-f]{16}){12}\n$/u)
  assert.equal(without.stdout, alone.stdout, ran(without, 'without the profile'))
  assert.equal(parts.stdout, alone.stdout + 'helpers 36\n', ran(parts, 'in parts'))
})

test('scipy factors with LU, solves a linear program with HiGHS and takes an FFT', { timeout }, async () => {
  const out = await python(`import sys
sys.path.insert(0, ${JSON.stringify(SCI)})
import numpy as np
import scipy.linalg, scipy.optimize, scipy.fft
a = np.array([[4., 3., 2.], [6., 3., 1.], [2., 5., 7.]])
p, l, u = scipy.linalg.lu(a)
print('lu', bool(np.allclose(p @ l @ u, a)), bool(np.allclose(np.tril(l), l)), bool(np.allclose(np.triu(u), u)))
res = scipy.optimize.linprog(c=[-1, -2], A_ub=[[1, 1], [1, -1]], b_ub=[4, 1], bounds=[(0, None), (0, None)], method='highs')
print('linprog', res.status, [round(float(v), 9) + 0.0 for v in res.x], round(float(res.fun), 9))
print('fft', bool(np.allclose(scipy.fft.fft([1., 2., 3., 4.]), [10, -2 + 2j, -2, -2 - 2j])))
`)
  assert.equal(out.exitCode, 0, ran(out, 'scipy'))
  assert.match(out.stdout, /^lu True True True$/mu)
  assert.match(out.stdout, /^linprog 0 \[0\.0, 4\.0\] -8\.0$/mu)
  assert.match(out.stdout, /^fft True$/mu)
})

test("scipy's own BLAS and LAPACK functions reach OpenBLAS, in all four number types", { timeout }, async () => {
  const out = await python(`import sys
sys.path.insert(0, ${JSON.stringify(SCI)})
import numpy as np
import scipy.linalg as la
from scipy.linalg import blas, lapack
ok = lambda name, *checks: print(name, all(bool(np.all(c)) for c in checks))
for t in 'fdFD':
    a = np.array([[4, 1, 0], [1, 3, 1], [0, 1, 2]], dtype=t)
    x, y = np.array([1, 2, 3], dtype=t), np.array([3, 1, 2], dtype=t)
    dot = 'dotu' if t in 'FD' else 'dot'
    near = lambda p, q: np.allclose(p, q, atol=1e-5)
    ok('blas ' + t, near(blas.get_blas_funcs(dot, (x,))(x, y), 11), near(blas.get_blas_funcs('gemv', (a,))(1, a, x), a @ x), near(blas.get_blas_funcs('gemm', (a,))(1, a, a), a @ a))
    w, v = la.eigh(a)
    ok('eigh ' + t, *(near(la.eigvalsh(a, driver=d), w) for d in ('ev', 'evd', 'evr', 'evx')), near(a @ v, v * w))
    u, s, vh = la.svd(a, lapack_driver='gesvd')
    q, r = la.qr(a)
    ok('factors ' + t, near((u * s) @ vh, a), near(q @ r, a), near(la.solve(a, x), np.linalg.solve(a, x)), near(la.cholesky(a, lower=True) @ la.cholesky(a), a), near(a @ la.eig(a)[1], la.eig(a)[1] * la.eig(a)[0]))
print('singular', lapack.dgetrf(np.zeros((2, 2)))[2])
try: la.cholesky([[1., 2.], [2., 1.]])
except la.LinAlgError: print('refused')
`)
  assert.equal(out.exitCode, 0, ran(out, 'scipy.linalg'))
  assert.deepEqual(out.stdout.trim().split(/\r?\n/u), [
    ...['f', 'd', 'F', 'D'].flatMap(type => ['blas', 'eigh', 'factors'].map(name => `${name} ${type} True`)),
    'singular 1', 'refused',
  ])
})

// OpenBLAS works in blocks, and has a loop for each size of what is left over at the edges: 8, 4, 2 and 1
// rows by 4, 2 and 1 columns. numpy's own loops take vectors, and then what is left of them.
test('products, triangles and sums of every small size are as one number at a time gives them', { timeout }, async () => {
  const out = await python(`import sys
sys.path.insert(0, ${JSON.stringify(SCI)})
import numpy as np, itertools, math
from scipy.linalg import blas
rng = np.random.default_rng(1)
wrong = {}
def check(name, got, want, tol):
    same = np.array_equal(got, want) if tol == 0 else got.shape == want.shape and np.all(np.abs(got - want) <= tol)
    if not same: wrong[name] = wrong.get(name, 0) + 1
def plain(a, b): return (a[:, :, None].astype('d') * b[None].astype('d')).sum(axis=1)
sizes = [1, 2, 3, 4, 5, 7, 8, 9, 13, 17]
for t, eps in (('f', 1e-4), ('d', 1e-12)):
    A, B = (rng.standard_normal((40, 40)).astype(t) for _ in 'ab')
    for m, k, n in itertools.product(sizes, repeat=3):
        check('product ' + t, A[:m, :k] @ B[:k, :n], plain(A[:m, :k], B[:k, :n]), eps)
        check('transposed ' + t, A[:k, :m].T @ B[:n, :k].T, plain(A[:k, :m].T, B[:n, :k].T), eps)
    trmm, trsm = (blas.get_blas_funcs(f, (A,)) for f in ('trmm', 'trsm'))
    for m, n, side, lower, trans in itertools.product(sizes, sizes, (0, 1), (0, 1), (0, 1)):
        size = n if side else m
        tri = A[:size, :size] + np.eye(size, dtype=t) * 50
        tri = np.asfortranarray(np.tril(tri) if lower else np.triu(tri))
        b = np.asfortranarray(B[:m, :n])
        op = tri.T if trans else tri
        got = trmm(1, tri, b, side=side, lower=lower, trans_a=trans)
        check('triangle ' + t, got, plain(b, op) if side else plain(op, b), eps * 50)
        check('solve ' + t, trsm(1, tri, got, side=side, lower=lower, trans_a=trans), b, eps * 50)
    for m, n in itertools.product(sizes, sizes):
        check('matrix by vector ' + t, A[:m, :n] @ B[:n, 0], plain(A[:m, :n], B[:n, :1])[:, 0], eps)
        check('vector by matrix ' + t, B[0, :m] @ A[:m, :n], plain(B[:1, :m], A[:m, :n])[0], eps)
    v, w = A.ravel(), B.ravel()
    for n in range(1, 140):
        x, y = v[:n], w[:n]
        check('dot ' + t, x @ y, np.float64(math.fsum(float(p) * float(q) for p, q in zip(x, y))), eps)
        # One number after the other in steps of two, and side by side: the same additions, so the same bits
        spread = np.zeros(2 * n, t); spread[::2] = x
        check('sum ' + t, x.sum(), spread[::2].sum(), 0)
        for op in (np.add, np.multiply, np.maximum, np.less): check(op.__name__ + ' ' + t, op(x, y), op(spread[::2], y), 0)
print('wrong', wrong)
`)
  assert.equal(out.exitCode, 0, ran(out, 'every size'))
  assert.equal(out.stdout, 'wrong {}\n')
})

// _ctypes over the port's libffi (packages/nix-autoport/python/libffi: calls only). scipy and pandas
// import ctypes; numpy's .ctypes hands out pointers. libc is the interpreter's own (dlopen(NULL)).
// A variadic function needs argtypes for its fixed part, as on macOS arm64: wasm checks each call's
// signature. Struct arguments by value are checked in C (tests/libffi-wasi.test.ts).
test('ctypes calls C: cast, memmove, data_as, struct results through sret, variadic snprintf; a Python callback is refused', { timeout }, async () => {
  const out = await python(`import sys
sys.path.insert(0, ${JSON.stringify(SCI)})
import ctypes, numpy as np
buf = ctypes.create_string_buffer(b'abcdef')
ctypes.memmove(buf, b'XY', 2)
print('memmove', buf.value.decode())
print('cast', ctypes.cast(ctypes.cast(buf, ctypes.c_void_p), ctypes.c_char_p).value.decode())
a = np.arange(4.0)
ptr = a.ctypes.data_as(ctypes.POINTER(ctypes.c_double))
print('data_as', ptr[0] + ptr[3], a.ctypes.data == ctypes.addressof(ptr.contents))
libc = ctypes.CDLL(None)
class div_t(ctypes.Structure):
    _fields_ = [('quot', ctypes.c_int), ('rem', ctypes.c_int)]
class lldiv_t(ctypes.Structure):
    _fields_ = [('quot', ctypes.c_longlong), ('rem', ctypes.c_longlong)]
libc.div.restype, libc.div.argtypes = div_t, [ctypes.c_int, ctypes.c_int]
libc.lldiv.restype, libc.lldiv.argtypes = lldiv_t, [ctypes.c_longlong, ctypes.c_longlong]
d, ld = libc.div(17, 5), libc.lldiv(-(1 << 40) - 3, 1 << 20)
print('div', d.quot, d.rem, ld.quot, ld.rem)
libc.ldexp.restype, libc.ldexp.argtypes = ctypes.c_double, [ctypes.c_double, ctypes.c_int]
print('ldexp', libc.ldexp(0.75, 4))
libc.snprintf.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_char_p]
out = ctypes.create_string_buffer(32)
n = libc.snprintf(out, 32, b'%d %s %.2f %lld', 42, b'x', ctypes.c_double(3.5), ctypes.c_longlong(-7))
print('snprintf', n, out.value.decode())
try:
    ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_int)(lambda x: x)
    print('callback made')
except NotImplementedError as e:
    print('callback refused:', e)
import pandas, scipy, scipy.integrate, scipy.stats
print('imports', pandas.__version__, scipy.__version__)
`)
  assert.equal(out.exitCode, 0, ran(out, 'ctypes'))
  assert.match(out.stdout, /^memmove XYcdef$/mu)
  assert.match(out.stdout, /^cast XYcdef$/mu)
  assert.match(out.stdout, /^data_as 3\.0 True$/mu)
  assert.match(out.stdout, /^div 3 2 -1048576 -3$/mu)
  assert.match(out.stdout, /^ldexp 12\.0$/mu)
  assert.match(out.stdout, /^snprintf 12 42 x 3\.50 -7$/mu)
  assert.match(out.stdout, /^callback refused: ctypes callbacks are not available on WASI: C code cannot call a Python function here$/mu)
  assert.match(out.stdout, /^imports 3\.0\.4 1\.18\.1$/mu)
})

test('matplotlib draws a line plot with Agg into a PNG that Pillow reads back', { timeout }, async () => {
  const out = await python(`import sys, io
sys.path.insert(0, ${JSON.stringify(SCI)})
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
fig, ax = plt.subplots(figsize=(4, 3), dpi=50)
ax.plot([0, 1, 2, 3], [0, 1, 4, 9])
ax.set_title('chronolog')
buf = io.BytesIO()
fig.savefig(buf, format='png')
data = buf.getvalue()
print('png', data[:8] == b'\\x89PNG\\r\\n\\x1a\\n', len(data) > 1000)
import PIL.Image
print('size', PIL.Image.open(io.BytesIO(data)).size)
`, { MPLCONFIGDIR: '/tmp/matplotlib' })
  assert.equal(out.exitCode, 0, ran(out, 'matplotlib'))
  assert.match(out.stdout, /^png True True$/mu)
  assert.match(out.stdout, /^size \(200, 150\)$/mu)
})

// The venv is under /tmp, which a one-shot run keeps to itself: the drive writes of a run are its
// output (at most 64 KiB of commands), and numpy and pandas are about 2,700 files.
const VENV = '/tmp/venv'
const VENV_SITE = `${VENV}/lib/python3.13/site-packages`

test('pip installs numpy and pandas from the wheelhouse into a venv, and the process imports them', { timeout }, async t => {
  const out = await python(`import chronolog_pip as pip
print('install', pip.main(['install', 'numpy', 'pandas']))
import numpy, pandas
print('numpy', numpy.__file__)
print('openblas', __import__('sys').modules['scipy_openblas32._openblas'].__file__)
print('sums', pandas.DataFrame({'k': ['a', 'b', 'a'], 'v': [1, 2, 3]}).groupby('k').sum()['v'].to_dict())
print('dot', float(numpy.ones(64) @ numpy.arange(64.0)))
`, { PYTHONUSERBASE: VENV })
  t.diagnostic(`pip install numpy pandas and import: ${out.usage?.wasmOps} ops of ${PYTHON_FUEL}`)
  assert.equal(out.exitCode, 0, ran(out, 'pip'))
  assert.match(out.stdout, /^Successfully installed [^\n]*\bnumpy-2\.5\.4\b[^\n]*\bpandas-3\.0\.4\b[^\n]*\bscipy[-_]openblas32-0\.3\.33\b/mu, ran(out, 'pip'))
  assert.match(out.stdout, /^install 0$/mu)
  assert.ok(out.stdout.includes(`numpy ${VENV_SITE}/numpy/__init__.py`), ran(out, 'pip'))
  assert.ok(out.stdout.includes(`openblas ${VENV_SITE}/scipy_openblas32/_openblas.cpython-313-wasm32-wasi-threads.so\n`), ran(out, 'pip'))
  assert.match(out.stdout, /^sums \{'a': 4, 'b': 2\}$/mu)
  assert.match(out.stdout, /^dot 2016\.0$/mu)
})

test('nearest refusal for linking: a one-shot run cannot link an image wheel onto the drive, so pip writes it there', { timeout }, async () => {
  const site = `${PYTHON_USER_BASE}/lib/python3.13/site-packages`
  const out = await python(`import os, chronolog_pip as pip
print('mounted', os.path.isdir('/pkg/wheel-files/six-1.17.0-py2.py3-none-any.whl'))
print('install', pip.main(['install', 'six']))
import six
print('six', six.__file__)
`)
  assert.equal(out.exitCode, 0, ran(out, 'pip'))
  assert.match(out.stdout, /^mounted True$/mu, 'the image has the wheel unpacked, so pip asks to link it')
  assert.match(out.stdout, /^Successfully installed six-1\.17\.0$/mu, ran(out, 'pip'))
  assert.doesNotMatch(out.stdout, /Linking/u, 'a one-shot run cannot link: pip wrote the files')
  assert.match(out.stdout, /^install 0$/mu)
  assert.ok(out.stdout.includes(`six ${site}/six.py\n`), ran(out, 'pip'))
  assert.match(JSON.stringify(out.commands ?? []), /\/\.venv\/lib\/python3\.13\/site-packages/u, 'the files are the run\'s drive writes')
})
