// SPDX-License-Identifier: MIT
// The image's own CPython for builds, so that they need no Python on the host: its scripts
// (`runPython`) and Python bytecode (`compilePython`). Node only.
//
// The interpreter is a WASI program, run here with Node's WASI rather than as a wasi-proc-v3
// process: a build needs no metering, and the runtime's call depth limit refuses the compiler on
// deeply nested sources (sympy/polys/numberfields/resolvent_lookup.py). The bytecode of a file
// depends on its path, its source and the interpreter alone, whichever files are compiled with it,
// so it is kept per file in $XDG_CACHE_HOME/chronolog-os/python-bytecode, and one run compiles
// every file not kept yet.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { isMainThread, Worker, workerData } from 'node:worker_threads'

export interface PythonInterpreter {
  home: string // a directory with the interpreter's `lib/python3.13`
  wasm: Uint8Array // its `bin/python3.wasm`
}

// Hash-based, unchecked .pyc (PEP 552): used without reading the source again.
const SCRIPT = `
import importlib.util as util, json, marshal, struct
with open("/work/files.json") as f:
    paths = json.load(f)
for i, path in enumerate(paths):
    with open("/work/%d.py" % i, "rb") as f:
        raw = f.read()
    code = compile(raw, path, "exec", dont_inherit=True)
    with open("/work/%d.pyc" % i, "wb") as f:
        f.write(util.MAGIC_NUMBER + struct.pack("<I", 1) + util.source_hash(raw) + marshal.dumps(code))
    del code
`

export interface PythonJob {
  args: string[] // the interpreter's arguments
  dirs: Record<string, string> // host directories the run sees, by their path in it
  interpreter: PythonInterpreter
  stderr: number // the file the run's standard error goes to
}

/** The directory of a process, as the port names it (wasi-posix internal.h). */
const CWD = -100
// wasi-posix internal.h
const CLOEXEC = 0x80000
const EBADF = 8, ENOENT = 44, ERANGE = 68
/** WASI's calls with a path: where their folder stands, and where the path, whose length follows it. */
const PATHS = {
  path_open: [[0, 2]], path_filestat_get: [[0, 2]], path_filestat_set_times: [[0, 2]], path_readlink: [[0, 1]], path_create_directory: [[0, 1]],
  path_remove_directory: [[0, 1]], path_unlink_file: [[0, 1]], path_rename: [[0, 1], [3, 4]], path_symlink: [[2, 3]], path_link: [[0, 2], [4, 5]],
} as const

if (!isMainThread && workerData?.pythonRun) await interpret(workerData.pythonRun)

