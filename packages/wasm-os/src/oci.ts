// SPDX-License-Identifier: MIT
//! Import a WebAssembly program from an OCI registry as a `chronolog-pkg/v1`. Every form of image
//! (the CNCF Wasm artifact, a bare Wasm layer, a Docker-style image with tar layers, any of them
//! behind an index) ends as one module, one tree of files and the image's run settings.
//!
//! The package's files: `image.json`, the image's settings and, for tar layers, `files`: every
//! path with its mode, the directories (empty ones too) and the symbolic links. The tree at
//! `/pkg/<name>/lib` holds contents only. A file view per process takes its table from
//! `image.json`, to show them at their own paths with their modes, directories and links. Where the
//! image has arguments or a working directory, the command is a `#!/bin/sh` script of the package.
//!
//! A registry token and a redirect's signed address stay in this import's memory: they are not
//! stored, and no error names them.

import { createHash } from 'node:crypto'
import * as zlib from 'node:zlib'
import { extract } from 'tar-stream'
import { putBlobDag, casRef } from '@chronolog/peer-session/kernel'
import { extractZipEntries } from './zip.ts'
import { readBody, validMember } from './imports.ts'
import { assertMount } from './converge.ts'
import { putWasiToolPackage } from './wasi-package.ts'

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'

/** `registry/repository` -> where to fetch it. */
export type OciMirrors = Map<string, { repository: string, fetchFn?: typeof fetch }>
/** What one image may hold. A caller may only lower these. */
export interface OciLimits {
  maxBlobBytes: number // one downloaded layer
  maxBytes: number // all layers, as downloaded and again unpacked
  maxEntries: number // files, directories, links and whiteouts of all layers
}
const LIMITS: OciLimits = { maxBlobBytes: 96 * 1024 * 1024, maxBytes: 256 * 1024 * 1024, maxEntries: 16384 }
const MAX_LAYERS = 128
const MAX_NAME_BYTES = 1024 * 1024 // all paths of the tree together: it is stored as one node
const MAX_DOCUMENT = 4 * 1024 * 1024 // manifest, index, config

