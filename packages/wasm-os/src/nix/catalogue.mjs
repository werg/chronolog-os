// SPDX-License-Identifier: MIT
// Making a catalogue (nix-catalogue.mjs) from converted packages: scripts/build-nix-catalogue.mjs.
import { createHash } from 'node:crypto'
import { encodeCasBody, isCompressedCasBody, parseCasRef } from '@chronolog/peer-session/kernel'
import { encodeImageCasPack } from '../image-cache.mjs'
import { checkNixCatalogue, NIX_CATALOGUE_FORMAT, putNixCatalogueRoot } from '../nix-catalogue.mjs'
import { nix, nixErrorLine } from './nix.mjs'

/** @import { Cas } from '../shapes.mjs' */
/** @import { AbsentCommand, CataloguePackage, NixCatalogue } from '../nix-catalogue.mjs' */
/** @import { ConvertedPackage } from './convert.mjs' */
/** @typedef {{ description: string, homepage: string | null, license: string[], program: string, drvPath: string }} NixMeta */
/** @typedef {Omit<CataloguePackage, 'objects'>} NewPackage */

const sha256 = (/** @type {Uint8Array} */ bytes) => createHash('sha256').update(bytes).digest('hex')

const META = `rev: attrs: let
  pkgs = import (builtins.getFlake "github:NixOS/nixpkgs/\${rev}") { system = "x86_64-linux"; };
  inherit (pkgs) lib;
  meta = attr: let pkg = lib.getAttrFromPath (lib.splitString "." attr) pkgs; m = pkg.meta; in {
    inherit (pkg) drvPath;
    program = m.mainProgram or pkg.pname or (builtins.parseDrvName pkg.name).name; # as "nix run" has it
    description = m.description or "";
    homepage = let h = m.homepage or null; in if builtins.isList h then builtins.head h else h;
    license = map (l: l.spdxId or l.shortName or l.fullName or (toString l)) (lib.toList (m.license or []));
  };
in lib.genAttrs attrs meta`

/** What nixpkgs says of `attrs` at `rev`. @param {string} rev @param {readonly string[]} attrs @returns {Promise<Record<string, NixMeta>>} */
export async function nixpkgsMeta(rev, attrs) {
  if (!attrs.length) return {}
  if (!/^[0-9a-f]{40}$/u.test(rev)) throw new Error('NIXPKGS_REVISION_INVALID:' + rev)
  const result = await nix(['eval', '--json', '--expr', `(${META}) ${JSON.stringify(rev)} [${attrs.map(attr => JSON.stringify(attr)).join(' ')}]`])
  if (!result.ok) throw new Error('NIXPKGS_META_FAILED: ' + nixErrorLine(result.stderr))
  return JSON.parse(result.stdout)
}

/**
 * The catalogue entry of a converted package, with the commands `include` accepts (those whose smoke
 * run passed).
 * @param {ConvertedPackage} pkg @param {NixMeta} meta @param {(name: string) => boolean} [include]
 * @returns {NewPackage}
 */
export function catalogueEntry(pkg, meta, include = () => true) {
  if (pkg.target !== 'wasi' && pkg.target !== 'wasi-posix') throw new Error(`NIX_CATALOGUE_TARGET:${pkg.attr}:${pkg.target}`)
  if (!pkg.output.narHash) throw new Error('NIX_CATALOGUE_NAR_HASH_MISSING:' + pkg.attr)
  const commands = pkg.commands.filter(c => include(c.name)).map(c => ({ name: c.name, ref: c.pkgRef, sha256: c.sha256, bytes: c.bytes,
    ...(c.exceptions ? { exceptions: c.exceptions } : {}), ...(c.aliasOf ? { aliasOf: c.aliasOf } : {}) }))
  if (!commands.length) throw new Error('NIX_CATALOGUE_NO_COMMANDS:' + pkg.attr)
  const imports = [...new Set(pkg.commands.filter(c => include(c.name)).flatMap(c => c.imports ?? []))].sort()
  return { attr: pkg.attr, pname: pkg.pname, version: pkg.version, description: meta.description,
    ...(meta.homepage ? { homepage: meta.homepage } : {}), license: meta.license, target: pkg.target,
    primary: commands.some(c => c.name === pkg.name) ? /** @type {string} */ (pkg.name) : commands[0].name,
    program: meta.program, nixpkgsRev: pkg.recipe.nixpkgsRev, drvPath: meta.drvPath, overlaySha256: pkg.recipe.overlaySha256, narHash: pkg.output.narHash,
    ...(imports.length ? { imports } : {}),
    data: pkg.libRoot ? { ref: pkg.libRoot, files: pkg.data?.files ?? 0, bytes: pkg.data?.bytes ?? 0 } : null, commands }
}