/** The worker: run the interpreter. */
async function interpret({ args, dirs, interpreter: { home, wasm }, stderr }: PythonJob) {
  process.removeAllListeners('warning') // node:wasi says it is experimental
  const { WASI } = await import('node:wasi')
  const preopens = { '/pkg/python3': home, ...dirs }
  const wasi = new WASI({
    version: 'preview1', args: ['python3', ...args], stderr,
    env: { PYTHONHOME: '/pkg/python3', PYTHONHASHSEED: '0' },
    preopens,
  })
  const module = new WebAssembly.Module((wasm as Uint8Array<ArrayBuffer>))
  const preview1 = ((wasi.getImportObject() as Record<string, object>).wasi_snapshot_preview1 as Record<string, (...args: number[]) => number>)
  let memory: WebAssembly.Memory
  // The port names every path from the process's directory (wasi-posix directory.c), which is `/` here and stays it. WASI wants the
  // folder that it gave: the path loses that folder's name for the call, in its own place, where it always fits.
  const folders = Object.keys(preopens).map((path, i) => ({ path, fd: 3 + i })).sort((a, b) => b.path.length - a.path.length)
  const placed = (call: (...args: number[]) => number, pairs: readonly (readonly [fd: number, path: number])[]) => (...args: number[]) => {
    const put: [at: number, was: Uint8Array][] = []
    try {
      for (const [fd, path] of pairs) {
        if (args[fd] !== CWD) continue
        const at = args[path]!, was = new Uint8Array(memory.buffer, at, args[path + 1]).slice()
        const full = posix.normalize('/' + Buffer.from(was).toString()), folder = folders.find(f => `${full}/`.startsWith(`${f.path}/`))
        if (folder === undefined) return ENOENT
        const rest = Buffer.from(full.slice(folder.path.length + 1).replace(/\/$/u, '') || '.')
        put.push([at, was])
        new Uint8Array(memory.buffer).set(rest, at)
        args[fd] = folder.fd
        args[path + 1] = rest.length
      }
      return call(...args)
    } finally {
      for (const [at, was] of put.reverse()) new Uint8Array(memory.buffer).set(was, at)
    }
  }
  // Every folder gives the same rights. WASI's flags end at bit 4: that a file closes on exec the port says further up, and asks
  // for again (`fd_flags`). Python does so for every file that it opens
  const { fd_fdstat_get, path_open } = preview1 as Record<'fd_fdstat_get' | 'path_open', (...args: number[]) => number>
  const closesOnExec = new Set<number>()
  preview1.fd_fdstat_get = (fd, out) => fd_fdstat_get(fd === CWD ? folders[0]!.fd : fd!, out!)
  preview1.path_open = (...args) => {
    const error = path_open(...args.map((arg, i) => (i === 7 ? arg & 31 : arg)))
    if (error === 0) {
      const fd = new DataView(memory.buffer).getUint32(args[8]!, true)
      if ((args[7]! & CLOEXEC) !== 0) closesOnExec.add(fd)
      else closesOnExec.delete(fd)
    }
    return error
  }
  for (const [name, pairs] of Object.entries(PATHS)) preview1[name] = placed(preview1[name]!, pairs)
  // wasi-libc looks for the folders at its first close, when files are open too, and takes any answer but EBADF for a fault
  const { fd_prestat_get } = preview1 as Record<'fd_prestat_get', (...args: number[]) => number>
  preview1.fd_prestat_get = (fd, out) => (folders.some(f => f.fd === fd) ? fd_prestat_get(fd!, out!) : EBADF)
  // The port's stat calls (wasi-posix stat.c): WASI's filestat followed by the permission bits.
  const withMode = (error: number, out: number) => {
    if (error === 0) new DataView(memory.buffer).setUint32(out + 64, 0o755, true)
    return error
  }
  const port = {
    proc_getcwd: (out: number, room: number, length: number) => {
      const view = new DataView(memory.buffer)
      view.setUint32(length, 1, true)
      if (room < 1) return ERANGE
      view.setUint8(out, 0x2f)
      return 0
    },
    fd_flags: (fd: number, flags: number, before: number) => {
      // Asked only to see whether the file is open. Its answer is 8 bytes long, of which 4 belong to somebody else
      const next = new Uint8Array(memory.buffer, before, 8).slice(), error = preview1.fd_tell!(fd, before)
      new Uint8Array(memory.buffer).set(next, before)
      if (error === EBADF) return error
      new DataView(memory.buffer).setInt32(before, closesOnExec.has(fd) ? 1 : 0, true)
      if (flags === 1) closesOnExec.add(fd)
      else if (flags === 0) closesOnExec.delete(fd)
      return 0
    },
    fd_stat: (fd: number, out: number) => withMode(preview1.fd_filestat_get!(fd, out), out),
    path_stat: (fd: number, follow: number, path: number, length: number, out: number) =>
      withMode(preview1.path_filestat_get!(fd, follow, path, length, out), out),
  }
  // No library is loaded here, and of the interpreter's own functions it needs to know nothing (255)
  const paramCounts = (from: number, count: number, out: number) => {
    new Uint8Array(memory.buffer, out, count).fill(255)
    return (instance.exports.__indirect_function_table as WebAssembly.Table).length - from
  }
  const mem = importedMemory(wasm)
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = { wasi_snapshot_preview1: preview1 as Record<string, WebAssembly.ImportValue>, env: { dl_param_counts: paramCounts, ...(mem ? { memory: mem } : {}) } }
  // Nothing else of the port is called by a build's script: ENOSYS
  for (const { module: from, name } of WebAssembly.Module.imports(module)) {
    (imports[from] ??= {})[name] ??= from === 'wasi_ext' && name in port ? port[(name as keyof typeof port)] : () => 52
  }
  const instance = new WebAssembly.Instance(module, imports)
  memory = (instance.exports.memory as WebAssembly.Memory)
  const status = wasi.start(instance)
  if (status !== 0) process.exitCode = status
}

