# SPDX-License-Identifier: MIT
# Build choices for the python-extension class, per nixpkgs attribute, each with its reason. Rules
# for every package (the WASI sysconfigdata, pyext-cc, the meson cross file, no PIC, no threads in
# the interpreter) live in ext.nix and pyext-cc.sh; what is left here is a package's own options.
{ native, ext, tools, buildPython }:
let
  # pybind11's pkg-config file, for meson's dependency('pybind11'); headers only.
  pybind11 = "${buildPython}/${buildPython.sitePackages}/pybind11/share/pkgconfig";
  # A meson wrap-file subproject's source, as its .wrap pins it, for subprojects/packagecache.
  wrapSource = name: url: sha256: { inherit name; src = native.fetchurl { inherit url sha256; }; };
  # SSE's functions in Wasm SIMD, as Emscripten ships them (MIT or University of Illinois/NCSA licence).
  sseHeaders = native.linkFarm "emscripten-sse-7.0.5" (native.lib.mapAttrsToList (name: sha256: {
    name = "${name}.h";
    path = native.fetchurl { url = "https://raw.githubusercontent.com/emscripten-core/emscripten/7.0.5/system/include/compat/${name}.h"; inherit sha256; };
  }) {
    xmmintrin = "9d3ebd5ec58e07bc97a788cd0ef21559adcbbc5f11bb779eb1864f45f8d167b9";
    emmintrin = "ca357b61aa173bd5e617bc0b149c0165b57d21210787eeff5367175dfe63c947";
    pmmintrin = "a516eeb25fb87467c9758fcd7fecc3fc4f6c2acdb05284dd9a5e819b3d36fd60";
    tmmintrin = "dee25e8b78bc72d0151dc2465c4ce0bc2961a0c8c1bf360bab7c6ef8d448a35d";
    smmintrin = "7b7b7f1d0754c2366903b2cf224e56f409ff70d7e73a3921042b0fcbb0d53ac3";
    nmmintrin = "a4af1cdcf40486f96abb7107ae9c14f1cb734e55af2141cc84f081806453f98b";
  });
  # numpy's loops are written against its own vector types, which it has for SSE and others but not for
  # Wasm. Here they are SSE's, in Wasm SIMD: without them its loops take one number at a time.
  sse = native.lib.concatStringsSep " " ([ "-isystem${sseHeaders}" ]
    ++ map (name: "-DNPY_HAVE_${name}") [ "SSE" "SSE2" "SSE3" "SSSE3" "SSE41" "SSE42" ]
    ++ map (name: "-D__${name}__") [ "SSE" "SSE2" "SSE3" "SSSE3" "SSE4_1" "SSE4_2" ]);
  # numpy for the target: no threads. numpy knows no processor features for wasm32, so none are asked
  # for or dispatched on, nor SVML or x86-simd-sort; Highway has Wasm SIMD of its own. nixpkgs'
  # postPatch without its test-only edit (tests are not shipped).
  numpyArgs = [ "-Duse-ilp64=false" "-Ddisable-threading=true" "-Dc_args=${sse}" "-Dcpp_args=${sse}"
    "-Ddisable-svml=true" "-Ddisable-intel-sort=true" "-Dcpu-baseline=none"
    "-Dcpu-baseline-detect=disabled" "-Dcpu-dispatch=none" ];
  numpyPostPatch = ''
    substituteInPlace numpy/meson.build --replace-fail 'py.full_path()' "'python'"
    # A sum of eight running sums, which the compiler puts into vectors once it knows the distance of
    # the numbers: the same additions in the same order
    python3 -I - <<'EOF'
    import pathlib, re
    p = pathlib.Path("numpy/_core/src/umath/loops_utils.h.src")
    s = p.read_text()
    loops = re.findall(r"        for \(i = 8; i < n - \(n % 8\); i \+= 8\) \{\n.*?\n        \}\n", s, re.S)
    real = [loop for loop in loops if "@trf@" in loop]
    assert len(real) == 1 and s.count(real[0]) == 1, "numpy's pairwise sum moved"
    near = real[0].replace("stride", "(npy_intp)sizeof(@dtype@)")
    p.write_text(s.replace(real[0], "        if (stride == sizeof(@dtype@)) {\n" + near + "        }\n        else {\n" + real[0] + "        }\n"))
    EOF
    # exp, log, sin, cos, tanh and sorting by vectors, which numpy has for other processors only
    mkdir "$TMPDIR/simd" && cp ${./numpy_simd_math.c} "$TMPDIR/simd/numpy_simd_math.c" && cp ${./numpy_simd_sort.cpp} "$TMPDIR/simd/numpy_simd_sort.cpp"
    python3 -I ${./numpy_simd.py} ${native.musl.src} "$TMPDIR/simd"
    # An option that did not arrive would leave numpy slow, and say nothing
    sed -i '1i #ifndef __SSE4_2__\n#error "numpy is built without its vector types"\n#endif' numpy/_core/src/common/simd/simd.h
  '';
  packagecache = sources: ''
    mkdir -p subprojects/packagecache
    ${native.lib.concatMapStrings (s: "cp ${s.src} subprojects/packagecache/${s.name}\n") sources}
  '';
