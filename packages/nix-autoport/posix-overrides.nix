# SPDX-License-Identifier: MIT
# Build choices for the wasi-posix target (libchronolog-posix linked). Platform-wide choices come
# first; the per-package entries are the ones no generic rule covers, each with its reason. They
# came out of porting these packages by hand (Track G) and are the only per-package rules.
final: prev: {
  # Platform: the quantum runtime has no /usr/share, so terminfo is compiled in.
  ncurses = prev.ncurses.overrideAttrs (o: {
    configureFlags = (o.configureFlags or [ ]) ++ [
      "--with-fallbacks=xterm-256color,xterm,vt100,linux,dumb" "--disable-database" "--without-cxx"
      "--without-cxx-binding" "--without-tests" "--without-ada" ];
  });

  # gawk: pipes and system() through popen/system (its VMS/MinGW code path); two-way |& needs
  # fork, which fails with ENOSYS. Extensions need dlopen.
  gawk = prev.gawk.overrideAttrs (o: {
    configureFlags = (o.configureFlags or [ ]) ++ [ "--disable-extensions" ];
    postPatch = (o.postPatch or "") + ''
      sed -i 's/^#if defined(VMS) || defined(__MINGW32__)$/#if defined(VMS) || defined(__MINGW32__) || defined(__wasi__)/' builtin.c io.c
      sed -i 's/= fork()/= chronolog_fork_unavailable()/; s/(fork()/(chronolog_fork_unavailable()/' io.c builtin.c
    '';
    env = (o.env or { }) // { NIX_CFLAGS_COMPILE = "-DPIPES_SIMULATED -include ${./patches/nofork.h}"; };
  });

  # lua 5.4: the POSIX platform (popen, WEXITSTATUS) instead of linux, which wants dlopen.
  lua5_4 = prev.lua5_4.overrideAttrs (o: {
    makeFlags = map (f: if final.lib.hasPrefix "PLAT=" f then "PLAT=posix" else f) o.makeFlags;
  });

  # bc: no flex (the release ships the generated scanner; flex propagates a guest m4, and the guest
  # flex calls fork), and so no readline: bc's configure accepts readline only with flex.
  bc = prev.bc.overrideAttrs (o: {
    buildInputs = [ ];
    propagatedBuildInputs = [ ];
    configureFlags = [ ];
    nativeBuildInputs = builtins.filter (d: (d.pname or "") != "flex") o.nativeBuildInputs;
  });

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
    '';
  });
}
