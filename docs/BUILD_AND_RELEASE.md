# Build and release

## A new checkout

```sh
npm ci --ignore-scripts
npm run check     # types, pins, and the image against this source
npm test          # everything a change must pass
```

Node 24, npm and Git are enough. The OS image comes as one archive from this repository's releases and is kept in `~/.cache/chronolog-os/os-image`, so another checkout on the same machine downloads nothing.

## The OS image

The image is what an OS has below `/pkg`: the packages converted from nixpkgs, CPython with its wheelhouse, Node.js, Bun, Clang and Rust, and the prepared forms of their programs. `packages/image/image.json` names the archive and its SHA-256. Nothing else of it is in Git; its files and indexes land in `packages/nix-autoport`.

| Command | What it does |
|---|---|
| `npm run image` | Fetches the image that `image.json` names. Files changed here are not replaced without `-- --force` |
| `npm run image build` | Makes the image with Nix, puts it in place and writes `image.json` |
| `npm run image use os-image-…` | Takes the image of that release and writes `image.json` and the package catalogue |
| `npm run image use <folder>` | Takes what `nix build .#image` made elsewhere |

`packages/image/default.nix` is the whole recipe. Each converted package, each prepared program, the interpreter, each wheel's extension modules, Node.js, Bun, Clang and Rust are derivations of their own, so a change makes anew only what depends on it. `nix build .#image.tested` runs each package's real uses in an OS. What was built before comes from `https://chronolog-os.cachix.org`; `flake.nix` names it with its key, and Nix asks once whether to trust it.

The package catalogue, `packages/wasm-os/src/nix-catalogue.json`, lists what `nix shell` and `pkg add` find. It has the image's builds and a few more packages, so a new image needs a new one: the workflow makes both, and `node scripts/build-nix-catalogue.ts` makes it by hand.

### Changing it

Without Nix here, let GitHub build it:

1. Push the change to a branch and start the workflow "OS image" on it: `gh workflow run image.yml --ref <branch>`.
2. It builds and tests the image, publishes the archive, and its summary names the release.
3. `npm run image use os-image-…`, then commit `packages/image/image.json` and `packages/wasm-os/src/nix-catalogue.json` with the change.

With Nix, `npm run image build` does it in place. The archive must be published before the commit that names it reaches `main`: the workflow publishes it when it runs on the branch.

`npm run check` says when the image is behind the source: another version of a Python module that it holds, or a program without its prepared form, as after a new Chronolog pin or a new shell.

## The programs in Git

The shell and the coding tools (`packages/wasm-os/artifacts`, `packages/wasm-os-tools/artifacts`) are committed. "Reproducible WASI commands" builds them on two Ubuntu releases and compares; a release ships those builds.

## A release

A version that npm lacks, pushed to `main` in `packages/wasm-os*/package.json`, is a release. "Publish Wasm OS packages" checks the pins and the image, has the programs built twice, tests the packed packages in a project of their own, and publishes them. Nobody publishes by hand.

## Workflows

| Workflow | When | What |
|---|---|---|
| Checks | every push and pull request | types, tests, models, work per operation |
| OS image | a change to what the image is made of | builds, tests and publishes it |
| Reproducible WASI commands | a change to the committed programs, and each release | builds them twice and compares |
| Publish Wasm OS packages | a new version on `main` | publishes to npm |