const INDEX_TYPES = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json']
const MANIFEST_TYPES = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']
const WASM_CONFIG = 'application/vnd.wasm.config.v0+json'
const IMAGE_CONFIGS = ['application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json']
const WASM_LAYERS = ['application/wasm', 'application/vnd.wasm.content.layer.v1+wasm', 'application/vnd.module.wasm.content.layer.v1+wasm']
const STDLIB_LAYER = 'application/vnd.chronolog.cpython.stdlib.v1+zip'
const LIBRARY_LAYERS = ['application/vnd.chronolog.library.v1+zip', STDLIB_LAYER]
const TAR_LAYERS: Readonly<Record<string, 'plain' | 'gzip' | 'zstd'>> = {
  'application/vnd.oci.image.layer.v1.tar': 'plain',
  'application/vnd.oci.image.layer.v1.tar+gzip': 'gzip',
  'application/vnd.oci.image.layer.v1.tar+zstd': 'zstd',
  'application/vnd.docker.image.rootfs.diff.tar': 'plain',
  'application/vnd.docker.image.rootfs.diff.tar.gzip': 'gzip',
  'application/vnd.docker.image.rootfs.diff.tar.zstd': 'zstd',
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
/** A registry's own words, fit for an error message. */
const word = (value: unknown) => typeof value === 'string' && /^[\w.+/-]{1,100}$/u.test(value) ? value : '?'

type Descriptor = { mediaType?: unknown, digest: string, size: number, platform?: Platform, annotations?: Record<string, unknown> }
type Platform = { os?: unknown, architecture?: unknown, variant?: unknown }
type Manifest = { schemaVersion?: unknown, mediaType?: unknown, manifests?: unknown, config?: unknown, layers?: unknown, annotations?: Record<string, unknown> }
type ImageConfig = Platform & { config?: { Entrypoint?: unknown, Cmd?: unknown, Env?: unknown, WorkingDir?: unknown }, rootfs?: { diff_ids?: unknown }, component?: unknown }

function descriptor(value: unknown, max: number): Descriptor {
  const d = value as Descriptor | null
  if (!d || typeof d.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(d.digest)) throw new Error('OCI_DESCRIPTOR_INVALID')
  if (!Number.isSafeInteger(d.size) || d.size < 0) throw new Error('OCI_DESCRIPTOR_INVALID')
  if (d.size > max) throw new Error('OCI_IMAGE_TOO_LARGE:' + d.size + ' bytes in one part, at most ' + max)
  return d
}

// --- The registry ------------------------------------------------------------------------------

const REFERENCE = /^(?:oci:\/\/)?([a-zA-Z0-9.-]+(?::\d{1,5})?)\/([a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*)(?::([\w][\w.-]{0,127}))?(?:@(sha256:[a-f0-9]{64}))?$/u
/** Docker Hub is named `docker.io` and answers elsewhere. */
const apiBase = (registry: string, repository: string) => registry === 'docker.io'
  ? 'https://registry-1.docker.io/v2/' + (repository.includes('/') ? repository : 'library/' + repository)
  : 'https://' + registry + '/v2/' + repository

// A host-supplied routing table is exhaustive. Keep mirror locations and
// transports outside the package, its provenance and the guest environment.
function ociSource(registry: string, repository: string, ociMirrors: OciMirrors | undefined, fetchFn: typeof fetch) {
  if (ociMirrors === undefined) return { base: apiBase(registry, repository), registryFetch: fetchFn }
  const source = registry + '/' + repository
  const mirror = ociMirrors instanceof Map && ociMirrors.get(source)
  if (!mirror) throw new Error('OCI_MIRROR_MISSING:' + source)
  const target = typeof mirror.repository === 'string' && REFERENCE.exec(mirror.repository)
  if (!target || target[3] || target[4] || (mirror.fetchFn !== undefined && typeof mirror.fetchFn !== 'function')) {
    throw new Error('OCI_MIRROR_INVALID:' + source)
  }
  return { base: apiBase(target[1] as string, target[2] as string), registryFetch: mirror.fetchFn ?? fetchFn }
}

/**
 * Reads of one repository: an anonymous token when the registry asks for one, and redirects over
 * https. Only the registry's own origin gets its transport and its token; a redirect elsewhere
 * goes by the plain `fetchFn` with neither.
 */
function registryReader(base: string, registryFetch: typeof fetch, fetchFn: typeof fetch) {
  const origin = new URL(base).origin
  const repository = new URL(base).pathname.slice('/v2/'.length)
  let token: string | null = null

  async function follow(url: string, accept: string | null): Promise<{ response: Response, own: boolean }> {
    let at: URL = new URL(url), own = true
    for (let hop = 0; hop < 4; hop++) {
      const headers: Record<string, string> = {}
      if (own && accept) headers.Accept = accept
      if (own && token) headers.Authorization = 'Bearer ' + token
      const response: Response = await (own ? registryFetch : fetchFn)(at.href, { headers, redirect: 'manual' })
      // A browser hides where a redirect goes
      if (response.type === 'opaqueredirect') throw new Error('OCI_REDIRECT_UNREADABLE')
      if (![301, 302, 303, 307, 308].includes(response.status)) return { response, own }
      const location: string | null = response.headers.get('location')
      if (!location) throw new Error('OCI_REDIRECT_REFUSED:no location')
      const next: URL = new URL(location, at)
      if (next.protocol !== 'https:' || next.username || next.password) throw new Error('OCI_REDIRECT_REFUSED:only to an https address without a password')
      await response.body?.cancel()
      own &&= next.origin === origin
      at = next
    }
    throw new Error('OCI_REDIRECT_REFUSED:too many')
  }

  async function anonymousToken(challenge: string | null) {
    const bearer = /^Bearer\s+(.*)$/iu.exec(challenge ?? '')
    const params = Object.fromEntries([...(bearer?.[1] ?? '').matchAll(/(\w+)="([^"]*)"/gu)].map(m => [m[1], m[2]]))
    if (!params.realm) throw new Error('OCI_AUTH_UNSUPPORTED:the registry asks for something else than an anonymous Bearer token')
    const realm = new URL(params.realm)
    if (realm.protocol !== 'https:' || realm.username || realm.password) throw new Error('OCI_AUTH_UNSUPPORTED:the token address is not https')
    if (params.service) realm.searchParams.set('service', params.service)
    realm.searchParams.set('scope', 'repository:' + repository + ':pull') // only ever to read this one
    const response = await (realm.origin === origin ? registryFetch : fetchFn)(realm.href, { redirect: 'manual' })
    if (!response.ok) throw new Error('OCI_AUTH_REFUSED:' + response.status + ': no anonymous access; private registries are not supported')
    const body = JSON.parse((await readBody(response, 65536)).toString('utf8'))
    const value = body?.token ?? body?.access_token
    if (typeof value !== 'string' || !/^[\w.~+/=-]{1,16384}$/u.test(value)) throw new Error('OCI_AUTH_INVALID_TOKEN')
    return value
  }

  return async function read(path: string, limit: number, accept: string | null = null) {
    let { response, own } = await follow(base + path, accept)
    if (response.status === 401 && own) {
      token = await anonymousToken(response.headers.get('www-authenticate'))
      ;({ response, own } = await follow(base + path, accept))
    }
    if (response.status === 401 || response.status === 403) throw new Error('OCI_AUTH_REFUSED:' + response.status + ': no anonymous access; private registries are not supported')
    return readBody(response, limit)
  }
}

type Read = ReturnType<typeof registryReader>

async function blob(read: Read, value: unknown, max: number) {
  const d = descriptor(value, max)
  const bytes = await read('/blobs/' + d.digest, d.size)
  const actual = sha256(bytes)
  if ('sha256:' + actual !== d.digest) throw new Error(`OCI_DIGEST_MISMATCH:expected=${d.digest.slice(7)}:actual=${actual}`)
  if (bytes.length !== d.size) throw new Error('OCI_DIGEST_MISMATCH:size')
  return bytes
}

// --- Platforms ---------------------------------------------------------------------------------

const platformName = (p: Platform | undefined) => word(p?.os) + '/' + word(p?.architecture) + (p?.variant ? '/' + word(p.variant) : '')
const isWasm = (p: Platform | undefined) => p?.architecture === 'wasm' && (p.os === 'wasi' || p.os === 'wasip1')

function platformRefused(offered: readonly Platform[]) {
  const names = [...new Set(offered.map(platformName))].filter(name => name !== 'unknown/unknown')
  const native = offered.some(p => /^(?:amd64|386|arm|arm64)$/u.test(String(p?.architecture)))
  const component = offered.some(p => p?.os === 'wasip2')
  return new Error('OCI_PLATFORM_UNSUPPORTED:the image is for ' + (names.join(', ') || 'no named platform') +
    '. Chronolog OS runs WebAssembly modules for wasi/wasm or wasip1/wasm' +
    (native ? '; this is x86 or ARM machine code, which would need a WebAssembly build of the program (or an emulator, which this import does not provide)' : '') +
    (component ? '; wasip2 is a WebAssembly component, which would need a wasip1 build of the program' : ''))
}

// --- Tar layers --------------------------------------------------------------------------------

type Node = { kind: 'dir', mode: number } | { kind: 'file', mode: number, bytes: Buffer } | { kind: 'link', target: string }
type Files = Map<string, Node>
/** One path of the image, as `image.json` lists it. */
export type OciPath = { mode: number, type?: 'dir' } | { type: 'link', target: string }

function unpack(bytes: Buffer, compression: 'plain' | 'gzip' | 'zstd', room: number) {
  const tooLarge = () => new Error('OCI_IMAGE_TOO_LARGE:the unpacked layers are larger than allowed')
  let tar = bytes
  try {
    if (compression === 'gzip') tar = zlib.gunzipSync(bytes, { maxOutputLength: Math.max(1, room) })
    if (compression === 'zstd') tar = zlib.zstdDecompressSync(bytes, { maxOutputLength: Math.max(1, room) })
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge()
    throw new Error('OCI_LAYER_INVALID:not ' + compression, { cause: error })
  }
  if (tar.length > room) throw tooLarge()
  const magic = tar.length >= 4 ? tar.readUInt32LE(0) : 0
  if ((magic & 0xffff) === 0x8b1f || magic === 0xfd2fb528 || (magic & 0xfffffff0) >>> 0 === 0x184d2a50) {
    throw new Error('OCI_LAYER_NESTED_COMPRESSION:the layer is compressed more than its media type says')
  }
  return tar
}

/** A member name of a layer as a path of the tree; '' is the tree itself. */
function memberPath(name: string) {
  const path = name.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  if (path === '' || path === '.') return ''
  if (!validMember(path)) throw new Error('OCI_PATH_REFUSED:' + JSON.stringify(name.slice(0, 200)))
  return path
}

/** Where a symbolic link at `path` points, inside the tree. */
function linkTarget(path: string, target: string) {
  const refuse = () => new Error('OCI_LINK_REFUSED:' + path + ' -> ' + JSON.stringify(target.slice(0, 200)) + ' leads out of the image')
  if (!target || target.startsWith('/') || /[\\\0]/u.test(target)) throw refuse()
  const parts = path.split('/').slice(0, -1)
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue
    if (part !== '..') parts.push(part)
    else if (parts.pop() === undefined) throw refuse()
  }
  return parts.join('/')
}

function removeBelow(files: Files, path: string) {
  const prefix = path === '' ? '' : path + '/'
  for (const key of files.keys()) if (key.startsWith(prefix)) files.delete(key)
}

/** Apply one unpacked layer to the tree of the layers below it, counting its entries. */
async function applyLayer(files: Files, tar: Buffer, count: () => void, maxPaths: number) {
  const reader = extract()
  reader.end(tar)
  const added: { path: string, type: string, link: string, mode: number | undefined, bytes: Buffer }[] = []
  const removed: string[] = [], emptied: string[] = []
  for await (const entry of reader) {
    const { name, type, linkname, mode } = entry.header
    count()
    const chunks: Buffer[] = []
    for await (const chunk of entry) chunks.push(chunk as Buffer)
    const path = memberPath(name)
    if (path === '') {
      if (type !== 'directory') throw new Error('OCI_PATH_REFUSED:' + JSON.stringify(name))
      continue
    }
    const base = path.slice(path.lastIndexOf('/') + 1), dir = path.slice(0, -base.length - 1)
    if (base === '.wh..wh..opq') emptied.push(dir)
    else if (base.startsWith('.wh..wh.')) continue // the layer tool's own records
    else if (base.startsWith('.wh.')) {
      const gone = memberPath(base.slice(4))
      if (!gone) throw new Error('OCI_PATH_REFUSED:' + JSON.stringify(name))
      removed.push(dir ? dir + '/' + gone : gone)
    } else added.push({ path, type: type ?? 'file', link: linkname ?? '', mode, bytes: Buffer.concat(chunks) })
  }
  // Whiteouts hide what lower layers have, never what their own layer adds
  for (const dir of emptied) removeBelow(files, dir)
  for (const path of removed) {
    removeBelow(files, path)
    files.delete(path)
  }
  for (const { path, type, link, mode, bytes } of added) {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/'), node = files.get(parent)
      if (node === undefined) files.set(parent, { kind: 'dir', mode: 0o755 })
      else if (node.kind !== 'dir') throw new Error('OCI_PATH_REFUSED:' + path + ' goes through ' + parent + ', which is no directory')
    }
    let node: Node
    if (type === 'directory') node = { kind: 'dir', mode: (mode ?? 0o755) & 0o7777 }
    else if (type === 'file' || type === 'contiguous-file') node = { kind: 'file', mode: (mode ?? 0o644) & 0o7777, bytes }
    else if (type === 'symlink') {
      linkTarget(path, link)
      node = { kind: 'link', target: link }
    } else if (type === 'link') {
      // A hard link names a member of the image: the same content under another name
      const to = files.get(memberPath(link))
      if (to === undefined || to.kind === 'dir') throw new Error('OCI_LINK_REFUSED:' + path + ' links to no file of the image')
      node = to
    } else throw new Error('OCI_ENTRY_UNSUPPORTED:' + path + ' is a ' + word(type))
    if (node.kind !== 'dir' && files.get(path)?.kind === 'dir') removeBelow(files, path)
    files.set(path, node)
    // (parents that no entry names are paths too)
    if (files.size > maxPaths) throw new Error('OCI_TOO_MANY_ENTRIES:' + maxPaths + ' paths')
  }
}

/** The files of the tree by path (a symbolic link to a file as that file), and the table of all paths. */
function treeFiles(files: Files) {
  const out: Record<string, Buffer> = Object.create(null)
  const paths: Record<string, OciPath> = Object.create(null)
  let nameBytes = 0
  for (const [path, node] of files) {
    nameBytes += Buffer.byteLength(path)
    if (nameBytes > MAX_NAME_BYTES) throw new Error('OCI_TOO_MANY_ENTRIES:the names of the files are too long together')
    paths[path] = node.kind === 'link' ? { type: 'link', target: node.target } : node.kind === 'dir' ? { mode: node.mode, type: 'dir' } : { mode: node.mode }
    if (node.kind === 'dir') continue
    let at = path, to: Node | undefined = node
    for (let hops = 0; to?.kind === 'link'; hops++) {
      if (hops === 40) throw new Error('OCI_LINK_REFUSED:' + path + ' is a loop of links')
      at = linkTarget(at, to.target)
      to = files.get(at)
    }
    if (to?.kind !== 'file') throw new Error('OCI_LINK_REFUSED:' + path + ' points to ' + (to ? 'a directory' : 'nothing in the image') + '; only links to files are supported')
    out[path] = to.bytes
  }
  return { out, paths }
}

// --- The run settings --------------------------------------------------------------------------

function strings(value: unknown, what: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 256 || value.some(item => typeof item !== 'string' || item.length > 4096 || item.includes('\0'))) {
    throw new Error('OCI_CONFIG_INVALID:' + what)
  }
  return value as string[]
}

