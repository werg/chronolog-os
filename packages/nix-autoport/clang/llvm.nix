# SPDX-License-Identifier: MIT
# Clang and LLD built from source as one wasm32-wasip1 program, the OS's /pkg/llvm: llvm-project at
# the commit wasi-sdk 34 is built from (clang 23.1.0, 895aa2c896ad), cross-compiled by wasi-sdk 34
# itself. Same compiler as the one that built the image's CPython, so the OS's `cc` gives the same
# objects, ABI, libc++ and exception handling as the image's own programs and the interpreter.
#
# A multi-call binary (LLVM_TOOL_LLVM_DRIVER_BUILD) picks its tool from argv[0]: clang, clang++,
# wasm-ld, ar, ranlib, nm, objdump, objcopy, strip, size, readelf, c++filt. It starts no processes
# (llvm-wasi.patch); the OS's cc driver (driver.c) runs the link. The recipe follows YoWASP's
# (github.com/YoWASP/clang build.sh), without LTO, assertions or a JS runtime. File modes, the umask
# and malloc are libchronolog-posix's (`posix`).
#
# LLD reads a member of an archive when something needs what the archive's index says it defines
# (llvm-wasi.patch). Upstream it parses all of them first, twice: 864 for libc in every link.
#
#   $out/bin/llvm.wasm         the program (wasi_snapshot_preview1 and the OS's own calls, for file modes)
#   $out/share/licenses/       LLVM's licence files
{ native, sdk, posix }:
let
  inherit (native) lib;
  rev = "895aa2c896ada719451be2e3673c83da8ddf1141";
  upstream = native.fetchFromGitHub {
    owner = "llvm";
    repo = "llvm-project";
    inherit rev;
    hash = "sha256-oDhhffNgZU91gEYeDnXvhwaVdkLUBfoOZAzoPduPP24=";
  };
  # The projects the build reads, without tests and docs, patched for WASI.
  src = native.runCommand "llvm-project-wasi-src-${builtins.substring 0 12 rev}" { } ''
    mkdir -p $out
    for d in llvm clang lld cmake third-party libunwind libc libcxx; do cp -r ${upstream}/$d $out/; done
    chmod -R u+w $out
    for p in llvm clang lld libc libcxx; do rm -rf $out/$p/test $out/$p/unittests; done
    rm -rf $out/{llvm,clang,libc,libcxx}/docs
    cd $out && patch -p1 < ${./llvm-wasi.patch}
  '';
  tools = [ "AR" "CXXFILT" "NM" "OBJCOPY" "OBJDUMP" "READOBJ" "SIZE" ];
  # Every tool LLVM would otherwise configure (and so merge into the multi-call binary).
  offTools = [
    "BUGPOINT" "BUGPOINT_PASSES" "DSYMUTIL" "DXIL_DIS" "GOLD" "LLC" "LLI" "LLVM_AS" "LLVM_AS_FUZZER"
    "LLVM_BCANALYZER" "LLVM_CAT" "LLVM_CFI_VERIFY" "LLVM_CGDATA" "LLVM_CONFIG" "LLVM_COV" "LLVM_CVTRES"
    "LLVM_CXXDUMP" "LLVM_CXXMAP" "LLVM_C_TEST" "LLVM_DEBUGINFOD" "LLVM_DEBUGINFOD_FIND"
    "LLVM_DEBUGINFO_ANALYZER" "LLVM_DIFF" "LLVM_DIS" "LLVM_DIS_FUZZER" "LLVM_DLANG_DEMANGLE_FUZZER"
    "LLVM_DWARFDUMP" "LLVM_DWARFUTIL" "LLVM_DWP" "LLVM_EXEGESIS" "LLVM_EXTRACT" "LLVM_GSYMUTIL"
    "LLVM_IFS" "LLVM_ISEL_FUZZER" "LLVM_ITANIUM_DEMANGLE_FUZZER" "LLVM_JITLINK" "LLVM_JITLISTENER"
    "LLVM_LIBTOOL_DARWIN" "LLVM_LINK" "LLVM_LIPO" "LLVM_LTO2" "LLVM_LTO" "LLVM_MCA"
    "LLVM_MC_ASSEMBLE_FUZZER" "LLVM_MC" "LLVM_MC_DISASSEMBLE_FUZZER" "LLVM_MICROSOFT_DEMANGLE_FUZZER"
    "LLVM_ML" "LLVM_MODEXTRACT" "LLVM_MT" "LLVM_OPT_FUZZER" "LLVM_OPT_REPORT" "LLVM_PDBUTIL"
    "LLVM_PROFDATA" "LLVM_PROFGEN" "LLVM_RC" "LLVM_READTAPI" "LLVM_REDUCE" "LLVM_REMARKUTIL"
    "LLVM_RTDYLD" "LLVM_RUST_DEMANGLE_FUZZER" "LLVM_SHLIB" "LLVM_SIM" "LLVM_SPECIAL_CASE_LIST_FUZZER"
    "LLVM_SPLIT" "LLVM_STRESS" "LLVM_STRINGS" "LLVM_SYMBOLIZER" "LLVM_TLI_CHECKER" "LLVM_UNDNAME"
    "LLVM_XRAY" "LLVM_YAML_NUMERIC_PARSER_FUZZER" "LLVM_YAML_PARSER_FUZZER" "LTO" "OBJ2YAML" "OPT"
    "OPT_VIEWER" "REDUCE_CHUNK_LIST" "REMARKS_SHLIB" "SANCOV" "SANSTATS" "SPIRV_TOOLS"
    "VERIFY_USELISTORDER" "VFABI_DEMANGLE_FUZZER" "XCODE_TOOLCHAIN" "YAML2OBJ"
  ];
  toolFlags = map (t: "-DLLVM_TOOL_LLVM_${t}_BUILD=ON") tools ++ map (t: "-DLLVM_TOOL_${t}_BUILD=OFF") offTools;
  common = [
    "-DLLVM_TARGETS_TO_BUILD=WebAssembly" "-DLLVM_DEFAULT_TARGET_TRIPLE=wasm32-wasip1"
    "-DLLVM_INCLUDE_TESTS=OFF" "-DLLVM_INCLUDE_BENCHMARKS=OFF" "-DLLVM_INCLUDE_EXAMPLES=OFF"
    "-DLLVM_INCLUDE_DOCS=OFF" "-DLLVM_INCLUDE_UTILS=OFF" "-DLLVM_INCLUDE_RUNTIMES=OFF"
    "-DLLVM_BUILD_TOOLS=OFF" "-DLLVM_BUILD_UTILS=OFF" "-DLLVM_BUILD_RUNTIME=OFF"
    "-DLLVM_ENABLE_ZLIB=OFF" "-DLLVM_ENABLE_ZSTD=OFF" "-DLLVM_ENABLE_LIBXML2=OFF"
    "-DLLVM_ENABLE_LIBEDIT=OFF" "-DLLVM_ENABLE_LIBPFM=OFF" "-DLLVM_ENABLE_ASSERTIONS=OFF"
    "-DCLANG_INCLUDE_TESTS=OFF" "-DCLANG_INCLUDE_DOCS=OFF" "-DCLANG_BUILD_EXAMPLES=OFF"
    "-DCLANG_BUILD_TOOLS=OFF" "-DCLANG_ENABLE_STATIC_ANALYZER=OFF" "-DCLANG_ENABLE_ARCMT=OFF"
    "-DCLANG_PLUGIN_SUPPORT=OFF"
  ];
  # Cross flags for the program. wasi-libc's mmap emulation backs LLVM's (unreached) file mappings;
  # clang and lld may need far more than a 64 KiB stack on C++ input.
  cflags = "-isystem ${posix}/include -D_WASI_EMULATED_MMAN";
  ldflags = lib.concatStringsSep " " [
    "-L${posix}/lib" "-Wl,--max-memory=4294967296" "-Wl,-z,stack-size=8388608" "-Wl,--stack-first"
    "-Wl,--strip-all" "$NIX_BUILD_TOP/pwd.o"
  ];
  # For speed: a third less to compile a file than -Os, and a quarter more to download
  optimize = "-O2 -DNDEBUG";
  # After the objects, whose own main comes before the library's
  libraries = "-lchronolog-posix -lwasi-emulated-mman";