in
{
  numpy = {
    # The static image's numpy (a test vehicle): it cannot load a shared BLAS, so numpy's bundled
    # lapack_lite and its C fallbacks.
    mesonArgs = [ "-Dblas=none" "-Dlapack=none" "-Dallow-noblas=true" ] ++ numpyArgs;
    postPatch = numpyPostPatch;
  };

  numpy-wheel = {
    # The shipped numpy: BLAS, CBLAS and LAPACK from the scipy-openblas32 wheel, as scipy uses, so
    # one library serves both and numpy's matmul and linalg use blocked GEMM instead of naive loops
    # and lapack_lite. numpy's meson.build looks for the `scipy-openblas` pkg-config package first;
    # its file has no libraries, so the calls stay imports that the globally loaded library
    # resolves. numpy loads it before its extensions (_distributor_init_local) and requires it.
    mesonArgs = [ "-Dblas=openblas" "-Dlapack=openblas" "-Dallow-noblas=false" ] ++ numpyArgs;
    pkgConfigDirs = [ "$DEPS_SITE/scipy_openblas32/lib/pkgconfig" ];
    postPatch = numpyPostPatch + ''
      cat > numpy/_distributor_init_local.py <<'EOF'
      # Chronolog OS: BLAS and LAPACK come from scipy-openblas32, loaded globally before numpy's
      # extension modules, which import its functions.
      import scipy_openblas32
      scipy_openblas32.load()
      EOF
      python3 -I - <<'EOF'
      import pathlib, re
      p = pathlib.Path("pyproject.toml")
      s, n = re.subn(r'(?m)^(requires-python = .*\n)', r'\1dependencies = ["scipy-openblas32"]\n', p.read_text(), count=1)
      assert n == 1 and s.count("\ndependencies = [") == 1, "numpy's [project] table moved"
      p.write_text(s)
      # LAPACK and BLAS subroutines return nothing (the Fortran ABI, which scipy-openblas32 exports);
      # numpy declares them returning fortran_int, a type a wasm module cannot import them with.
      p = pathlib.Path("numpy/linalg/umath_linalg.cpp")
      s, n = re.subn(r'extern "C" fortran_int\n(FNAME\(\w+\))', r'extern "C" void\n\1', p.read_text())
      s, k = re.subn(r'static fortran_int copy\(([^{]*)\{ return (FNAME\(\w+\)\(n, sx, incx,\s*sy, incy\);)', r'static void copy(\1{ \2', s)
      # Its getrf wrappers returned the routine's result: they return the info argument instead.
      s, g = re.subn(r'\n return LAPACK\(([sdcz]getrf)\)\(m, n, a, lda, ipiv, info\);\n', r'\n LAPACK(\1)(m, n, a, lda, ipiv, info);\n return *info;\n', s)
      assert n == 48 and k == 4 and g == 4, ("umath_linalg's LAPACK declarations moved", n, k, g)
      p.write_text(s)
      p = pathlib.Path("numpy/linalg/lapack_litemodule.c")
      s, n = re.subn(r'extern fortran_int (FNAME\((?:dgelsd|zgelsd|dgeqrf|zgeqrf|dorgqr|zungqr)\))', r'extern void \1', p.read_text())
      s, k = re.subn(r'lapack_lite_status =\s*\n(\s*)FNAME\(', r'lapack_lite_status = 0;\n\1FNAME(', s)
      assert n == 6 and k == 6, ("lapack_lite's LAPACK declarations moved", n, k)
      p.write_text(s)
      EOF
    '';
  };

  matplotlib = {
    # matplotlib's own pinned FreeType (with its bundled HarfBuzz, libraqm and SheenBidi) and Qhull,
    # built as static subprojects from the sources its .wrap files name, as upstream wheels are:
    # text renders as upstream's does. No downloads: the sources sit in meson's package cache, and
    # are unpacked and patched here so their scripts' `#!/usr/bin/env python3` can be rewritten
    # (HarfBuzz runs gen-hb-version.py at configure time; the sandbox has no /usr/bin/env).
    extraPostPatch = packagecache [
      (wrapSource "freetype-2.14.3.tar.xz" "https://download.savannah.nongnu.org/releases/freetype/freetype-2.14.3.tar.xz"
        "36bc4f1cc413335368ee656c42afca65c5a3987e8768cc28cf11ba775e785a5f")
      (wrapSource "harfbuzz-14.1.0.tar.xz" "https://github.com/harfbuzz/harfbuzz/releases/download/14.1.0/harfbuzz-14.1.0.tar.xz"
        "ee0eb3a1da2c5a28147f12dff55f6c7d60aeeeb29ac7ef334eabe84c8476c105")
      (wrapSource "libraqm-0.10.5.tar.gz" "https://github.com/HOST-Oman/libraqm/archive/v0.10.5/libraqm-0.10.5.tar.gz"
        "7f3dd21b4b3bd28a36f2c911d31d91a9d69341697713923ef1aac65d56ebcafd")
      (wrapSource "qhull-8.0.2.tgz" "https://github.com/qhull/qhull/archive/v8.0.2/qhull-8.0.2.tar.gz"
        "8774e9a12c70b0180b95d6b0b563c5aa4bea8d5960c15e18ae3b6d2521d64f8b")
      (wrapSource "sheenbidi-3.0.0.tar.gz" "https://github.com/Tehreer/SheenBidi/archive/refs/tags/v3.0.0/sheenbidi-3.0.0.tar.gz"
        "86c56014034739ba39a24c23eb00323b0bf6f737354f665786015fca842af786")
    ] + ''
      meson subprojects download
      patchShebangs subprojects
    '';
    # The OS renders plots as PNG and SVG (MPLBACKEND=Agg is set for jobs too).
    mesonArgs = [ "--wrap-mode=nodownload" "-DrcParams-backend=Agg" "-Dmacosx=false" ];
    pkgConfigDirs = [ pybind11 ];
  };

  contourpy = {
    # wasi-libc's pthread stubs make the threaded generator fail only when asked for more than one
    # thread; matplotlib uses the serial one. contourpy builds with -Werror, which its CI compilers
    # pass and clang 23 does not (-Wunused-template in pybind11's headers).
    mesonArgs = [ "-Dwerror=false" ];
    pkgConfigDirs = [ pybind11 ];
  };

  pillow = {
    # PNG (zlib, which the interpreter exports) and Pillow's own formats; no JPEG, TIFF, WebP,
    # AVIF, JPEG 2000, colour management, quantizer, XCB or FreeType text (matplotlib draws its
    # own text). No guessing of host library paths.
    cLibs = [ tools.zlib ];
    configSettings = map (f: "-C${f}=disable") [ "platform-guessing" "jpeg" "tiff" "freetype" "raqm"
      "lcms" "webp" "jpeg2000" "imagequant" "xcb" "avif" ];
  };

  scipy = {
    # No Fortran compiler for the target: scipy without scipy.odr (its last Fortran code). BLAS and
    # LAPACK from the scipy-openblas32 wheel: its pkg-config file has no libraries, so the calls stay
    # imports, and scipy loads the library globally before its extensions (_distributor_init_local,
    # and a requirement on scipy-openblas32 so pip installs it). Pythran's C++ is not used: scipy's
    # Python and Cython fallbacks.
    mesonArgs = [ "-D_without-fortran=true" "-Dblas=scipy-openblas" "-Dlapack=scipy-openblas"
      "-Duse-pythran=false" ];
    # Long link lines go through response files above 16 KB, and pyext-cc filters GNU ld options
    # (--version-script, --allow-shlib-undefined) only from its arguments, not from inside a
    # response file (unuran_wrapper's link). 100 KB stays under Linux's 128 KB limit on one argument
    # (ninja runs each command as `sh -c <command>`). Keep going past a failed unit, so one build
    # reports every failure.
    env = { MESON_RSP_THRESHOLD = "100000"; };
    configSettings = [ "-Ccompile-args=-k0" ];
    mesonProperties = { numpy-include-dir = "@DEPS_SITE@/numpy/_core/include"; };
    pkgConfigDirs = [ pybind11 "$DEPS_SITE/numpy/_core/lib/pkgconfig" "$DEPS_SITE/scipy_openblas32/lib/pkgconfig" ];
    extraPostPatch = ''
      cat > scipy/_distributor_init_local.py <<'EOF'
      # Chronolog OS: BLAS and LAPACK come from scipy-openblas32, loaded globally before scipy's
      # extension modules, which import its functions.
      import scipy_openblas32
      scipy_openblas32.load()
      EOF
      python3 -I - <<'EOF'
      import pathlib, re
      p = pathlib.Path("pyproject.toml")
      s, n = re.subn(r"(?m)^dependencies = \[\n", 'dependencies = [\n    "scipy-openblas32",\n', p.read_text(), count=1)
      assert n == 1, "scipy's dependencies list moved"
      p.write_text(s)
      # scipy takes a library called scipy-openblas to have a prefix on its names and gives _fblas and
      # _flapack functions of the plain names that call those. Ours has no prefix, so each called
      # itself and never ended: leave them out, and the modules import the library's.
      p = pathlib.Path("scipy/_build_utils/meson.build")
      s = p.read_text()
      assert s.count("uses_accelerate or blas_name == 'scipy-openblas'") == 2, "scipy's BLAS forwarders moved"
      p.write_text(s.replace("uses_accelerate or blas_name == 'scipy-openblas'", "uses_accelerate"))
      # wasi-libc has only round-to-nearest, so its fenv.h names no other rounding mode. The test
      # helper scipy.special._test_internal names two; give them values fesetround() refuses, so
      # its have_fenv() answers False and the rounding tests skip.
      p = pathlib.Path("scipy/special/meson.build")
      old = "py3.extension_module('_test_internal',\n  [cython_gen.process('_test_internal.pyx'), 'dd_real_wrappers.cpp'],\n"
      assert p.read_text().count(old) == 1, "scipy.special._test_internal moved"
      p.write_text(p.read_text().replace(old, old + "  c_args: ['-DFE_UPWARD=0x800', '-DFE_DOWNWARD=0x400'],\n"))
      # No threads: ducc's FFT runs on the calling thread (its threading would register
      # pthread_atfork, which a single-threaded libc does not have), and with scalar code.
      p = pathlib.Path("scipy/fft/_duccfft/meson.build")
      assert p.read_text().startswith("duccfft_args = []\n"), "scipy's duccfft arguments moved"
      p.write_text(p.read_text().replace("duccfft_args = []\n",
        "duccfft_args = ['-DDUCC0_NO_LOWLEVEL_THREADING', '-DDUCC0_NO_SIMD']\n", 1))
      # HiGHS reaches its executor's thread_local pointers from other files through a TLS wrapper
      # whose initializer is a weak undefined function, an import no module provides. Its Windows
      # path keeps them private to one file behind accessor functions; take that path here too.
      for f in ["subprojects/highs/highs/parallel/HighsTaskExecutor.h", "subprojects/highs/highs/parallel/HighsTaskExecutor.cpp"]:
        p = pathlib.Path(f)
        assert p.read_text().count("#ifdef _WIN32\n") == 1, f + " moved"
        p.write_text(p.read_text().replace("#ifdef _WIN32\n", "#if defined(_WIN32) || defined(__wasi__)\n"))
      # LAPACK subroutines return nothing and take no hidden string lengths (the ABI scipy-openblas32
      # exports and cython_lapack declares): a wasm module cannot import a function with another type.
      p = pathlib.Path("scipy/linalg/src/_common_array_utils.hh")
      s, n = re.subn(r'(?m)^CBLAS_INT\n(BLAS_FUNC\([sdcz]get(?:rf|ri)\))', r'void\n\1', p.read_text())
      assert n == 8, ("scipy's getrf and getri declarations moved", n)
      p.write_text(s)
      p = pathlib.Path("scipy/optimize/_trlib/trlib_private.h")
      s = p.read_text()
      decl, call = "CBLAS_INT *ldb, int);", "&ldb_, 1);"
      assert s.count(decl) == 1 and s.count(call) == 1, "trlib's dlagtm moved"
      p.write_text(s.replace(decl, "CBLAS_INT *ldb);").replace(call, "&ldb_);"))
      EOF
    '';
  };

  pandas = {
    # The build python cannot import the target's numpy; its headers come from the numpy wheel.
    patches = [ ./patches/pandas-numpy-include.patch ];
    mesonProperties = { numpy-include-dir = "@DEPS_SITE@/numpy/_core/include"; };
  };
}
