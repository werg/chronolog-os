# The `nix` command

A Nix evaluator for the sandbox: `nix`, `nix-instantiate` and `nix-build` as one WebAssembly
program, and nixpkgs as a package it reads on demand. What it does, its limits and the plan it gives
a builder are in [the Nix architecture](../../docs/NIX_DERIVATION_ARCHITECTURE.md#nix-in-the-sandbox).

An OS gets it from the catalogue of converted packages, like any of them: `pkg add nix`.

```sh
node scripts/build-nix-eval.mjs              # needs Nix; writes packages/nix-eval/artifacts
node scripts/build-nix-catalogue.mjs --nix   # makes that the catalogue's nix, and says what to publish
```

`index.mjs` stores what the first builds as packages of an OS (`nixPackages`) or as the catalogue's
(`nixCataloguePackage`).

## Licence

`nix.wasm` is under the GNU Lesser General Public License, version 2.1 or later ([COPYING](COPYING)),
unlike the rest of this repository. It is [brix](https://github.com/j-baker/brix), changed by
`brix.patch`, with the program in `src`, which is under the same licence.

- It is a program of its own. An OS starts it as it starts any command and exchanges arguments, files
  and output with it. Nothing under the MIT licence is linked into it but the small crate `fibers`,
  and it is linked into nothing.
- Whoever passes `nix.wasm` on must pass on COPYING and the source it was built from, or a written
  offer of it. `nix build .#nix-eval` puts both beside the program: `COPYING`, and `source`, which has
  the patched brix, this directory and `Cargo.lock`. The crates that names are on crates.io, under
  licences of their own. The catalogue's archive is published in a release with both, and the
  package it installs has COPYING and a notice of where the source is.
- The npm packages of this repository are MIT and do not contain it.

Under MIT are `fibers`, `source-tree.mjs` and `index.mjs`. nixpkgs is under MIT too; its packages'
sources are not part of it.

## Parts

| | |
| --- | --- |
| `src` | the commands, the sandbox's side of evaluation (files, flakes, `NIX_PATH`), the kept answers, the plan and the converted packages |
| `brix.patch` | two settings brix read from the host, and its deep recursion through `fibers` on wasm32 |
| `fibers` | a `stacker` for WebAssembly: recursion past the runtime's limit on call depth, by moving frames to memory (Binaryen's Asyncify) |
| `source-tree.mjs` | packs a source tree such as nixpkgs |
| `default.nix` | builds the program |
