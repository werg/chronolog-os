# SPDX-License-Identifier: MIT
# The OS's Rust 1.90.0 toolchain: mrustc (wasm32-wasip1) and the precompiled Rust 1.90.0
# standard library sysroot (libcore, liballoc, libstd, libtest, libproc_macro, libpanic_unwind,
# libpanic_abort, libcompiler_builtins, libwasi, liblibc, libhashbrown, libgetopts) for wasm32-wasip1.
#
#   rust.mrustcHost  host mrustc + minicargo (used to build the wasm32-wasip1 sysroot)
#   rust.mrustcWasi  mrustc cross-compiled to wasm32-wasip1 with wasi-sdk 34 + zlib + libchronolog-posix
#   rust.sysroot     precompiled Rust 1.90.0 wasm32-wasip1 stdlib (*.rlib, *.rlib.hir, indexed *.rlib.a)
#   rust.tree        bin/mrustc.wasm, lib/ and rust.json: what scripts/build-rust-image.ts packs
#
# Compiled with the same wasi-sdk 34 and wasm32-wasip1-threads flags as packages/nix-autoport/clang
# so /pkg/cc links the sysroot objects directly with user Rust crates with zero ABI mismatch.
{ native }:
let
  sdk = import ../python/wasi-sdk.nix { pkgs = native; };
  rustcVersion = "1.90.0";
  mrustcRev = "a183c7b4726bbc1af1a853172ee52cf107b6af63";

  mrustcUpstream = native.fetchFromGitHub {
    owner = "thepowersgang";
    repo = "mrustc";
    rev = mrustcRev;
    hash = "sha256-OTKYh8jJxvbptyI9kWd2jftaqngevsNzIUe/QprvSHQ=";
  };

  mrustcSrc = native.runCommand "mrustc-wasi-src-${builtins.substring 0 12 mrustcRev}" { } ''
    cp -r ${mrustcUpstream} $out
    chmod -R u+w $out
    cd $out && patch -p1 < ${./mrustc-wasi.patch}
    # The compiler names the time it was built, in itself and in each .hir: the same one for every build
    grep -q 'date -u +' Makefile && sed -i 's/date -u +/date -u -d @1 +/' Makefile
  '';

  rustcSrcTarball = native.fetchurl {
    url = "https://static.rust-lang.org/dist/rustc-${rustcVersion}-src.tar.xz";
    hash = "sha256-a/6t3ZD/2i8GNJKwkr/tklxLjHAVebr0sTFuAhRw2qw=";
  };

  zlibTarball = native.fetchurl {
    url = "https://zlib.net/zlib-1.3.2.tar.gz";
    sha256 = "bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16";
  };

  library = flags: native.stdenv.mkDerivation {
    pname = "chronolog-posix-wasi-sdk-rust";
    version = "0.1.0";
    src = native.lib.fileset.toSource {
      root = ../../wasi-posix;
      fileset = native.lib.fileset.unions [ ../../wasi-posix/Makefile ../../wasi-posix/include ../../wasi-posix/src ];
    };
    dontConfigure = true;
    dontFixup = true;
    preBuild = ''makeFlagsArray+=(CC="${sdk}/bin/clang ${flags}")'';
    makeFlags = [ "AR=${sdk}/bin/llvm-ar" "PREFIX=${placeholder "out"}" ];
    installTargets = [ "install" ];
  };
  posixSingle = library "--target=wasm32-wasip1";
  posixThreads = library "--target=wasm32-wasip1-threads -pthread";

  zlibWasi = native.stdenv.mkDerivation {
    pname = "zlib-wasi-sdk";
    version = "1.3.2";
    src = zlibTarball;
    dontFixup = true;
    configurePhase = ''
      CC="${sdk}/bin/clang --target=wasm32-wasip1 -O2 -DNDEBUG" \
      AR="${sdk}/bin/llvm-ar" CHOST=wasm32-wasip1 \
      ./configure --static --prefix=$out
    '';
    buildPhase = ''make -j''${NIX_BUILD_CORES:-1} libz.a'';
    installPhase = ''make install'';
  };

  # The host mrustc writes the metadata that is committed, so it must answer alike on x86-64 and
  # aarch64. C++ leaves the order in which a call's arguments are evaluated open, and GCC chooses
  # per target; Clang goes left to right everywhere, as in mrustcWasi. `char` is signed on x86 and
  # unsigned on ARM, and Clang would fuse a multiply and an add where the target can.
  mrustcHost = native.clangStdenv.mkDerivation {
    pname = "mrustc-host";
    version = "0.11-${builtins.substring 0 12 mrustcRev}";
    src = mrustcSrc;
    buildInputs = [ native.zlib ];
    dontConfigure = true;
    buildPhase = ''
      jobs=''${NIX_BUILD_CORES:-1}
      make -j$jobs CXX="$CXX" CXXFLAGS_EXTRA="-fsigned-char -ffp-contract=off" bin/mrustc
      make -j$jobs CXX="$CXX" -C tools/minicargo
    '';
    installPhase = ''
      install -Dm755 bin/mrustc $out/bin/mrustc
      install -Dm755 bin/minicargo $out/bin/minicargo
    '';
  };

  mrustcWasi = native.stdenv.mkDerivation {
    pname = "mrustc-wasi";
    version = "0.11-${builtins.substring 0 12 mrustcRev}";
    src = mrustcSrc;
    dontConfigure = true;
    dontFixup = true;
    buildPhase = ''
      jobs=''${NIX_BUILD_CORES:-1}
      make -j$jobs \
        CXX="${sdk}/bin/clang++" \
        AR="${sdk}/bin/llvm-ar" \
        OBJCOPY=true STRIP=true \
        CXXFLAGS_EXTRA="-O2 -DNDEBUG -fexceptions -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false -isystem ${posixSingle}/include -I${zlibWasi}/include -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_SIGNAL" \
        LINKFLAGS="-L${sdk}/share/wasi-sysroot/lib/wasm32-wasip1/eh -L${posixSingle}/lib -L${zlibWasi}/lib -Wl,--max-memory=4294967296 -Wl,-z,stack-size=8388608 -Wl,--stack-first -Wl,--strip-all" \
        LIBS="-lz -lchronolog-posix -lwasi-emulated-mman -lwasi-emulated-process-clocks -lwasi-emulated-signal -lc++ -lc++abi -lunwind" \
        bin/mrustc
    '';
    installPhase = ''
      install -Dm444 bin/mrustc $out/bin/mrustc.wasm
      ${native.nodejs_24}/bin/node -e '
        const m = new WebAssembly.Module(require("fs").readFileSync(process.argv[1]))
        const bad = WebAssembly.Module.imports(m).filter(i => i.module !== "wasi_snapshot_preview1" && i.module !== "wasi_ext")
        if (bad.length) { console.error("imports the OS does not have:", bad); process.exit(1) }
      ' $out/bin/mrustc.wasm
    '';
  };

  sysroot = native.stdenv.mkDerivation {
    pname = "rust-stdlib-wasm32-wasip1";
    version = rustcVersion;
    dontUnpack = true;
    dontConfigure = true;
    dontFixup = true;
    nativeBuildInputs = [ native.gnutar native.xz ];
    buildPhase = ''
      mkdir -p src sysroot
      tar --wildcards -xJf ${rustcSrcTarball} -C src --strip-components=1 \
        'rustc-${rustcVersion}-src/library' \
        'rustc-${rustcVersion}-src/vendor/cfg-if-*' \
        'rustc-${rustcVersion}-src/vendor/getopts-*' \
        'rustc-${rustcVersion}-src/vendor/hashbrown-*' \
        'rustc-${rustcVersion}-src/vendor/libc-*' \
        'rustc-${rustcVersion}-src/vendor/rustc-demangle-*' \
        'rustc-${rustcVersion}-src/vendor/unicode-width-*' \
        'rustc-${rustcVersion}-src/vendor/wasi-*'

      # Disambiguate `mod wasi` vs extern crate `wasi` in Rust 2024 std and enable #[should_panic] via mrustc SJLJ unwind
      sed -i 's/use wasi as imp;/use self::wasi as imp;/' src/library/std/src/sys/fs/mod.rs
      for f in env fd io stdio args pal; do
        sed -i 's/pub use wasi::/pub use self::wasi::/' src/library/std/src/sys/$f/mod.rs
      done
      sed -i 's/pub use wasi::fill_bytes;/pub use self::wasi::fill_bytes;/' src/library/std/src/sys/random/mod.rs
      sed -i 's/&& !cfg!(target_os = "emscripten");/\&\& !cfg!(target_os = "emscripten") \&\& !cfg!(target_os = "wasi");/' src/library/test/src/lib.rs

      mkdir -p src/mrustc-stdlib
      echo '#![no_core]' > src/mrustc-stdlib/lib.rs
      cat > src/mrustc-stdlib/Cargo.toml <<'EOF'
      [package]
      name = "mrustc_standard_library"
      version = "0.0.0"
      [lib]
      path = "lib.rs"
      [dependencies]
      std = { path = "../library/std" }
      panic_unwind = { path = "../library/panic_unwind" }
      panic_abort = { path = "../library/panic_abort" }
      test = { path = "../library/test" }
      rustc-std-workspace-core = { path = "../library/rustc-std-workspace-core" }
      rustc-std-workspace-alloc = { path = "../library/rustc-std-workspace-alloc" }
      rustc-std-workspace-std = { path = "../library/rustc-std-workspace-std" }
      EOF

      cat > cc-wasm32-wasip1 <<'EOF'
      #!/bin/sh
      exec "${sdk}/bin/clang" \
        --target=wasm32-wasip1-threads -pthread \
        -isystem "${posixThreads}/include" \
        -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_MMAN \
        -msimd128 \
        -mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false \
        -ffile-prefix-map=$PWD=/build \
        -Wno-psabi -Wno-attributes -Wno-incompatible-pointer-types -Wno-int-conversion -Wno-unused-value \
        "$@" \
        -ffunction-sections -fdata-sections -Os
      EOF
      chmod +x cc-wasm32-wasip1

      # The metadata keeps the library directories: name them as a sandboxed build sees them
      export MRUSTC_PATH_PREFIX_MAP="$PWD=/build"

      MRUSTC_TARGET_VER=1.90 \
      MRUSTC_PATH=${mrustcHost}/bin/mrustc \
      CC_wasm32_wasip1=$PWD/cc-wasm32-wasip1 \
      STD_ENV_ARCH=wasm32 \
      ${mrustcHost}/bin/minicargo \
        --target wasm32-wasip1 \
        --vendor-dir $PWD/src/vendor \
        --script-overrides ${mrustcSrc}/script-overrides/stable-${rustcVersion}-linux \
        --manifest-overrides ${mrustcSrc}/rustc-${rustcVersion}-overrides.toml \
        --output-dir $PWD/sysroot \
        -j ''${NIX_BUILD_CORES:-1} \
        $PWD/src/mrustc-stdlib

      # Precompile mrustc's libproc_macro into the sysroot so `[lib] proc-macro = true` crates work in-sandbox
      cp -r ${mrustcSrc}/lib/libproc_macro src/libproc_macro
      chmod -R u+w src/libproc_macro
      sed -i '/^\[\[bin\]\]/,$d' src/libproc_macro/Cargo.toml

      MRUSTC_TARGET_VER=1.90 \
      MRUSTC_PATH=${mrustcHost}/bin/mrustc \
      CC_wasm32_wasip1=$PWD/cc-wasm32-wasip1 \
      STD_ENV_ARCH=wasm32 \
      ${mrustcHost}/bin/minicargo \
        --target wasm32-wasip1 \
        --output-dir $PWD/sysroot \
        -j ''${NIX_BUILD_CORES:-1} \
        $PWD/src/libproc_macro
    '';
    installPhase = ''
      mkdir -p $out
      cp sysroot/*.rlib sysroot/*.rlib.hir sysroot/*.rlib.o $out/
      rm -f $out/libmrustc_standard_library.*
      chmod u+w $out/*.rlib.o
      (
        cd $out
        for o in *.rlib.o; do
          ${sdk}/bin/llvm-strip -g "$o"
          ${sdk}/bin/llvm-ar rcsD "''${o%.o}.a" "$o"
          rm -f "$o"
        done
      )
      cp ${./NOTICES.txt} $out/THIRD_PARTY_NOTICES.txt
    '';
  };

  tree = native.runCommand "chronolog-rust-tree" { passthru = { inherit mrustcWasi mrustcHost sysroot; }; } ''
    mkdir -p $out/bin
    cp ${mrustcWasi}/bin/mrustc.wasm $out/bin/mrustc.wasm
    cp -r ${sysroot} $out/lib
    cat > $out/rust.json <<EOF
    { "rustc": "${rustcVersion}", "mrustcRev": "${mrustcRev}", "wasiSdk": "${sdk.version}" }
    EOF
  '';
in {
  inherit sdk zlibWasi mrustcHost mrustcWasi sysroot tree;
}