in native.stdenv.mkDerivation {
  pname = "chronolog-llvm-wasi";
  version = "23.1.0-${builtins.substring 0 12 rev}";
  inherit src;
  nativeBuildInputs = [ native.cmake native.ninja native.python3 ];
  dontConfigure = true;
  dontFixup = true;
  buildPhase = ''
    runHook preBuild
    jobs=''${NIX_BUILD_CORES:-1}
    # 1. The table generators, for the build machine.
    cmake -G Ninja -S llvm -B $NIX_BUILD_TOP/native -DCMAKE_BUILD_TYPE=Release \
      -DLLVM_ENABLE_PROJECTS=clang ${lib.escapeShellArgs common}
    ninja -C $NIX_BUILD_TOP/native -j$jobs llvm-min-tblgen llvm-tblgen clang-tblgen

    # 2. Clang and LLD for wasm32-wasip1.
    ${sdk}/bin/clang -O2 -c ${../start-directory.c} -o $NIX_BUILD_TOP/pwd.o
    cmake -G Ninja -S llvm -B $NIX_BUILD_TOP/wasm \
      -DCMAKE_TOOLCHAIN_FILE=${sdk}/share/cmake/wasi-sdk-p1.cmake -DWASI_SDK_PREFIX=${sdk} \
      -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS_RELEASE="${optimize}" -DCMAKE_CXX_FLAGS_RELEASE="${optimize}" \
      -DCMAKE_C_FLAGS="${cflags}" -DCMAKE_CXX_FLAGS="${cflags}" \
      -DCMAKE_EXE_LINKER_FLAGS="${ldflags}" \
      -DCMAKE_C_STANDARD_LIBRARIES="${libraries}" -DCMAKE_CXX_STANDARD_LIBRARIES="${libraries}" \
      -DLLVM_NATIVE_TOOL_DIR=$NIX_BUILD_TOP/native/bin -DLLVM_HOST_TRIPLE=wasm32-wasip1 \
      -DLLVM_ENABLE_PROJECTS="clang;lld" -DLLVM_TOOL_LLVM_DRIVER_BUILD=ON \
      -DLLVM_ENABLE_THREADS=OFF -DLLVM_ENABLE_PIC=OFF -DLLVM_BUILD_STATIC=ON \
      -DLLVM_ENABLE_BACKTRACES=OFF -DLLVM_ENABLE_CRASH_OVERRIDES=OFF -DLLVM_ENABLE_PLUGINS=OFF \
      -DLLVM_ENABLE_UNWIND_TABLES=OFF -DLLD_BUILD_TOOLS=OFF \
      -DDEFAULT_SYSROOT=/pkg/clang/lib/sysroot -DCLANG_RESOURCE_DIR=/pkg/clang/lib/resource \
      ${lib.escapeShellArgs common} ${lib.escapeShellArgs toolFlags}
    ninja -C $NIX_BUILD_TOP/wasm -j$jobs llvm-driver
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    install -Dm444 $NIX_BUILD_TOP/wasm/bin/llvm $out/bin/llvm.wasm
    for p in llvm clang lld; do install -Dm444 $p/LICENSE.TXT $out/share/licenses/$p/LICENSE.TXT; done
    # Only calls the OS has: it runs it as any other command.
    ${native.nodejs_24}/bin/node -e '
      const m = new WebAssembly.Module(require("fs").readFileSync(process.argv[1]))
      const bad = WebAssembly.Module.imports(m).filter(i => i.module !== "wasi_snapshot_preview1" && i.module !== "wasi_ext")
      if (bad.length) { console.error("imports the OS does not have:", bad); process.exit(1) }
    ' $out/bin/llvm.wasm
    runHook postInstall
  '';
  passthru = { inherit rev upstream; };
}