function environment(list: readonly string[]) {
  const env: Record<string, string> = Object.create(null)
  for (const item of list) {
    const at = item.indexOf('='), name = item.slice(0, at)
    if (at < 1 || name.length > 128 || name === '__proto__') throw new Error('OCI_CONFIG_INVALID:Env')
    // The OS's own switches are not an image's to set
    if (!name.startsWith('CHRONOLOG_')) env[name] = item.slice(at + 1)
  }
  return env
}

/** `path` from the root of the tree, without `.` and `..`. */
function rooted(path: string) {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return parts.join('/')
}

/** The file of the tree that the image starts, found as a container runtime would. */
function entryFile(files: Record<string, Buffer>, command: string | undefined, workingDir: string, path: string) {
  if (command === undefined) {
    const modules = Object.keys(files).filter(name => name.endsWith('.wasm'))
    if (modules.length === 1) return modules[0] as string
    throw new Error('OCI_NO_ENTRYPOINT:the image names no program and holds ' + modules.length + ' .wasm files')
  }
  const dirs = command.includes('/') ? [workingDir] : [...path.split(':').filter(dir => dir.startsWith('/')), workingDir]
  for (const dir of dirs) {
    const at = rooted(command.startsWith('/') ? command : dir + '/' + command)
    if (Object.hasOwn(files, at)) return at
  }
  throw new Error('OCI_ENTRYPOINT_MISSING:' + JSON.stringify(command.slice(0, 200)))
}

