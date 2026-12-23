// SPDX-License-Identifier: MIT
// Builds what an OS needs for its `nix` command into packages/nix-eval/artifacts: nix.wasm, and the
// nixpkgs revision flake.lock pins, packed (packages/nix-eval/source-tree.mjs), and the program's source
// to publish with it. Needs Nix.
//
//   node scripts/build-nix-eval.mjs [--wasm FILE]   FILE instead of building .#nix-eval; it has no source here
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { NIX_ARTIFACTS, NIX_SOURCE_FILE } from '../packages/nix-eval/index.mjs'
import { packSourceTree } from '../packages/nix-eval/source-tree.mjs'
import { ownedTempDir } from './owned-temp-dir.mjs'

const root = resolve(import.meta.dirname, '..')
// The files these need are loaded together, once; a run that needs others starts again some times
// (src/source.rs). So the list has the usual tools, languages and what they build on.
const USUAL = `hello git python3 firefox nodejs go rustc cargo gcc clang cmake meson ninja gnumake autoconf automake
  libtool pkg-config curl wget jq ripgrep fd bat fzf tmux vim neovim emacs openssl sqlite postgresql redis nginx php
  ruby perl lua ffmpeg imagemagick graphviz pandoc jdk maven gdb valgrind strace zsh fish bash coreutils gnused gawk
  gnutar gzip xz zstd rsync openssh gnupg docker kubectl terraform ansible htop tree zlib boost qemu
  python3Packages.numpy python3Packages.scipy python3Packages.pandas python3Packages.matplotlib python3Packages.requests
  python3Packages.pillow python3Packages.flask python3Packages.pytest python3Packages.jupyter python3Packages.torch
  qt6.qtbase qt6.qtwebengine kdePackages.qtdeclarative gtk3 gtk4 webkitgtk_4_1 wxwidgets_3_2 mesa SDL2 sdl3 opencv openblas
  suitesparse hdf5 eigen fftw gsl arpack glpk texliveSmall ghostscript poppler cairo pango librsvg gst_all_1.gstreamer
  gst_all_1.gst-plugins-good pipewire pulseaudio vlc mpv blender inkscape libreoffice chromium vscode systemd
  networkmanager wayland xorg.xorgserver mariadb mongodb erlang elixir ocaml opam ghc cabal-install stack julia
  R zig nim crystal swift dotnet-sdk mono gradle bazel protobuf grpc llvm nasm yasm bison flex swig doxygen
  sphinx nix nixfmt shellcheck hugo gh lazygit yt-dlp podman helm awscli2 caddy traefik prometheus grafana nmap
  wireshark tcpdump iproute2 iptables busybox linux util-linux glibc musl`.split(/\s+/u)

const nix = (/** @type {string[]} */ ...args) => execFileSync('nix', ['--extra-experimental-features', 'nix-command flakes', ...args],
  { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()

/** @param {string} dir @param {Readonly<Record<string, Uint8Array>>} files */
function writeTree(dir, files) {
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), bytes)
  }
}

/** The files of the tree packed at `dir` that evaluating `USUAL` reads, in order. @param {string} wasm @param {string} dir @param {string} work */
function filesRead(wasm, dir, work) {
  writeFileSync(join(work, 'usual.nix'), `let pkgs = import <nixpkgs> { config.allowUnfree = true; }; in
    map (name: (builtins.tryEval (pkgs.lib.getAttrFromPath (pkgs.lib.splitString "." name) pkgs).drvPath).success) [ ${USUAL.map(name => JSON.stringify(name)).join(' ')} ]`)
  const { log } = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--stack-size=60000', join(root, 'scripts/nix-trace-reads.mjs'), wasm, dir, work],
    { encoding: 'utf8', maxBuffer: 1 << 28 }))
  return /** @type {string[]} */ (log)
}

const given = process.argv.indexOf('--wasm')
mkdirSync(NIX_ARTIFACTS, { recursive: true })
const wasm = join(NIX_ARTIFACTS, 'nix.wasm')
rmSync(wasm, { force: true }) // the store's files are read-only, and so are their copies
const sourceFile = join(NIX_ARTIFACTS, NIX_SOURCE_FILE)
rmSync(sourceFile, { force: true })
if (given >= 0) copyFileSync(resolve(process.argv[given + 1]), wasm)
else {
  const built = nix('build', '--no-link', '--print-out-paths', '--max-jobs', '1', '--cores', '4', '.#nix-eval')
  copyFileSync(join(built, 'nix.wasm'), wasm)
  // The same source gives the same bytes.
  const tar = execFileSync('tar', ['--create', '--sort=name', '--mtime=@1', '--owner=0', '--group=0', '--numeric-owner', '--mode=u+w', '--directory', realpathSync(join(built, 'source')),
    '--transform', 's,^\\.,chronolog-nix-source,', '.'], { maxBuffer: 1 << 30 })
  writeFileSync(sourceFile, gzipSync(tar, { level: 9 }))
}

const { locked } = JSON.parse(readFileSync(join(root, 'flake.lock'), 'utf8')).nodes.nixpkgs
const { narHash, rev, lastModified } = locked
const source = nix('eval', '--raw', '--expr', `(builtins.fetchTree { type = "github"; owner = "${locked.owner}"; repo = "${locked.repo}"; rev = "${rev}"; narHash = "${narHash}"; }).outPath`)
const work = ownedTempDir('build-nix-eval-')
const info = { name: 'source', rev, lastModified }
writeTree(join(work, 'cold'), packSourceTree(source, info).files)
const packed = packSourceTree(source, { ...info, hot: filesRead(wasm, join(work, 'cold'), work) })
if (packed.narHash !== narHash) throw new Error(`NIX_SOURCE_HASH_MISMATCH: packed ${packed.narHash}, flake.lock has ${narHash}`)
const out = join(NIX_ARTIFACTS, 'nixpkgs')
rmSync(out, { recursive: true, force: true })
writeTree(out, packed.files)
console.log(`nixpkgs ${rev}: ${Object.keys(packed.files).length} files, ${Object.values(packed.files).reduce((sum, bytes) => sum + bytes.length, 0)} bytes`)
