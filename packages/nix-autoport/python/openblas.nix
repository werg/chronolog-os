# SPDX-License-Identifier: MIT
# OpenBLAS with its C translation of LAPACK for wasm32-wasip1, and the `scipy-openblas32` wheel
# that ships it. Its own Wasm kernels, with the 128-bit SIMD of fixed width (Makefile.wasm: -msimd128),
# which gives the same bits on every machine. It makes no threads, since those of a process take turns: a large product goes in
# parts to helper processes (openblas_parts.c). A program's threads may call it at the same time (USE_LOCKING).
#
# The wheel holds one side module, scipy_openblas32/_openblas, which exports every BLAS, CBLAS and
# LAPACK function. scipy's and numpy's extension modules import those by name; scipy_openblas32.load()
# imports the library with RTLD_GLOBAL first, so the host resolves them (Chronolog
# docs/WASI_DYNAMIC_LINKING.md). wheel.json marks the wheel `global` with the names it provides,
# which `wheel.mjs check` counts as available to the other wheels.
{ native, sdk, tools, cpython, buildPython }:
let
  lib = native.lib;
  version = native.openblas.version;
  errno = native.runCommand "chronolog-errno-header" { } "install -Dm444 ${tools.posix}/include/errno.h $out/errno.h";
  makeFlags = [
    "CC=${sdk}/bin/clang ${sdk.threads.flags}" "AR=${sdk}/bin/llvm-ar" "RANLIB=${sdk}/bin/llvm-ranlib" "HOSTCC=cc"
    "TARGET=WASM128_GENERIC" "BINARY=32" "NOFORTRAN=1" "C_LAPACK=1" "NO_LAPACKE=1" "NO_SHARED=1"
    "USE_THREAD=0" "USE_OPENMP=0" "USE_LOCKING=1" "NO_AFFINITY=1"
    # Not the build machine's core count: the same library everywhere.
    "NUM_THREADS=1" "NUM_CORES=1"
    # A side module is position-independent, exports what it defines and asks the interpreter for errno.
    "CFLAGS=-isystem ${errno} -fPIC -fvisibility=default -D_WASI_EMULATED_MMAN -DNO_SYSV_IPC"
  ];

  library = native.stdenv.mkDerivation {
    pname = "chronolog-openblas-wasi";
    inherit version;
    inherit (native.openblas) src;
    patches = [ ./patches/openblas-wasi.patch ];
    # Every Fortran-callable routine with the one type its callers use: a wasm call through another
    # type traps, and a module that imports another type does not load (openblas_fortran_abi.py).
    postPatch = ''
      ${buildPython}/bin/python3 -I ${./openblas_fortran_abi.py}
      cp ${./openblas_parts.h} interface/openblas_parts.h
      ${buildPython}/bin/python3 -I ${./openblas_parts.py}
      # Our kernels, their packing, and blocks for the caches of today's processors
      cp ${./openblas_gemm.c} kernel/wasm/gemm_simd.c
      cp ${./openblas_dot.c} kernel/wasm/dot_simd.c
      printf '#define ROWS\n#include "dot_simd.c"\n' > kernel/wasm/gemv_t_simd.c
      cat ${./openblas_kernels.mk} >> kernel/wasm/KERNEL # read after KERNEL.WASM128_GENERIC, so this holds
      sed -i -E '/^#if defined\(RISCV64_GENERIC\) \|\| defined\(WASM128_GENERIC\)/,/^#endif/{
        s/^(#define SGEMM_DEFAULT_UNROLL_M) .*/\1 8/; s/^(#define [SD]GEMM_DEFAULT_UNROLL_N) .*/\1 4/; s/^(#define DGEMM_DEFAULT_UNROLL_M) .*/\1 4/
        s/^(#define SGEMM_DEFAULT_P)\s.*/\1 256/; s/^(#define DGEMM_DEFAULT_Q)\s.*/\1 240/; s/^(#define DGEMM_DEFAULT_R)\s.*/\1 4096/
      }' param.h
      [ "$(grep -A35 'defined(WASM128_GENERIC)' param.h | grep -cE '^#define (SGEMM_DEFAULT_UNROLL_M 8|[SD]GEMM_DEFAULT_UNROLL_N 4|DGEMM_DEFAULT_UNROLL_M 4|SGEMM_DEFAULT_P 256|DGEMM_DEFAULT_Q 240|DGEMM_DEFAULT_R 4096)$')" = 7 ] || { echo "param.h's Wasm block moved" >&2; exit 1; }
    '';
    nativeBuildInputs = [ native.perl ];
    dontConfigure = true;
    dontFixup = true;
    # `libs` and `netlib` each add their objects to the one archive. As two goals of one make, run
    # with OpenBLAS's -j (MAKE_NB_JOBS), they ran at once, and an archive update could lose the
    # other's members: one build lost lapack/trti2's kernels, another lapack/lauum's. So they run
    # one after the other, and the build fails if any object a lapack/ directory built is missing.
    buildPhase = ''
      runHook preBuild
      make ${lib.escapeShellArgs makeFlags} MAKE_NB_JOBS=''${NIX_BUILD_CORES:-1} libs
      make ${lib.escapeShellArgs makeFlags} MAKE_NB_JOBS=''${NIX_BUILD_CORES:-1} netlib
      archive=$(echo libopenblas_*-r${version}.a)
      members=$(${sdk}/bin/llvm-ar t "$archive")
      missing=""
      for object in lapack/*/*.o; do
        grep -qxF "$(basename "$object")" <<<"$members" || missing="$missing $object"
      done
      if [ -n "$missing" ]; then echo "objects missing from $archive:$missing" >&2; exit 1; fi
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      make ${lib.escapeShellArgs makeFlags} PREFIX=$out install
      runHook postInstall
    '';
  };

  init = native.writeText "openblas-init.c" ''
    #include <Python.h>
    void openblas_set_helper(const char *program);
    static PyObject *set_helper(PyObject *module, PyObject *name) {
      const char *program = PyUnicode_AsUTF8(name);
      if (program == NULL) return NULL;
      openblas_set_helper(program);
      Py_RETURN_NONE;
    }
    static PyMethodDef methods[] = {{"set_helper", set_helper, METH_O, "The program that computes parts of large products."}, {NULL}};
    static struct PyModuleDef module = {
      PyModuleDef_HEAD_INIT, "_openblas", "OpenBLAS ${version} with LAPACK (Wasm SIMD kernels).", -1, methods,
    };
    PyMODINIT_FUNC PyInit__openblas(void) { return PyModule_Create(&module); }
  '';
  pc = native.writeText "scipy-openblas.pc" ''
    includedir=''${pcfiledir}/../../include

    Name: scipy-openblas
    Description: OpenBLAS with LAPACK, loaded by scipy_openblas32.load(); extensions import its functions
    Version: ${version}
    Cflags: -I''${includedir}
    Libs:
  '';
in
{
  inherit library;
  wheel = native.runCommand "chronolog-wheel-scipy-openblas32-${version}" {
    nativeBuildInputs = [ buildPython native.nodejs_24 ];
    passthru = { attr = "scipy-openblas32"; deps = [ ]; wheel = true; pyext = false; inherit library; };
  } ''
    ${tools.envFor tools.sideToolchain}
    pkg=$TMPDIR/root/scipy_openblas32
    mkdir -p $pkg/lib/pkgconfig
    cp -r ${library}/include $pkg/include
    chmod -R u+w $pkg/include
    cp ${pc} $pkg/lib/pkgconfig/scipy-openblas.pc
    sed 's|@version@|${version}|' ${./scipy_openblas32.py} > $pkg/__init__.py
    $CC -O2 -I${cpython}/include/python3.13 -c ${init} -o $TMPDIR/init.o
    cp ${./openblas_parts.h} $TMPDIR/openblas_parts.h
    $CC -O2 -I$TMPDIR -c ${./openblas_parts.c} -o $TMPDIR/parts.o
    ${tools.toolchain}/bin/pyext-cc -O2 -I$TMPDIR ${./openblas_part.c} ${library}/lib/libopenblas.a -Wl,--strip-all -Wl,-z,stack-size=1048576 -o $pkg/openblas-part
    chmod 755 $pkg/openblas-part
    $CC -shared $TMPDIR/init.o $TMPDIR/parts.o -Wl,--whole-archive ${library}/lib/libopenblas.a -Wl,--no-whole-archive \
      -o $pkg/_openblas${cpython.extSuffix}
    whl=$(python3 -I ${./pywheel.py} --name scipy-openblas32 --version ${version} --tag ${cpython.wheelTag} \
      --root $TMPDIR/root --out $TMPDIR/dist \
      --summary "OpenBLAS with LAPACK for numpy and scipy on wasm32-wasi, loaded globally")
    node ${tools.scripts}/wheel.mjs audit --wheel "$whl" --out $out --work $TMPDIR/audit --tag ${cpython.wheelTag} --global
  '';
}
