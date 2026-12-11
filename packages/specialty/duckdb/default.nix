# SPDX-License-Identifier: MIT
# Reproducible single-threaded DuckDB 1.4.4 WASI command using standardized
# WebAssembly Exception Handling (`wasm-eh-v1`) via pinned wasi-sdk-34.0.
{ pkgs }:
let
  system = pkgs.stdenv.buildPlatform.system;
  wasiSdkSpec = {
    x86_64-linux = {
      name = "wasi-sdk-34.0-x86_64-linux.tar.gz";
      sha256 = "b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4";
    };
    aarch64-linux = {
      name = "wasi-sdk-34.0-arm64-linux.tar.gz";
      sha256 = "f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971";
    };
  }.${system};
  wasiSdkTarball = pkgs.fetchurl {
    url = "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-34/${wasiSdkSpec.name}";
    sha256 = wasiSdkSpec.sha256;
  };
  wasiSdk = pkgs.stdenv.mkDerivation {
    pname = "wasi-sdk";
    version = "34.0";
    src = wasiSdkTarball;
    nativeBuildInputs = [ pkgs.autoPatchelfHook ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.zlib pkgs.libxml2 pkgs.ncurses ];
    dontConfigure = true;
    dontBuild = true;
    installPhase = ''
      mkdir -p "$out"
      cp -a . "$out/"
    '';
  };
  duckdbCrate = pkgs.fetchurl {
    url = "https://static.crates.io/crates/libduckdb-sys/libduckdb-sys-1.4.4.crate";
    sha256 = "d78bacb8933586cee3b550c39b610d314f9b7a48701ac7a914a046165a4ad8da";
  };
in pkgs.runCommand "chronolog-duckdb-1.4.4" {
  nativeBuildInputs = [ pkgs.python3 pkgs.gnutar pkgs.gzip ];
} ''
  set -euo pipefail
  export SOURCE_DATE_EPOCH=1
  export ZERO_AR_DATE=1
  work="$TMPDIR/work"
  sdk="${wasiSdk}"
  mkdir -p "$work" "$out"
  tar -xzOf ${duckdbCrate} libduckdb-sys-1.4.4/duckdb.tar.gz > "$work/duckdb.tar.gz"
  echo '9e616339712430f7833b8b91c1baf6535f2609199ab59b6c9668160c0b5afa6a  duckdb.tar.gz' | (cd "$work" && sha256sum -c -)
  tar -xzf "$work/duckdb.tar.gz" -C "$work"
  echo 'cbe6a827284375c5a646b8f27dbd3a00808ce8738b5bbb49c190cb1e08540281  duckdb/src/include/duckdb.h' | (cd "$work" && sha256sum -c -)
  cp ${./main.c} "$work/main.c"

  python3 - "$sdk" "$work" "$out" "''${NIX_BUILD_CORES:-2}" <<'PY'
import concurrent.futures, json, os, pathlib, subprocess, sys

sdk = pathlib.Path(sys.argv[1])
work = pathlib.Path(sys.argv[2])
out = pathlib.Path(sys.argv[3])
jobs = max(1, min(int(sys.argv[4]), 4))
duckdb_dir = work / "duckdb"

# LLVM 22 libc++'s std::__tree::__insert_range_unique compares iterators with
# operator==; bundled Thrift's TEnumIterator only declared non-const operator!=.
thrift_h = duckdb_dir / "third_party" / "thrift" / "thrift" / "Thrift.h"
old_op = "  bool operator!=(const TEnumIterator& end) {\n    THRIFT_UNUSED_VARIABLE(end);\n    assert(end.n_ == -1);\n    return (ii_ != n_);\n  }"
new_op = "  bool operator!=(const TEnumIterator& end) const {\n    THRIFT_UNUSED_VARIABLE(end);\n    assert(end.n_ == -1);\n    return (ii_ != n_);\n  }\n  bool operator==(const TEnumIterator& end) const {\n    return !(*this != end);\n  }"
text = thrift_h.read_text()
assert old_op in text, "expected TEnumIterator::operator!= in Thrift.h"
thrift_h.write_text(text.replace(old_op, new_op, 1))