function checkModule(bytes: Buffer, what: string) {
  if (WebAssembly.validate(bytes as Uint8Array<ArrayBuffer>)) return
  const component = bytes.length >= 8 && bytes.readUInt32LE(0) === 0x6d736100 && bytes.readUInt16LE(6) === 1
  throw new Error('OCI_INVALID_WASM:' + what + (component ? ' is a WebAssembly component (wasip2); it would need a wasip1 build of the program'
    : bytes.length >= 4 && bytes.readUInt32LE(0) === 0x464c457f ? ' is an x86 or ARM program; it would need a WebAssembly build'
      : ' is not a WebAssembly module'))
}

// --- Import ------------------------------------------------------------------------------------

interface ImageContent {
  wasm: Buffer
  files: Record<string, Uint8Array> | null // mounted at /pkg/<name>/lib
  stdlib: boolean
  entrypoint: string[]
  cmd: string[]
  env: Record<string, string>
  workingDir: string
  entry: string | null // the program's path in the image
  paths: Record<string, OciPath> | null
}

/** A Wasm artifact: one module, and at most one zip of library files. */
async function artifactContent(read: Read, layers: Descriptor[], config: ImageConfig, limits: OciLimits): Promise<ImageContent> {
  const modules = layers.filter(l => WASM_LAYERS.includes(l.mediaType as string))
  const libraries = layers.filter(l => LIBRARY_LAYERS.includes(l.mediaType as string))
  if (modules.length !== 1 || libraries.length > 1) throw new Error('OCI_WASM_LAYER_INVALID:an artifact has one module and at most one library')
  const wasm = await blob(read, modules[0], limits.maxBlobBytes)
  checkModule(wasm, 'the module layer')
  let files: Record<string, Uint8Array> | null = null
  if (libraries.length) {
    const zip = await blob(read, libraries[0], Math.min(limits.maxBlobBytes, limits.maxBytes - wasm.length))
    files = extractZipEntries(zip, { maxBytes: limits.maxBytes - wasm.length })
    if (Object.keys(files).length > limits.maxEntries) throw new Error('OCI_TOO_MANY_ENTRIES:' + limits.maxEntries)
  }
  return { wasm, files, stdlib: libraries[0]?.mediaType === STDLIB_LAYER, entrypoint: [], cmd: [],
    env: environment(strings(config.config?.Env, 'Env')), workingDir: '/', entry: null, paths: null }
}