/** The memory that a program with threads imports, as large as it asks for. JavaScript does not say how large that is. */
function importedMemory(wasm: Uint8Array) {
  const name = Buffer.from('\x03env\x06memory\x02', 'latin1'), found = Buffer.from(wasm.buffer, wasm.byteOffset, wasm.byteLength).indexOf(name)
  if (found < 0) return undefined
  let at = found + name.length
  const number = () => {
    for (let n = 0, by = 1; ; by *= 128) {
      const byte = (wasm[at++] as number)
      n += (byte & 127) * by
      if (byte < 128) return n
    }
  }
  const flags = number(), initial = number()
  return new WebAssembly.Memory({ initial, ...(flags & 1 ? { maximum: number() } : {}), shared: (flags & 2) !== 0 })
}

/** The committed image's interpreter. */
async function imageInterpreter(): Promise<PythonInterpreter> {
  const { PREINSTALLED_DIR } = await import('./os.ts')
  const home = join(PREINSTALLED_DIR, 'artifacts', 'python3')
  return { home, wasm: readFileSync(join(home, 'bin', 'python3.wasm')) }
}

/**
 * Run the image's Python with `args`, seeing the host directories `dirs`. Rejects with what it
 * printed to stderr unless it exits 0.
 */
export async function runPython(args: string[], dirs: Record<string, string>, interpreter?: PythonInterpreter): Promise<void> {
  const python = interpreter ?? await imageInterpreter()
  const log = join(tmpdir(), `chronolog-python-${process.pid}-${randomUUID()}.err`)
  const stderr = openSync(log, 'w+', 0o600)
  try {
    await new Promise((resolve, reject) => {
      // The compiler recurses as deep as the source nests
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { pythonRun: { args, dirs, interpreter: python, stderr } }, resourceLimits: { stackSizeMb: 64 },
      })
      worker.on('error', reject)
      worker.on('exit', code => code === 0 ? resolve(undefined) : reject(new Error(readFileSync(log, 'utf8').slice(-4000) || 'exit ' + code)))
    })
  } finally {
    closeSync(stderr)
    rmSync(log, { force: true })
  }
}

/** The hash-based, unchecked .pyc of each source, by the path the guest imports it from. */
export async function compilePython(sources: Record<string, Uint8Array>, interpreter?: PythonInterpreter): Promise<Record<string, Buffer>> {
  if (!Object.keys(sources).length) return {}
  const { home, wasm } = interpreter ?? await imageInterpreter()
  const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'chronolog-os', 'python-bytecode',
    createHash('sha256').update(wasm).update(SCRIPT).digest('hex'))
  mkdirSync(cache, { recursive: true, mode: 0o700 })
  const made: Record<string, Buffer> = {}
  const missing: { path: string, source: Uint8Array, file: string }[] = []
  for (const [path, source] of Object.entries(sources)) {
    const file = join(cache, createHash('sha256').update(path).update('\0').update(source).digest('hex'))
    try {
      made[path] = readFileSync(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      missing.push({ path, source, file })
    }
  }
  if (!missing.length) return made
  const work = mkdtempSync(join(tmpdir(), `chronolog-pyc-${process.pid}-`))
  try {
    writeFileSync(join(work, 'files.json'), JSON.stringify(missing.map(item => item.path)))
    missing.forEach((item, i) => writeFileSync(join(work, `${i}.py`), item.source))
    try {
      await runPython(['-I', '-S', '-B', '-c', SCRIPT], { '/work': work }, { home, wasm })
    } catch (error) {
      throw new Error('PYTHON_PRECOMPILE_FAILED:' + (error as Error).message, { cause: error })
    }
    for (const [i, { path, file }] of missing.entries()) {
      made[path] = readFileSync(join(work, `${i}.pyc`))
      // Into place whole: another build may be writing the same one
      const staged = `${file}.${randomUUID()}`
      writeFileSync(staged, made[path])
      renameSync(staged, file)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  return made
}
