# SPDX-License-Identifier: MIT
# Build choices for the python-extension class, per nixpkgs attribute, each with its reason. Rules
# for every package (the WASI sysconfigdata, pyext-cc, the meson cross file, no PIC, no threads in
# the interpreter) live in ext.nix and pyext-cc.sh; what is left here is a package's own options.
{ native, ext }:
{
  numpy = {
    # No BLAS/LAPACK library exists for the target: numpy's bundled lapack_lite and its C
    # fallbacks. The interpreter has no threads. No SIMD: the runtime admits no SIMD instructions,
    # so no baseline or dispatched CPU features, Highway, SVML or x86-simd-sort.
    mesonArgs = [ "-Dblas=none" "-Dlapack=none" "-Dallow-noblas=true" "-Duse-ilp64=false"
      "-Ddisable-threading=true" "-Ddisable-optimization=true" "-Ddisable-highway=true"
      "-Ddisable-svml=true" "-Ddisable-intel-sort=true" "-Dcpu-baseline=none" "-Dcpu-baseline-detect=disabled"
      "-Dcpu-dispatch=none" ];
    # nixpkgs' postPatch, without its test-only edit (tests are not shipped).
    postPatch = ''
      substituteInPlace numpy/meson.build --replace-fail 'py.full_path()' "'python'"
    '';
  };

  pandas = {
    # The build python cannot import the target's numpy; its headers come from the numpy wheel.
    patches = [ ./patches/pandas-numpy-include.patch ];
    mesonProperties = { numpy-include-dir = "@DEPS_SITE@/numpy/_core/include"; };
  };
}