/** An image of tar layers: the layers applied in order, and the program its config names. */
async function layeredContent(read: Read, layers: Descriptor[], config: ImageConfig, limits: OciLimits): Promise<ImageContent> {
  const diffIds = strings(config.rootfs?.diff_ids, 'diff_ids')
  if (diffIds.length !== layers.length) throw new Error('OCI_CONFIG_INVALID:diff_ids does not match the layers')
  if (layers.reduce((sum, l) => sum + descriptor(l, limits.maxBlobBytes).size, 0) > limits.maxBytes) {
    throw new Error('OCI_IMAGE_TOO_LARGE:the layers are larger than allowed')
  }
  const tree: Files = new Map()
  let room = limits.maxBytes, entries = 0
  for (const [i, layer] of layers.entries()) {
    const tar = unpack(await blob(read, layer, limits.maxBlobBytes), TAR_LAYERS[layer.mediaType as string] as 'plain', room)
    if ('sha256:' + sha256(tar) !== diffIds[i]) throw new Error('OCI_DIGEST_MISMATCH:unpacked layer ' + i)
    room -= tar.length
    await applyLayer(tree, tar, () => {
      if (++entries > limits.maxEntries) throw new Error('OCI_TOO_MANY_ENTRIES:' + limits.maxEntries)
    }, 2 * limits.maxEntries)
  }
  const { out: files, paths } = treeFiles(tree)
  const entrypoint = strings(config.config?.Entrypoint, 'Entrypoint'), cmd = strings(config.config?.Cmd, 'Cmd')
  const env = environment(strings(config.config?.Env, 'Env'))
  const dir = config.config?.WorkingDir || '/'
  if (typeof dir !== 'string' || !dir.startsWith('/') || dir.length > 4096 || dir.includes('\0')) throw new Error('OCI_CONFIG_INVALID:WorkingDir')
  const entry = entryFile(files, entrypoint[0] ?? cmd[0], dir, env.PATH ?? '')
  const wasm = files[entry] as Buffer
  checkModule(wasm, entry)
  return { wasm, files, stdlib: false, entrypoint, cmd, env, workingDir: dir, entry, paths }
}

