# SPDX-License-Identifier: MIT
# Build choices for the wasi-posix target (libchronolog-posix linked). Platform-wide choices come
# first; the per-package entries are the ones no generic rule covers, each with its reason. They
# came out of porting these packages by hand (Track G) and are the only per-package rules.
# `bin`: where the runtime has its commands. `hasFork`: whether it has fork.
{ bin, hasFork }: final: prev: {
  # diff3 has the shell run "diff", and the shell's own diff has fewer options than this package's.
  diffutils = prev.diffutils.overrideAttrs (o: { makeFlags = (o.makeFlags or [ ]) ++ [ "gdiff=${bin}/diff" ]; });

  # Platform: the quantum runtime has no /usr/share, so terminfo is compiled in.
  ncurses = prev.ncurses.overrideAttrs (o: {
    configureFlags = (o.configureFlags or [ ]) ++ [
      "--with-fallbacks=xterm-256color,xterm,vt100,linux,dumb" "--disable-database" "--without-cxx"
      "--without-cxx-binding" "--without-tests" "--without-ada" ];
  });

  # gawk: extensions need dlopen. Without fork its pipes and system() go through popen and system, as on
  # VMS and MinGW; a two-way pipe (|&) then fails with ENOSYS.
  gawk = prev.gawk.overrideAttrs (o: {
    configureFlags = (o.configureFlags or [ ]) ++ [ "--disable-extensions" ];
  } // final.lib.optionalAttrs (!hasFork) {
    postPatch = (o.postPatch or "") + ''
      sed -i 's/^#if defined(VMS) || defined(__MINGW32__)$/#if defined(VMS) || defined(__MINGW32__) || defined(__wasi__)/' builtin.c io.c
    '';
    env = (o.env or { }) // { NIX_CFLAGS_COMPILE = toString [ (o.env.NIX_CFLAGS_COMPILE or "") "-DPIPES_SIMULATED" ]; };
  });

  # lua: the POSIX platform (popen, WEXITSTATUS) instead of linux, which wants dlopen, or generic.
  lua5_1 = prev.lua5_1.overrideAttrs (o: { makeFlags = map (f: if final.lib.hasPrefix "PLAT=" f then "PLAT=posix" else f) o.makeFlags; });
  lua5_2 = prev.lua5_2.overrideAttrs (o: { makeFlags = map (f: if final.lib.hasPrefix "PLAT=" f then "PLAT=posix" else f) o.makeFlags; });
  lua5_3 = prev.lua5_3.overrideAttrs (o: { makeFlags = map (f: if final.lib.hasPrefix "PLAT=" f then "PLAT=posix" else f) o.makeFlags; });
  lua5_4 = prev.lua5_4.overrideAttrs (o: { makeFlags = map (f: if final.lib.hasPrefix "PLAT=" f then "PLAT=posix" else f) o.makeFlags; });

  # unzip knows Unix systems by name, and includes neither unistd.h nor utime.h for one it does not know.
  unzip = prev.unzip.overrideAttrs (o: {
    env = (o.env or { }) // { NIX_CFLAGS_COMPILE = toString [ (o.env.NIX_CFLAGS_COMPILE or "") "-DSYSV" "-DMODERN" "-DLARGE_FILE_SUPPORT" "-include" "utime.h" ]; };
  });

  # zip and unzip learn that off_t has 64 bits by running a program.
  zip = prev.zip.overrideAttrs (o: {
    env = (o.env or { }) // { NIX_CFLAGS_COMPILE = toString [ (o.env.NIX_CFLAGS_COMPILE or "") "-DLARGE_FILE_SUPPORT" ]; };
  });

  # A drive holds one name for a file, so link() says ENOTSUP; tar then extracts a copy.
  gnutar = prev.gnutar.overrideAttrs (o: { patches = (o.patches or [ ]) ++ [ ./patches/tar-hard-link-copy.patch ]; });

  # xz: no threads (liblzma's threaded encoder reports the missing pthread_create as "Out of
  # memory"); mythread.h then hides its sigprocmask wrapper from wasm, which signals.c needs.
  xz = prev.xz.overrideAttrs (o: {
    configureFlags = (o.configureFlags or [ ]) ++ [ "--disable-threads" ];
    postPatch = (o.postPatch or "") + ''
      substituteInPlace src/common/mythread.h \
        --replace-fail '&& (!defined(__wasm__) || defined(__EMSCRIPTEN__))' '&& (!defined(__wasm__) || defined(__EMSCRIPTEN__) || defined(__wasi__))'
    '';
  });

  # gnumake: static WASI has no dlopen (--disable-load), and wasi-libc declares dirent.d_name as a
  # C99 flexible array member (char d_name[]) so sizeof(d->d_name) is invalid; use offsetof instead.
  gnumake = prev.gnumake.overrideAttrs (o: {
    configureFlags = (o.configureFlags or [ ]) ++ [ "--disable-load" ];
    postPatch = (o.postPatch or "") + ''
      substituteInPlace src/dir.c \
        --replace-fail 'sizeof (*d) - sizeof (d->d_name) + len' 'offsetof (struct dirent, d_name) + len'
      # make starts a simple line such as `mkdir d` or `echo hi` itself, without the shell. Here such
      # commands are built into the shell and no program, so every line goes to the shell. Only the
      # outer call has IFS; the one that splits the shell's own command line must still do that itself.
      substituteInPlace src/job.c --replace-fail 'if (ifs)' 'if (ifs) goto slow; if (ifs)'
      # On status 127 make looks for the shell's file to explain it, and /bin/sh is no file here: it
      # would add "sh: No such file or directory" to the shell's own "command not found".
      substituteInPlace src/job.c --replace-fail 'exit_code == 127 && c->cmd_name' 'exit_code == 127 && 0'
    '' + final.lib.optionalString (!hasFork) ''
      # A command is the directory /pkg/<name> there, which make's own search takes for no program.
      substituteInPlace src/job.c \
        --replace-fail 'cmd = (char *)find_in_given_path (argv[0], p, NULL, 0);' 'cmd = argv[0]; (void)p;' \
        --replace-fail 'posix_spawn (&pid, cmd,' 'posix_spawnp (&pid, cmd,'
    '';
  });

  # perl: nixpkgs cross-builds it with perl-cross, which only compiles its probes. No threads and no
  # loader: the extensions are linked in. The library goes to share/, which the converter carries.
  perl = (prev.perl.override { enableThreading = false; enableCrypt = false; }).overrideAttrs (o: {
    configureFlags = builtins.filter (f: f != "-A" && f != "clear:d_crypt_r") o.configureFlags ++ [
      "-Dprivlib=${placeholder "out"}/share/perl5" "-Darchlib=${placeholder "out"}/share/perl5/arch"
      "-Dsitelib=${placeholder "out"}/share/perl5/site" "-Dsitearch=${placeholder "out"}/share/perl5/site/arch"
      # perl-cross reads sizes and the byte order out of ELF objects, which these are not.
      "-Dbyteorder=1234" "-Dcharsize=1" "-Dshortsize=2" "-Dintsize=4" "-Dlongsize=4" "-Dlonglongsize=8" "-Dptrsize=4"
      "-Ddoublesize=8" "-Dlongdblsize=16" "-Dsizesize=4" "-Dfpossize=16" "-Dlseeksize=8" "-Duidsize=4" "-Dgidsize=4" "-Dtimesize=8"
      # wasi-libc has the C locale alone and writes LC_ALL as musl does, which perl-cross does not probe:
      # perl then takes it for glibc's and panics at start.
      "-Accflags=-DNO_LOCALE"
      # There is no /proc/self/exe: $^X comes from the name perl was started by.
      "-Ud_procselfexe"
      # There are no sockets, and wasi-libc's sockaddr_un has no sun_path.
      "--disable-mod=Socket"
    ];
    # nixpkgs' steps, for the library's new place: no compiler in Config, and no documentation but the
    # messages `use diagnostics` reads. The mini output is for building modules, which is not done here.
    postInstall = ''
      find "$out/share/perl5" \( -name .packlist -o -name '*.pod' ! -name perldiag.pod \) -delete
      sed "/ *libpth =>/c    libpth => ' '," -i "$out"/share/perl5/arch/Config.pm
      substituteInPlace "$out"/share/perl5/arch/Config_heavy.pl \
        --replace-quiet "${final.lib.getDev final.stdenv.cc.libc}" /no-such-path \
        --replace-quiet "${final.stdenv.cc}" /no-such-path \
        --replace-quiet "${final.stdenv.cc.cc}" /no-such-path \
        --replace-quiet "$man" /no-such-path
      # A perl without a loader has no DynaLoader, and programs that have a fallback for their C code
      # (texinfo's makeinfo) still `use` it.
      cat > "$out"/share/perl5/DynaLoader.pm <<'PERL'
      package DynaLoader;
      our $VERSION = '1.56';
      our (@dl_library_path, @dl_shared_objects, @dl_modules);
      sub bootstrap { die "Can't load module $_[0], dynamic loading not available in this perl\n" }
      sub dl_load_file { return }
      sub dl_findfile { return }
      sub dl_error { 'dynamic loading not available in this perl' }
      1;
      PERL
      mkdir -p $mini
    '';
    enableParallelBuilding = true;
    # wasi-libc's clockid_t is a pointer, and Time::HiRes keeps CLOCK_MONOTONIC in an integer. It is
    # given back to clock_gettime as it came, so the address does for a number.
    env = (o.env or { }) // { NIX_CFLAGS_COMPILE = toString [ (o.env.NIX_CFLAGS_COMPILE or "") "-Wno-int-conversion" ]; };
    # perl-cross makes a linked-in extension with `make static`, which leaves its .pm files behind:
    # pm_to_blib copies them to the library. Errno takes the build machine's /usr/include/errno.h
    # where that is in view.
    postPatch = (o.postPatch or "") + ''
      substituteInPlace Makefile --replace-fail 'LINKTYPE=static static' 'LINKTYPE=static pm_to_blib static'
      substituteInPlace ext/Errno/Errno_pm.PL \
        --replace-fail '"$sysroot/usr/include", "$sysroot/usr/local/include",' ""
      # The re extension is a second regex engine under other names. Linked in beside the first,
      # these it has not renamed clash with it.
      for name in add_above_Latin1_folds get_ANYOFHbbm_contents get_ANYOFM_contents \
          populate_anyof_bitmap_from_invlist reg_add_data release_RExC_state set_ANYOF_arg; do
        echo "#define Perl_$name my_$name" >> ext/re/re_top.h
      done
    '';
  });
}