# wasi-libc's <langinfo.h> defines `#define ERA 0x2002C`, colliding with DuckDB's DatePartSpecifier::ERA.
compat_h = work / "wasi_compat.hpp"
compat_h.write_text("#include <exception>\n#include <langinfo.h>\n#undef ERA\n#ifdef __wasi__\nstatic inline int sched_getcpu(void) { return 0; }\n#endif\n")

# WASI Preview 1 has no statvfs, _SC_PHYS_PAGES, or dynamic library loading.
fs_cpp = duckdb_dir / "src" / "common" / "file_system.cpp"
fs_text = fs_cpp.read_text()
fs_text = fs_text.replace("#include <sys/statvfs.h>", "#ifndef __wasi__\n#include <sys/statvfs.h>\n#endif", 1)
old_mem = """optional_idx FileSystem::GetAvailableMemory() {
\terrno = 0;

#ifdef __MVS__"""
new_mem = """optional_idx FileSystem::GetAvailableMemory() {
#ifdef __wasi__
\treturn optional_idx();
#endif
\terrno = 0;

#ifdef __MVS__"""
assert old_mem in fs_text, "expected GetAvailableMemory in file_system.cpp"
fs_text = fs_text.replace(old_mem, new_mem, 1)
old_disk = """optional_idx FileSystem::GetAvailableDiskSpace(const string &path) {
\tstruct statvfs vfs;"""
new_disk = """optional_idx FileSystem::GetAvailableDiskSpace(const string &path) {
#ifdef __wasi__
\treturn optional_idx();
#else
\tstruct statvfs vfs;"""
assert old_disk in fs_text, "expected GetAvailableDiskSpace in file_system.cpp"
fs_text = fs_text.replace(old_disk, new_disk, 1)
old_disk_end = "\treturn available_disk_space;\n}"
assert old_disk_end in fs_text, "expected GetAvailableDiskSpace end in file_system.cpp"
fs_text = fs_text.replace(old_disk_end, "\treturn available_disk_space;\n#endif\n}", 1)
fs_cpp.write_text(fs_text)

dl_hpp = duckdb_dir / "src" / "include" / "duckdb" / "common" / "dl.hpp"
dl_text = dl_hpp.read_text()
dl_text = dl_text.replace("#ifndef _WIN32\n#include <dlfcn.h>", "#if !defined(_WIN32) && !defined(__wasi__)\n#include <dlfcn.h>", 1)
dl_text = dl_text.replace("#else\n\ninline std::string GetDLError(void) {\n\treturn dlerror();\n}", "#elif defined(__wasi__)\n\ninline void *dlopen(const char *, int) { return nullptr; }\ninline void *dlsym(void *, const char *) { return nullptr; }\ninline std::string GetDLError(void) { return \"dlopen disabled on WASI\"; }\ninline void dlclose(void *) {}\n\n#else\n\ninline std::string GetDLError(void) {\n\treturn dlerror();\n}", 1)
dl_hpp.write_text(dl_text)

# Upstream DuckDB skips `#include "httplib.hpp"` when DUCKDB_DISABLE_EXTENSION_LOAD is set,
# but leaves TransformResponse and HTTPLibClient unguarded. Remove only those two blocks so
# HTTPUtil's methods stay intact while zero HTTP socket code compiles.
http_cpp = duckdb_dir / "src" / "main" / "http" / "http_util.cpp"
http_text = http_cpp.read_text()
tr_start = "unique_ptr<HTTPResponse> TransformResponse(duckdb_httplib::Result &res) {"
tr_end = "\treturn result;\n}\n"
assert tr_start in http_text and tr_end in http_text, "expected TransformResponse in http_util.cpp"
t0 = http_text.index(tr_start)
t1 = http_text.index(tr_end, t0) + len(tr_end)
http_text = http_text[:t0] + http_text[t1:]

cl_start = "class HTTPLibClient : public HTTPClient {"
cl_end = "unique_ptr<HTTPClient> HTTPUtil::InitializeClient(HTTPParams &http_params, const string &proto_host_port) {\n\treturn make_uniq<HTTPLibClient>(http_params, proto_host_port);\n}"
assert cl_start in http_text and cl_end in http_text, "expected HTTPLibClient in http_util.cpp"
c0 = http_text.index(cl_start)
c1 = http_text.index(cl_end, c0) + len(cl_end)
http_text = http_text[:c0] + 'unique_ptr<HTTPClient> HTTPUtil::InitializeClient(HTTPParams &, const string &) {\n\tthrow NotImplementedException("HTTP client disabled on WASI");\n}' + http_text[c1:]
http_cpp.write_text(http_text)