/** The objects of `pkg` in `cas`, as one segment of an archive. @param {Cas} cas @param {NewPackage} pkg */
async function packageSegment(cas, pkg) {
  const own = await cas.exportOwnBodies(pkg.commands.map(c => parseCasRef(c.ref)))
  if (own === null) throw new Error('NIX_CATALOGUE_OBJECTS_MISSING:' + pkg.attr)
  return encodeImageCasPack({ format: NIX_CATALOGUE_FORMAT, attr: pkg.attr },
    own.map(({ hash, body }) => ({ hash, bytes: isCompressedCasBody(body) ? body : encodeCasBody(body) })).sort((a, b) => a.hash < b.hash ? -1 : 1))
}

/**
 * A package with an archive of its own, for one that is large and changes at other times than the
 * rest: `release` is the URL of the directory it is published in.
 * @param {Cas} cas @param {NewPackage} pkg @param {string} release
 * @returns {Promise<{ pkg: CataloguePackage, archive: Uint8Array }>}
 */
export async function ownArchive(cas, pkg, release) {
  const archive = await packageSegment(cas, pkg)
  const digest = sha256(archive)
  const name = `chronolog-${pkg.pname}-${digest.slice(0, 12)}.bin`
  return { archive, pkg: { ...pkg, objects: { offset: 0, bytes: archive.length, sha256: digest, archive: { name, url: `${release}/${name}` } } } }
}

/**
 * Build a catalogue from packages whose objects are in `cas`: the index and the archive's bytes. The
 * same packages give the same bytes everywhere: packages by attribute, a package's objects by hash,
 * each compressed as Chronolog transfers and stores it (`encodeCasBody`), so a host keeps it as it is.
 * One with an archive of its own (`ownArchive`) is listed as it comes, and `cas` need not have it.
 * @param {Cas} cas
 * @param {{ packages: readonly CataloguePackage[], converter: NixCatalogue['converter'], release: (archiveSha256: string) => string, absent?: readonly AbsentCommand[] }} options
 *   `release`: the URL of the directory the archive is published in; `absent`: what to say of commands
 *   people ask for, left out for those that a package here has
 * @returns {Promise<{ catalogue: NixCatalogue, archive: Uint8Array }>}
 */
export async function buildNixCatalogue(cas, { packages, converter, release, absent = [] }) {
  /** @type {CataloguePackage[]} */
  const list = []
  /** @type {Uint8Array[]} */
  const segments = []
  let offset = 0
  for (const pkg of [...packages].sort((a, b) => a.attr < b.attr ? -1 : 1)) {
    if (pkg.objects?.archive) { list.push(pkg); continue }
    const segment = await packageSegment(cas, pkg)
    list.push({ ...pkg, objects: { offset, bytes: segment.length, sha256: sha256(segment) } })
    segments.push(segment)
    offset += segment.length
  }
  const archive = new Uint8Array(Buffer.concat(segments, offset))
  const digest = sha256(archive)
  const had = new Set(list.flatMap(p => [p.attr, ...p.commands.map(c => c.name)]))
  const notes = absent.map(note => ({ ...note, names: note.names.filter(name => !had.has(name)) })).filter(note => note.names.length)
  const named = { packages: list, ...(notes.length ? { absent: notes } : {}) }
  const root = await putNixCatalogueRoot(cas, { format: NIX_CATALOGUE_FORMAT, ...named })
  const name = `chronolog-nix-catalogue-${digest.slice(0, 12)}.bin`
  return { archive, catalogue: checkNixCatalogue({ format: NIX_CATALOGUE_FORMAT, converter, root,
    archive: { name, url: `${release(digest)}/${name}`, sha256: digest, bytes: archive.length }, ...named }) }
}
