// SPDX-License-Identifier: MIT
// Making a catalogue (nix-catalogue.ts) from converted packages: scripts/build-nix-catalogue.ts.
import { createHash } from 'node:crypto'
import { encodeCasBody, isCompressedCasBody, parseCasRef } from '@chronolog/peer-session/kernel'
import { encodeImageCasPack } from '../image-cache.ts'
import { checkNixCatalogue, NIX_CATALOGUE_FORMAT, putNixCatalogueRoot } from '../nix-catalogue.ts'
import { nix, nixErrorLine } from './nix.ts'

import type { Cas } from '../shapes.ts'
import type { AbsentCommand, CataloguePackage, NixCatalogue } from '../nix-catalogue.ts'
import type { ConvertedPackage } from './convert.ts'
export type NixMeta = { description: string, homepage: string | null, license: string[], program: string, drvPath: string }
export type NewPackage = Omit<CataloguePackage, 'objects'>

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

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

/** What nixpkgs says of `attrs` at `rev`. */
export async function nixpkgsMeta(rev: string, attrs: readonly string[]): Promise<Record<string, NixMeta>> {
  if (!attrs.length) return {}
  if (!/^[0-9a-f]{40}$/u.test(rev)) throw new Error('NIXPKGS_REVISION_INVALID:' + rev)
  const result = await nix(['eval', '--json', '--expr', `(${META}) ${JSON.stringify(rev)} [${attrs.map(attr => JSON.stringify(attr)).join(' ')}]`])
  if (!result.ok) throw new Error('NIXPKGS_META_FAILED: ' + nixErrorLine(result.stderr))
  return JSON.parse(result.stdout)
}

/**
 * The catalogue entry of a converted package, with the commands `include` accepts (those whose smoke
 * run passed).
 */
export function catalogueEntry(pkg: ConvertedPackage, meta: NixMeta, include: (name: string) => boolean = () => true): NewPackage {
  if (pkg.target !== 'wasi' && pkg.target !== 'wasi-posix') throw new Error(`NIX_CATALOGUE_TARGET:${pkg.attr}:${pkg.target}`)
  if (!pkg.output.narHash) throw new Error('NIX_CATALOGUE_NAR_HASH_MISSING:' + pkg.attr)
  const commands = pkg.commands.filter(c => include(c.name)).map(c => ({ name: c.name, ref: c.pkgRef, sha256: c.sha256, bytes: c.bytes,
    ...(c.aliasOf ? { aliasOf: c.aliasOf } : {}) }))
  const firstCommand = commands[0]
  if (!firstCommand) throw new Error('NIX_CATALOGUE_NO_COMMANDS:' + pkg.attr)
  const imports = [...new Set(pkg.commands.filter(c => include(c.name)).flatMap(c => c.imports ?? []))].sort()
  return { attr: pkg.attr, pname: pkg.pname, version: pkg.version, description: meta.description,
    ...(meta.homepage ? { homepage: meta.homepage } : {}), license: meta.license, target: pkg.target,
    primary: commands.some(c => c.name === pkg.name) ? (pkg.name as string) : firstCommand.name,
    program: meta.program, nixpkgsRev: pkg.recipe.nixpkgsRev, drvPath: meta.drvPath, overlaySha256: pkg.recipe.overlaySha256, narHash: pkg.output.narHash,
    ...(imports.length ? { imports } : {}),
    data: pkg.libRoot ? { ref: pkg.libRoot, files: pkg.data?.files ?? 0, bytes: pkg.data?.bytes ?? 0 } : null, commands }
}

/** The objects of `pkg` in `cas`, as one segment of an archive. */
async function packageSegment(cas: Cas, pkg: NewPackage) {
  const own = await cas.exportOwnBodies(pkg.commands.map(c => parseCasRef(c.ref)))
  if (own === null) throw new Error('NIX_CATALOGUE_OBJECTS_MISSING:' + pkg.attr)
  return encodeImageCasPack({ format: NIX_CATALOGUE_FORMAT, attr: pkg.attr },
    own.map(({ hash, body }) => ({ hash, bytes: isCompressedCasBody(body) ? body : encodeCasBody(body) })).sort((a, b) => a.hash < b.hash ? -1 : 1))
}

/**
 * A package with an archive of its own, for one that is large and changes at other times than the
 * rest: `release` is the URL of the directory it is published in.
 */
export async function ownArchive(cas: Cas, pkg: NewPackage, release: string): Promise<{ pkg: CataloguePackage, archive: Uint8Array }> {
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
 */
export async function buildNixCatalogue(cas: Cas, { packages, converter, release, absent = [] }: { packages: readonly CataloguePackage[], converter: NixCatalogue['converter'], release: (archiveSha256: string) => string, absent?: readonly AbsentCommand[] }): Promise<{ catalogue: NixCatalogue, archive: Uint8Array }> {
  const list: CataloguePackage[] = []
  const segments: Uint8Array[] = []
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