manifest = json.loads((duckdb_dir / "manifest.json").read_text())

cpp_files = set(manifest["base"]["cpp_files"])
include_dirs = set(manifest["base"]["include_dirs"])
for ext in ("core_functions", "parquet", "json"):
    cpp_files.update(manifest["extensions"][ext]["cpp_files"])
    include_dirs.update(manifest["extensions"][ext]["include_dirs"])

sysroot = sdk / "share" / "wasi-sysroot"
clangxx = str(sdk / "bin" / "clang++")
clang = str(sdk / "bin" / "clang")
llvm_ar = str(sdk / "bin" / "llvm-ar")

common = [
    "--target=wasm32-wasip1",
    f"--sysroot={sysroot}",
    "-Os",
    "-DNDEBUG",
    "-fwasm-exceptions",
    "-mllvm", "-wasm-use-legacy-eh=false",
    f"-ffile-prefix-map={work}=/src",
    f"-ffile-prefix-map={sdk}=/sdk",
    "-D_WASI_EMULATED_SIGNAL",
    "-D_WASI_EMULATED_MMAN",
    "-D_WASI_EMULATED_PROCESS_CLOCKS",
]
cxx_flags = common + [
    "-std=c++17",
    "-w",
    "-include", str(compat_h),
    "-DDUCKDB_NO_THREADS=1",
    "-DDUCKDB_DISABLE_PRINT=1",
    "-DDUCKDB_DISABLE_EXTENSION_LOAD=1",
    "-DDUCKDB_EXTENSION_AUTOINSTALL_DEFAULT=0",
    "-DDUCKDB_EXTENSION_AUTOLOAD_DEFAULT=0",
    "-DDUCKDB_EXTENSION_CORE_FUNCTIONS_LINKED=1",
    "-DDUCKDB_EXTENSION_PARQUET_LINKED=1",
    "-DDUCKDB_EXTENSION_JSON_LINKED=1",
    f"-I{duckdb_dir}",
] + [f"-I{duckdb_dir / d}" for d in sorted(include_dirs)]

obj_dir = work / "obj"
obj_dir.mkdir(parents=True, exist_ok=True)
sources = sorted(cpp_files)
objects = []

def compile_one(idx_src):
    idx, rel = idx_src
    src = work / rel
    obj = obj_dir / f"{idx:04d}.o"
    cmd = [clangxx, *cxx_flags, "-c", str(src), "-o", str(obj)]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"compile failed for {rel}:\n{res.stderr}")
    return str(obj)

with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
    objects = list(pool.map(compile_one, enumerate(sources)))

# WASI linear memory is flat in-process memory with no OS swap locking.
shims_c = work / "wasi_shims.c"
shims_c.write_text("#include <stddef.h>\nint mlock(const void *a, size_t l) { (void)a; (void)l; return 0; }\nint munlock(const void *a, size_t l) { (void)a; (void)l; return 0; }\n")
shims_o = work / "wasi_shims.o"
subprocess.run([clang, *common, "-std=c11", "-c", str(shims_c), "-o", str(shims_o)], check=True)
objects.append(str(shims_o))

archive = out / "libduckdb.a"
subprocess.run([llvm_ar, "rcsD", str(archive), *objects], check=True)

cli_obj = work / "duckdb-cli.o"
subprocess.run([
    clang, *common, "-std=c11", "-Wall", "-Wextra", "-Werror",
    f"-I{duckdb_dir / 'src' / 'include'}",
    "-c", str(work / "main.c"), "-o", str(cli_obj),
], check=True)

wasm = out / "duckdb.wasm"
subprocess.run([
    clangxx,
    "--target=wasm32-wasip1",
    f"--sysroot={sysroot}",
    "-fwasm-exceptions",
    str(cli_obj),
    str(archive),
    "-lunwind",
    "-lwasi-emulated-signal",
    "-lwasi-emulated-mman",
    "-lwasi-emulated-process-clocks",
    "-Wl,--strip-all",
    "-Wl,-z,stack-size=2097152",
    "-Wl,--max-memory=268435456",
    "-o", str(wasm),
], check=True)
PY
  (cd "$out" && sha256sum duckdb.wasm libduckdb.a > SHA256SUMS)
''