export interface ImportOciImageOptions {
  imageRef: string
  name?: string | null
  version?: string | null
  ociMirrors?: OciMirrors
  fetchFn?: typeof fetch
  limits?: Partial<OciLimits>
}

const quoted = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"

/**
 * The command of a tar-layer image with arguments or a working directory, as `docker run` starts it:
 * the rest of the entry point, then what was given, or else `Cmd`. Null where the program alone does.
 */
function launcher(name: string, { entrypoint, cmd, workingDir }: ImageContent, program: string) {
  const args = entrypoint.slice(1), defaults = entrypoint.length ? cmd : cmd.slice(1)
  const dir = rooted(workingDir)
  if (!args.length && !defaults.length && !dir) return null
  const at = (path: string) => quoted('/pkg/' + name + '/lib/' + path)
  return ['#!/bin/sh',
    ...(dir ? ['cd ' + at(dir) + ' 2>/dev/null'] : []),
    ...(defaults.length ? ['[ $# -gt 0 ] || set -- ' + defaults.map(quoted).join(' ')] : []),
    ['exec', at(program), ...args.map(quoted), '"$@"'].join(' '), ''].join('\n')
}

/**
 * Import `oci://registry/repository[:tag][@sha256:…]` as a `chronolog-pkg/v1`
 * (`runtime: 'wasi-proc-v3'`): the command `name` runs the image's program with the image's
 * environment, with its arguments and working directory where it has any. The image's files are at
 * `/pkg/<name>/lib/`. Files are stored by their hash, so what
 * images share is stored once.
 */
