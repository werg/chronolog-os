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
  packagecache = sources: ''
    mkdir -p subprojects/packagecache
    ${native.lib.concatMapStrings (s: "cp ${s.src} subprojects/packagecache/${s.name}\n") sources}
  '';
in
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

  matplotlib = {
    # matplotlib's own pinned FreeType (with its bundled HarfBuzz, libraqm and SheenBidi) and Qhull,
    # built as static subprojects from the sources its .wrap files name, as upstream wheels are:
    # text renders as upstream's does. No downloads: the sources sit in meson's package cache.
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
    ];
    # The OS renders plots as PNG and SVG (MPLBACKEND=Agg is set for jobs too).
    mesonArgs = [ "--wrap-mode=nodownload" "-DrcParams-backend=Agg" "-Dmacosx=false" ];
    pkgConfigDirs = [ pybind11 ];
  };

  contourpy = {
    # Compiles as is: wasi-libc's pthread stubs make the threaded generator fail only when asked
    # for more than one thread; matplotlib uses the serial one.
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

  pandas = {
    # The build python cannot import the target's numpy; its headers come from the numpy wheel.
    patches = [ ./patches/pandas-numpy-include.patch ];
    mesonProperties = { numpy-include-dir = "@DEPS_SITE@/numpy/_core/include"; };
  };
}
