# SPDX-License-Identifier: MIT
# Automatic nixpkgs -> Chronolog OS conversion.
#
#   autoport.wasi.<attr>      converted WASI Preview 1 commands (wasm32-wasip1, `wasi-proc-v3`)
#   autoport.rv64.<attr>      converted static riscv64 Linux executables (run in a reducer machine)
#   autoport.raw.<target>.<attr>  the unconverted nixpkgs build for that target
#   autoport.recipe           what a converted output's identity covers
#
# The WASI target is nixpkgs' own `pkgsCross.wasi32` with a replacement cross stdenv: WASI emulation
# libraries, LLVM setjmp/longjmp over exnref exceptions, a small set of compat headers and weak
# definitions (compat/), checks and threads and NLS off, and runtime-only script interpreters taken
# from the build platform. Nothing here edits a package recipe.
{ nixpkgs, system ? "x86_64-linux", nixpkgsRev ? "unknown", extraCompat ? null, rustWasi ? null }:
let
  lib = import (nixpkgs + "/lib");
  native = import nixpkgs { localSystem = system; };
  compatSrc = builtins.path { path = ./compat; name = "chronolog-wasi-compat-src"; };

  # A POSIX layer (processes, pipes, signals, termios) as headers and a static library plugs in
  # here as `{ include = <dir>; lib = <dir>; libs = [ "name" ... ]; }`: `extraCompat`, or else the
  # sibling packages/wasi-posix (libchronolog-posix) when it exists in this checkout.
  posixHook = let file = ../wasi-posix/default.nix; in
    if extraCompat != null then extraCompat
    else if builtins.pathExists file then
      let drv = import file { pkgs = native; };
      in { include = "${drv}/include"; lib = "${drv}/lib"; libs = [ "chronolog-posix" ]; }
    else null;

  # What a converted output's identity covers, besides nixpkgs and the attribute.
  recipeFiles = [ ./default.nix ./postprocess.mjs ./compat-stubs.json ./cc-wrapper-hook.sh ./configure-hook.sh ./configure-answers.json ./start-directory.c ./rust/crates.sh ]
    ++ lib.filesystem.listFilesRecursive ./compat ++ lib.filesystem.listFilesRecursive ./patches ++ [ ./posix-overrides.nix ];
  overlaySha256 = builtins.hashString "sha256" (lib.concatMapStrings (f:
    "${lib.removePrefix (toString ./.) (toString f)}:${builtins.hashFile "sha256" f}\n") recipeFiles
    + lib.optionalString (posixHook != null) "posix:${toString (posixHook.include or "")}:${toString (posixHook.lib or "")}:${toString (posixHook.libs or [ ])}\n");

  # Exceptions in the standard encoding (exnref), for C++ and for setjmp/longjmp.
  ehCflags = [ "-fwasm-exceptions" "-mllvm" "-wasm-use-legacy-eh=false" ];
  sjljCflags = ehCflags ++ [ "-mllvm" "-wasm-enable-sjlj" ];
  # `posix`: link libchronolog-posix (target wasi-posix) instead of compat/. Its headers come first:
  # they replace wasi-libc's signal, wait, spawn and termios placeholders and include the rest with
  # #include_next. The library defines getpid, signal and raise (CONTRACT.md), so the emulated
  # ones are not requested, and maps memory and files (src/mman.c). setjmp still needs Wasm exception handling,
  # as on plain wasi.
  wasiCflags = posix: (if posix
    then [ "-D_WASI_EMULATED_PROCESS_CLOCKS" ]
    else [ "-D_WASI_EMULATED_SIGNAL" "-D_WASI_EMULATED_PROCESS_CLOCKS" "-D_WASI_EMULATED_GETPID" "-D_WASI_EMULATED_MMAN" ])
  ++ [
    # Strict -std= modes hide POSIX declarations that wasi-libc defines; Linux code gets them from
    # feature macros keyed on __linux__.
    "-D_DEFAULT_SOURCE" "-Wno-macro-redefined"
    # wasi-libc has mempcpy; tzcode-style headers otherwise declare a static one that conflicts.
    "-DHAVE_MEMPCPY=1" "-D__STDC_ISO_10646__=201206L"
    "-D__unix__=1"
  ] ++ lib.optionals posix [ "-DCHRONOLOG_POSIX=1" "-isystem" "${posixHook.include}" ]
  ++ lib.optionals (!posix) [ "-isystem" "${compatSrc}/wrap" "-idirafter" "${compatSrc}/include" ] ++ sjljCflags;
  wasiLdflags = posix:
    lib.optionals posix ([ "-L${posixHook.lib}" ] ++ map (l: "-l${l}") (posixHook.libs or []))
    # printf and scanf of long double trap without wasi-libc's separate archive (5 KiB).
    ++ [ "-lc-printscan-long-double" "-lwasi-emulated-signal" "-lwasi-emulated-process-clocks" ]
    ++ lib.optionals (!posix) [ "-lwasi-emulated-getpid" "-lwasi-emulated-mman" ] ++ [ "-lsetjmp" "-lunwind" ]
    ++ [ "--wrap=__wasi_proc_exit" "--wrap=__wasilibc_nocwd_openat_nomode" ]
    # wasi-libc's own directory is text that it puts before every path; the kernel keeps the process's (wasi-posix/src/directory.c)
    ++ lib.optionals posix [ "--wrap=chdir" "--wrap=getcwd" "--wrap=__wasilibc_find_relpath_alloc" ]
    # wasm-ld's default 64 KiB stack overflows silently into data for programs written for Linux's
    # 8 MiB (nixpkgs' tinyxxd traps on --version); match Linux.
    ++ [ "-z" "stack-size=8388608" ];

  # Configure answers for things gnulib cannot probe when cross compiling to WASI. WASI locales are
  # C/UTF-8 only, and there is no mount table (compat's setmntent fails with ENOENT).
  configureCache = {
    gt_cv_locale_fake = "yes";
    fu_cv_sys_mounted_getmntent1 = "yes";
    enable_threads = "no";
    enable_nls = "no";
  };
  # With libchronolog-posix: its sigaction and sigprocmask are POSIX signals (readline, bash), and
  # its posix_spawnp runs only /pkg packages, so a script without #! is never executed and gnulib
  # need not replace posix_spawnp with a fork-based copy (its cross-compiling guess is "no").
  # configure-answers.json holds what the configure tests of findutils and coreutils answer when their
  # programs really run in wasi-proc-v3, where that differs from gnulib's cross-compiling guess: a
  # wrong guess adds a replacement that costs size, and in findutils' case broke fchdir.
  posixConfigureCache = {
    bash_cv_signal_vintage = "posix";
    gl_cv_func_posix_spawnp_secure_exec = "yes";
  } // builtins.fromJSON (builtins.readFile ./configure-answers.json);
  # Exported from the compiler's setup hook so structured-attrs builds see them too.
  configureExports = posix: lib.concatStrings (lib.mapAttrsToList (k: v: "export ${k}=${lib.escapeShellArg v}\n")
    (configureCache // lib.optionalAttrs posix posixConfigureCache));

  # Runtime-only script interpreters (wrapper scripts, *-config scripts) come from the build
  # platform. The converter drops scripts from bin/, so these are never executed in the guest.
  # tzdata is platform-independent data; packages only embed its path.
  pruneNames = [ "bash" "bashNonInteractive" "bashInteractive" "runtimeShellPackage" "coreutils"
    "gnugrep" "gnused" "gawk" "perl" "python3" "tzdata" ];
  prune = keep: final: prev: lib.genAttrs (lib.filter (n: n != keep && prev ? ${n}) pruneNames)
    (n: prev.buildPackages.${n});

  wasiSet = { posix ? false }: keep: import nixpkgs {
    localSystem = system;
    crossSystem = lib.systems.examples.wasi32;
    config.allowUnsupportedSystem = true;
    config.replaceCrossStdenv = { buildPackages, baseStdenv }:
      let
        compatLib = baseStdenv.mkDerivation {
          name = "chronolog-wasi-compat";
          src = compatSrc;
          dontConfigure = true;
          buildPhase = ''
            $CC -O2 -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_DEFAULT_SOURCE \
              -isystem wrap -idirafter include -c compat.c -o compat.o
            $CC -O2 -DWASI_ALONE -c ${../wasi-posix/src/openat.c} -o openat.o
            $CC -O2 -c ${./start-directory.c} -o start-directory.o
            $AR rcs libchronolog-wasi-compat.a compat.o openat.o start-directory.o
          '';
          installPhase = "install -Dm444 libchronolog-wasi-compat.a $out/lib/libchronolog-wasi-compat.a";
        };
        # wasm-ld rejects --undefined-version, which nixpkgs adds for lld >= 17, and options about
        # ELF files and shared libraries, which builds pass without asking the linker first.
        realLd = "${baseStdenv.cc.bintools.bintools}/bin/wasm32-unknown-wasip1-wasm-ld";
        ldFilter = buildPackages.writeShellScriptBin "wasm-ld" ''
          args=()
          while [ $# -gt 0 ]; do
            case "$1" in
              --undefined-version | --as-needed | --no-as-needed | --hash-style=* | --version-script=* | \
              --dynamic-list=* | --enable-new-dtags | --disable-new-dtags | -Bsymbolic | -Bsymbolic-functions | \
              --warn-common | --sort-common* | --copy-dt-needed-entries | --no-copy-dt-needed-entries | \
              --exclude-libs=* | --rpath=* | -rpath=* | --export-dynamic-symbol=* | -zrelro | -znow | -znoexecstack | -zdefs) ;;
              --version-script | --dynamic-list | --exclude-libs | -rpath | --rpath | -rpath-link | -soname | -h) shift ;;
              -z) case "$2" in stack-size=*) args+=("$1" "$2") ;; esac; shift ;;
              *) args+=("$1") ;;
            esac
            shift
          done
          exec ${realLd} "''${args[@]}"
        '';
        # nixpkgs builds libc++ for WebAssembly without exceptions, threads or <filesystem>. This one
        # has all three: exceptions as above, and wasi-libc's single-threaded pthreads (locks that
        # never wait; starting a thread fails, so std::thread throws std::system_error).
        libcxx = baseStdenv.cc.libcxx.overrideAttrs (o: {
          src = buildPackages.runCommand "libcxx-libunwind-src" { } ''
            cp -r ${o.src} $out
            chmod u+w $out
            cp -r ${buildPackages.llvmPackages.libunwind.src or buildPackages.llvmPackages.libunwind.monorepoSrc}/libunwind $out/libunwind
          '';
          env = (o.env or { }) // { NIX_CFLAGS_COMPILE = toString ((o.env.NIX_CFLAGS_COMPILE or [ ]) ++ [ "-fexceptions" ] ++ ehCflags); };
          cmakeFlags = o.cmakeFlags ++ [
            "-DLIBCXX_ENABLE_EXCEPTIONS=ON" "-DLIBCXXABI_ENABLE_EXCEPTIONS=ON"
            "-DLIBCXX_ENABLE_THREADS=ON" "-DLIBCXX_HAS_PTHREAD_API=ON" "-DLIBCXXABI_ENABLE_THREADS=ON" "-DLIBCXXABI_HAS_PTHREAD_API=ON"
            "-DLIBCXX_ENABLE_FILESYSTEM=ON"
            "-DLIBCXXABI_LIBUNWIND_INCLUDES=../../libunwind/include"
          ];
          # Its assertions name source files. As in cc-wrapper-hook.sh, which this is built without.
          preConfigure = (o.preConfigure or "") + "\n" + ''
            NIX_CFLAGS_COMPILE+=" -ffile-prefix-map=$NIX_BUILD_TOP=/build"
          '';
          # The WebAssembly unwinder is one file: the engine unwinds, this keeps the personality state.
          postInstall = (o.postInstall or "") + ''
            $CC -O2 ${toString ehCflags} -DNDEBUG -D_LIBUNWIND_HIDE_SYMBOLS -I../../libunwind/include -c ../../libunwind/src/Unwind-wasm.c -o Unwind-wasm.o
            $AR rcs $out/lib/libunwind.a Unwind-wasm.o
          '';
        });
        cc = (baseStdenv.cc.override { inherit libcxx; }).overrideAttrs (o: {
          postFixup = (o.postFixup or "") + "\n" + ''
            cp ${./cc-wrapper-hook.sh} $out/nix-support/cc-wrapper-hook
            sed -i 's/-fno-exceptions//' $out/nix-support/cc-cflags
            echo -L${libcxx}/lib >> $out/nix-support/cc-ldflags
            echo ${lib.escapeShellArgs (wasiCflags posix)} -B${ldFilter}/bin >> $out/nix-support/cc-cflags
            echo ${lib.escapeShellArgs (wasiLdflags posix)} ${lib.optionalString (!posix) "-L${compatLib}/lib -u chronolog_start_directory --wrap=chmod --wrap=fchmod -lchronolog-wasi-compat"} >> $out/nix-support/cc-ldflags
            printf %s ${lib.escapeShellArg (configureExports posix)} >> $out/nix-support/setup-hook
            cat ${./configure-hook.sh} >> $out/nix-support/setup-hook
          '';
        });
      in buildPackages.addAttrsToDerivation { doCheck = false; doInstallCheck = false; }
           (baseStdenv.override { inherit cc; allowedRequisites = null; });
    # Tools of the build platform that differ from the cached ones only in something they take from the
    # target, such as elfutils' demangler or the pkg-config of meson's own tests: they, and what uses
    # them, would be built and tested here.
    overlays = [ (final: prev: lib.optionalAttrs (prev.stdenv.hostPlatform.isLinux && prev.stdenv.targetPlatform.isWasm)
      { inherit (native) meson elfutils doxygen graphviz; }) ];
    # The build platform's tools come last, so that none of these changes is made to them.
    crossOverlays = [ (wasiChoices posix) ] ++ lib.optional posix (import ./posix-overrides.nix)
      ++ [ (prune keep) ];
  };

  # Build-option choices (never source patches) for libraries many commands need. Each turns off a
  # feature that needs processes, NLS or man pages that cross builds omit.
  wasiChoices = posix: final: prev: {
    # gzip built this way takes its mode from its name; nixpkgs installs shell scripts for these.
    gzip = prev.gzip.overrideAttrs (o: {
      env = (o.env or { }) // { NIX_CFLAGS_COMPILE = toString [ (o.env.NIX_CFLAGS_COMPILE or "") "-DGNU_STANDARD=0" ]; };
      postInstall = (o.postInstall or "") + "\nfor name in gunzip uncompress zcat; do ln -sf gzip $out/bin/$name; done\n";
    });
    # bzip2recover prints with %Lu, which only glibc knows; musl's printf fails and it stops.
    bzip2 = prev.bzip2.overrideAttrs (o: { postPatch = (o.postPatch or "") + "\nsubstituteInPlace bzip2recover.c --replace-fail '%Lu' '%llu'\n"; });
    # zstd starts a pool of threads for its input and output otherwise, and ends when it cannot.
    zstd = prev.zstd.overrideAttrs (o: { cmakeFlags = (o.cmakeFlags or [ ]) ++ [ "-DZSTD_MULTITHREAD_SUPPORT=OFF" ]; });
    # Otherwise ten more copies of re2c, each with another default for --lang.
    re2c = prev.re2c.overrideAttrs (o: { configureFlags = (o.configureFlags or [ ]) ++ map (l: "--disable-${l}")
      [ "dlang" "golang" "haskell" "java" "js" "ocaml" "python" "rust" "swift" "vlang" "zig" ]; });
    pcre2 = prev.pcre2.overrideAttrs (o: { configureFlags = (o.configureFlags or []) ++ [ "--disable-pcre2grep-callout" ]; });
    # enable_nls = "no" turns NLS off everywhere, and compat/include/libintl.h provides no-op
    # gettext macros; replacing guest gettext avoids cross-building GNU gettext-1.0 for WASI.
    gettext = final.stdenv.mkDerivation {
      pname = "chronolog-wasi-gettext-stub";
      version = prev.gettext.version or "0.0";
      dontUnpack = true;
      dontConfigure = true;
      buildPhase = ''
        $AR rcs libintl.a
        $AR rcs libasprintf.a
      '';
      installPhase = ''
        mkdir -p $out/include $out/lib
        ${lib.optionalString (!posix) "cp ${./compat/include/libintl.h} $out/include/libintl.h"}
        cp libintl.a libasprintf.a $out/lib/
      '';
    };
    # The wrappers are bash scripts that add a compiler's search paths; the guest gets the program.
    # pkg-config is the name a configure script asks for.
    # In the OS the installed libraries are in /usr, where the compiler looks by itself.
    pkgconf = prev.pkgconf-unwrapped.overrideAttrs (o: {
      mesonFlags = (o.mesonFlags or [ ]) ++ [
        "-Dwith-pkg-config-dir=/usr/lib/pkgconfig:/usr/share/pkgconfig"
        "-Dwith-system-includedir=/usr/include"
        "-Dwith-system-libdir=/usr/lib"
      ];
      # Libraries are archives here, so a link names all that one of them needs, as on Windows.
      postPatch = (o.postPatch or "") + ''
        substituteInPlace libpkgconf/personality.c --replace-fail '.name = "default",' '.name = "default", .want_default_static = true,'
      '';
      postInstall = (o.postInstall or "") + "\nln -s pkgconf $out/bin/pkg-config\n";
    });
    pkg-config = prev.pkg-config-unwrapped;
    # nixpkgs picks OpenSSL's target by system and knows none for WebAssembly: the generic 32-bit
    # one, without assembly, threads, coroutines, loadable modules or locked memory.
    openssl = prev.openssl.overrideAttrs (o: {
      configureScript = "./Configure linux-generic32";
      configureFlags = o.configureFlags ++ [ "no-asm" "no-threads" "no-async" "no-dso" "no-secure-memory" ];
    });
    # Cross-compiled libjpeg-turbo omits man pages while keeping a `man` output in nixpkgs.
    libjpeg_turbo = prev.libjpeg_turbo.overrideAttrs (o: {
      postInstall = (o.postInstall or "") + ''
        if [ -n "''${man:-}" ]; then mkdir -p "$man/share/man"; fi
      '';
    });
  };

  rv64Set = keep: import nixpkgs {
    localSystem = system;
    # nixpkgs' own static musl platform (pkgsStatic), so package recipes see isStatic.
    crossSystem = lib.systems.examples.riscv64-musl // { isStatic = true; };
    crossOverlays = [ (prune keep) ];
  };

  sets = { wasi = wasiSet {}; rv64 = rv64Set; }
    // lib.optionalAttrs (posixHook != null) { wasi-posix = wasiSet { posix = true; }; };
  targets = lib.attrNames sets;
  shared = lib.mapAttrs (_: f: f null) sets;
  setFor = target: attr: if lib.elem attr pruneNames then sets.${target} attr else shared.${target};
  isGoDrv = d: (d ? goModules) || ((d ? vendorHash) && lib.any (n: (n.pname or (lib.getName n)) == "go") (d.nativeBuildInputs or []));
  isRustDrv = d: (d ? cargoDeps) && lib.isDerivation d.cargoDeps;
  # Cross-compile pure-Go nixpkgs modules with native Go's built-in wasip1/wasm backend.
  # Strip DWARF/symbol tables (-s -w), disable checks/postInstall hooks that execute the built
  # binary on the host, and flatten bin/wasip1_wasm/* into bin/.
  goWasiDrv = attr:
    let
      d = lib.getAttrFromPath (lib.splitString "." attr) native;
    in d.overrideAttrs (o: {
      env = (o.env or {}) // { GOOS = "wasip1"; GOARCH = "wasm"; CGO_ENABLED = "0"; };
      ldflags = (o.ldflags or []) ++ [ "-s" "-w" ];
      doCheck = false;
      doInstallCheck = false;
      postInstall = ''
        if [ -d "$out/bin/wasip1_wasm" ]; then
          mv "$out/bin/wasip1_wasm"/* "$out/bin/"
          rmdir "$out/bin/wasip1_wasm"
        fi
      '';
    });
  # Cross-compile pure-Rust nixpkgs crates directly with the prebuilt wasm32-wasip1 toolchain
  # from rust-overlay (no from-source cross-rustc build). Reuses nixpkgs' cargoDeps vendor tree.
  # C libraries nixpkgs passes in are not used: a crate builds the C it carries with the plain WASI
  # compiler (Rust links its own wasi-libc), and a feature that needs another library is left out.
  rustFeatures = {
    ripgrep = { default = true; features = [ ]; };   # pcre2: -P says it is not available
    fd = { default = false; features = [ "completions" ]; };   # use-jemalloc
    eza = { default = false; features = [ ]; };   # git (libgit2)
  };
  # fd's unix/windows switches have no third case: the kinds of file WASI's directories name are
  # file, directory, symlink and character device, and --one-file-system stays unavailable. It prints
  # from a second thread while the first one walks; here it walks, then prints.
  rustSource.fd = ''
    cat >> src/filesystem.rs <<'RUST'

    #[cfg(target_os = "wasi")]
    mod wasi {
        use std::fs::FileType;
        pub fn is_char_device(ft: FileType) -> bool { !(ft.is_file() || ft.is_dir() || ft.is_symlink()) }
        pub fn is_block_device(_: FileType) -> bool { false }
        pub fn is_socket(_: FileType) -> bool { false }
        pub fn is_pipe(_: FileType) -> bool { false }
    }
    #[cfg(target_os = "wasi")]
    pub use self::wasi::*;
    RUST
    substituteInPlace src/main.rs --replace-fail "opts.one_file_system" "false"
    substituteInPlace src/walk.rs --replace-fail "SendError, Sender, bounded}" "SendError, Sender, unbounded}" \
      --replace-fail "bounded(2 * config.threads)" "unbounded()" \
      --replace-fail "let receiver = scope.spawn(|| self.receive(rx));" "" \
      --replace-fail "receiver.join().unwrap()" "self.receive(rx)" \
      --replace-fail "scope.spawn(|| exec::job(" "(exec::job(" \
      --replace-fail "handle.join().unwrap()" "handle" \
      --replace-fail "thread::scope(|scope|" "thread::scope(|_|"
  '';
  rustWasiDrv = attr:
    let
      d = lib.getAttrFromPath (lib.splitString "." attr) native;
      pname = d.pname or (lib.getName d);
      version = d.version or (lib.getVersion d);
      subdir = d.buildAndTestSubdir or d.cargoRoot or null;
      choice = rustFeatures.${attr} or { default = !(d.buildNoDefaultFeatures or false); features = d.buildFeatures or [ ]; };
      noDef = !choice.default;
      feats = choice.features;
      cc = native.pkgsCross.wasi32.stdenv.cc;
      start = native.pkgsCross.wasi32.stdenv.mkDerivation {
        name = "chronolog-rust-start.o";
        dontUnpack = true;
        buildPhase = "$CC -O2 -c ${./start-directory.c} -o $out";
        dontInstall = true;
        dontFixup = true;
      };
      extraFlags = d.cargoBuildFlags or [];
    in native.stdenv.mkDerivation {
      pname = "${pname}-wasip1";
      inherit version;
      inherit (d) src cargoDeps;
      patches = d.patches or [];
      postPatch = ''
        bash ${./rust/crates.sh} "$cargoDepsCopy"
        ${rustSource.${attr} or ""}
      '';
      nativeBuildInputs = [ rustWasi native.rustPlatform.cargoSetupHook ];
      dontConfigure = true;
      doCheck = false;
      doInstallCheck = false;
      CARGO_BUILD_TARGET = "wasm32-wasip1";
      CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS = "-C link-arg=${start} -C link-arg=-zstack-size=8388608";
      CC_wasm32_wasip1 = "${cc}/bin/${cc.targetPrefix}cc";
      AR_wasm32_wasip1 = "${cc.bintools}/bin/${cc.targetPrefix}ar";
      CARGO_PROFILE_RELEASE_OPT_LEVEL = "z";
      CARGO_PROFILE_RELEASE_LTO = "thin";
      CARGO_PROFILE_RELEASE_STRIP = "symbols";
      buildPhase = ''
        runHook preBuild
        ${lib.optionalString (subdir != null && subdir != "") ''cd "${subdir}"''}
        cargo build --release --offline --target wasm32-wasip1 \
          ${lib.optionalString noDef "--no-default-features"} \
          ${lib.optionalString (feats != []) "--features ${lib.escapeShellArg (lib.concatStringsSep "," feats)}"} \
          ${lib.escapeShellArgs extraFlags}
        runHook postBuild
      '';
      installPhase = ''
        runHook preInstall
        mkdir -p "$out/bin"
        for f in target/wasm32-wasip1/release/*.wasm; do
          [ -f "$f" ] || continue
          base="$(basename "$f" .wasm)"
          cp "$f" "$out/bin/$base"
        done
        if [ -z "$(ls -A "$out/bin")" ]; then
          echo "rustWasiDrv: no .wasm binaries produced in target/wasm32-wasip1/release" >&2
          exit 1
        fi
        runHook postInstall
      '';
      meta = d.meta or {};
    };
  rawFor = target: attr:
    let
      nativeDrv = lib.attrByPath (lib.splitString "." attr) null native;
    in if target != "rv64" && nativeDrv != null && lib.isDerivation nativeDrv && isGoDrv nativeDrv
      then goWasiDrv attr
      else if target != "rv64" && rustWasi != null && nativeDrv != null && lib.isDerivation nativeDrv && isRustDrv nativeDrv
      then rustWasiDrv attr
      else lib.getAttrFromPath (lib.splitString "." attr) (setFor target attr);

  # The memory in MiB that a command needs, where 64 (every OS command's) is too little for ordinary use.
  commandMemory = {
    xz = 768;       # compressing takes 94 at the default level and 674 at -9
    zstd = 768;     # 110 for 20 MB at -19
    brotli = 768;   # 97 for 6 MB at its default level
  };

  convert = target: attr: let
    drv = rawFor target attr;
    outs = map (o: drv.${o}) (drv.outputs or [ "out" ]);
    binOut = lib.getBin drv;
    tools = if target == "rv64" then [ shared.rv64.stdenv.cc.bintools.bintools ] else [ native.binaryen ];
    format = if target == "rv64" then "rv64" else "wasi";
    strip = lib.optionalString (target == "rv64") "${shared.rv64.stdenv.cc.targetPrefix}strip";
    name = "chronolog-autoport-${target}-${lib.replaceStrings ["."] ["-"] attr}";
    # Without the overlay's hash, so that a change to the overlay optimises only the programs it changes.
    optimized = native.runCommand "${name}-optimized" { nativeBuildInputs = [ native.nodejs_24 ] ++ tools; } ''
      node ${./postprocess.mjs} --target ${format} --variant ${target} --attr ${lib.escapeShellArg attr} \
        --pname ${lib.escapeShellArg (drv.pname or (lib.getName drv))} \
        --version ${lib.escapeShellArg (drv.version or (lib.getVersion drv))} \
        --bin ${binOut} ${lib.concatMapStringsSep " " (o: "--output ${o}") outs} \
        --stubs ${./compat-stubs.json} ${lib.optionalString (strip != "") "--strip ${strip}"} \
        --nixpkgs-rev ${nixpkgsRev} --overlay @overlaySha256@ \
        ${lib.optionalString (commandMemory ? ${attr}) "--memory ${toString commandMemory.${attr}}"} --out "$out"
    '';
  in native.runCommand name {
    passthru = { raw = drv; inherit target attr; pname = drv.pname or (lib.getName drv);
      version = drv.version or (lib.getVersion drv); };
    meta = builtins.removeAttrs (drv.meta or {}) [ "outputsToInstall" ];
  } ''
    cp -r --no-preserve=mode,ownership ${optimized} "$out"
    substituteInPlace "$out/autoport.json" --replace-fail @overlaySha256@ ${overlaySha256}
  '';

  lazy = target: builtins.mapAttrs (name: _: convert target name) shared.${target};

  # Eval-only facts for `check` (no build, no outPath of the package itself).
  names = ds: map (d: d.pname or (lib.getName d)) (lib.filter lib.isDerivation ds);
  info = target: attr: let
    d = rawFor target attr;
    host = (setFor target attr).stdenv.hostPlatform;
    deps = x: lib.filter lib.isDerivation ((x.buildInputs or []) ++ (x.propagatedBuildInputs or []));
    closure = builtins.genericClosure {
      startSet = [ { key = d.name; inherit d; } ];
      operator = x: map (c: { key = c.name; d = c; }) (deps x.d);
    };
    src = if d ? src && lib.isDerivation d.src then d.src.outPath else null;
  in {
    inherit target attr;
    name = d.name;
    pname = d.pname or (lib.getName d);
    version = d.version or (lib.getVersion d);
    available = lib.meta.availableOn host d;
    broken = d.meta.broken or false;
    unfree = !(d.meta.license.free or true);
    platformsDeclared = d.meta ? platforms;
    # Dependencies built for the guest; pruned interpreters come from the build platform instead.
    closure = lib.sort (a: b: a < b) (lib.unique (map (x: x.d.pname or (lib.getName x.d))
      (lib.filter (x: (x.d.stdenv.hostPlatform.config or host.config) == host.config) (lib.tail closure))));
    buildPlatformRuntime = lib.sort (a: b: a < b) (lib.unique (map (x: x.d.pname or (lib.getName x.d))
      (lib.filter (x: (x.d.stdenv.hostPlatform.config or host.config) != host.config) (lib.tail closure))));
    native = lib.sort (a: b: a < b) (lib.unique (names (d.nativeBuildInputs or [])));
    rust = d ? cargoDeps;
    go = d ? goModules || d ? vendorHash && lib.any (n: n == "go") (names (d.nativeBuildInputs or []));
    outputs = d.outputs or [ "out" ];
    inherit src;
  };
in lib.genAttrs targets lazy // {
  info = lib.genAttrs targets (target: builtins.mapAttrs (name: _: info target name) shared.${target});
  raw = lib.genAttrs targets (target: builtins.mapAttrs (name: _: rawFor target name) shared.${target});
  # For attributes nested below the top level (e.g. "luaPackages.foo").
  port = convert;
  recipe = { inherit nixpkgsRev overlaySha256; format = "chronolog-autoport-recipe/v1";
    posix = posixHook != null; goWasip1 = true; rustWasip1 = rustWasi != null; };
  # CPython with statically linked extension modules (python/default.nix): autoport.python.ext.<attr>,
  # autoport.python.image.<name>. Its python.json names what it was built from by store path.
  python = import ./python { inherit native; };
  # The OS's C/C++ toolchain (clang/default.nix): autoport.clang.tree for packages/image,
  # autoport.clang.llvm (Clang + LLD from source, the heavy part), autoport.clang.sysroot.
  clang = import ./clang { inherit native; };
  # The OS's Rust 1.90.0 toolchain (rust-toolchain/default.nix): autoport.rust.tree for
  # packages/image (mrustc.wasm + precompiled Rust 1.90.0 wasm32-wasip1 stdlib sysroot).
  rust = import ./rust-toolchain { inherit native; };
}