export async function importOciImageToCas(cas: ContentAddressedStore, {
  imageRef,
  name = null,
  version = null,
  ociMirrors,
  fetchFn = globalThis.fetch,
  limits: asked = {},
}: ImportOciImageOptions = ({} as ImportOciImageOptions)) {
  const [, registry, repository, tag, pinned] = REFERENCE.exec(imageRef) ?? []
  if (!registry || !repository) throw new Error('OCI_REF_INVALID:' + imageRef)
  const limits = { ...LIMITS }
  for (const key of Object.keys(limits) as (keyof OciLimits)[]) limits[key] = Math.min(limits[key], asked[key] ?? limits[key])
  const { base, registryFetch } = ociSource(registry, repository, ociMirrors, fetchFn)
  const read = registryReader(base, registryFetch, fetchFn)
  const accept = [...INDEX_TYPES, ...MANIFEST_TYPES].join(', ')

  let bytes = await read('/manifests/' + (pinned ?? tag ?? 'latest'), MAX_DOCUMENT, accept)
  if (pinned && 'sha256:' + sha256(bytes) !== pinned) throw new Error('OCI_MANIFEST_DIGEST_MISMATCH')
  let manifest = JSON.parse(bytes.toString('utf8')) as Manifest
  let platform: Platform | undefined
  if (Array.isArray(manifest.manifests)) {
    const offered = manifest.manifests as Descriptor[]
    const chosen = offered.find(m => isWasm(m?.platform))
    if (!chosen) throw platformRefused(offered.map(m => m?.platform ?? {}))
    const d = descriptor(chosen, MAX_DOCUMENT)
    bytes = await read('/manifests/' + d.digest, MAX_DOCUMENT, accept)
    if ('sha256:' + sha256(bytes) !== d.digest) throw new Error('OCI_MANIFEST_DIGEST_MISMATCH')
    manifest = JSON.parse(bytes.toString('utf8')) as Manifest
    platform = d.platform
  }
  if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.layers) || !manifest.layers.length) throw new Error('OCI_MANIFEST_INVALID')
  if (manifest.layers.length > MAX_LAYERS) throw new Error('OCI_TOO_MANY_ENTRIES:' + MAX_LAYERS + ' layers')
  const layers = manifest.layers as Descriptor[]

  const configType = (manifest.config as Descriptor | undefined)?.mediaType
  let config: ImageConfig = {}
  if (configType === WASM_CONFIG || IMAGE_CONFIGS.includes(configType as string)) {
    config = JSON.parse((await blob(read, manifest.config, MAX_DOCUMENT)).toString('utf8')) as ImageConfig
  }
  const layered = layers.every(l => Object.hasOwn(TAR_LAYERS, l?.mediaType as string))
  if (!layered && !layers.some(l => WASM_LAYERS.includes(l?.mediaType as string))) {
    throw new Error('OCI_LAYER_UNSUPPORTED:' + [...new Set(layers.map(l => word(l?.mediaType)))].join(', '))
  }
  if (config.os === 'wasip2' || config.component !== undefined) throw platformRefused([{ os: 'wasip2', architecture: 'wasm' }])
  if (layered) {
    if (!IMAGE_CONFIGS.includes(configType as string)) throw new Error('OCI_CONFIG_INVALID:an image of tar layers needs an image config')
    // crun's two marks of a Wasm image that says it is for Linux
    const marked = [manifest.annotations?.['run.oci.handler'] === 'wasm', manifest.annotations?.['module.wasm.image/variant'] !== undefined].some(Boolean)
    if (!marked && !isWasm(config)) throw platformRefused([config])
  } else if (config.architecture !== undefined && config.architecture !== 'wasm') throw platformRefused([config])
  if (platform && !isWasm(platform)) throw platformRefused([platform])

  const content = await (layered ? layeredContent : artifactContent)(read, layers, config, limits)

  const pkgName = name ?? (repository.split('/').pop() as string)
  let env = content.env
  if (content.stdlib) {
    assertMount(pkgName)
    if (!content.files?.['python3.13/encodings/__init__.py'] || !content.files.LICENSE) throw new Error('OCI_STDLIB_INVALID')
    // These layers are the image's interpreter and library (packages/core/python.ts) at this mount
    const { pythonEnv } = await import('./jobs.ts')
    env = { ...env, ...pythonEnv(), PYTHONHOME: '/pkg/' + pkgName, PYTHONPATH: '/pkg/' + pkgName + '/lib/python3.13' }
  }
  const store = async (text: string) => casRef((await putBlobDag(cas, Buffer.from(text), 'public')).hash)
  const image = await store(JSON.stringify({ entrypoint: content.entrypoint, cmd: content.cmd, env: content.env, workingDir: content.workingDir,
    ...(content.paths ? { files: content.paths } : {}) }))
  const script = content.entry === null ? null : launcher(pkgName, content, content.entry)
  const moduleSha = sha256(content.wasm)
  const stored = await putWasiToolPackage(cas, {
    name: pkgName,
    version: version ?? tag ?? (pinned ? pinned.slice(7) : 'latest'),
    wasmBytes: content.wasm,
    libFiles: content.files,
    fileRefs: { 'image.json': image },
    script: script === null ? null : await store(script),
    env,
    description: `OCI Wasm image ${imageRef} (sha256:${moduleSha.slice(0, 12)})`.slice(0, 512),
  })
  return { ...stored, sha256: moduleSha, digest: 'sha256:' + moduleSha, manifestDigest: 'sha256:' + sha256(bytes) }
}
