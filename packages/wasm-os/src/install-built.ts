// SPDX-License-Identifier: MIT
// Host review boundary between guest build products and immutable public tools.
import { createHash } from 'node:crypto'
import { assertMount } from './converge.ts'
import { installOsPackage, osTopic } from './os.ts'
import { readDriveFile } from './drive-read.ts'
import { putWasiToolPackage } from './registry.ts'
import { admitWasmProgram } from './wasm-admit.ts'

export type Session = import('./shapes.ts').Session
export interface InstallOsPackageFromVfsOptions {
  name?: string
  pkgName: string
  path: string // a `/mnt/…` file
  sha256: string // the digest the person approved
  version?: string
}
/**
 * Install a digest-approved WASI command from a /mnt file in one fact.
 * Package DAGs are public. Refuse private drives before reading any bytes.
 * The file is read from one snapshot of this replica's fold after a sync, not
 * from a service-final view: the approved digest fixes the bytes, so a
 * provisional read can at worst fail the digest check, never install other
 * bytes. The install is this device's own write and reports its own outcome.
 */
export async function installOsPackageFromVfs(app: Session, {
  name = 'dev', pkgName, path, sha256, version = '1.0.0',
}: InstallOsPackageFromVfsOptions = ({} as InstallOsPackageFromVfsOptions)) {
  const topic = osTopic(name)
  if (typeof pkgName !== 'string') throw new Error('OS_BUILD_NAME_REQUIRED')
  assertMount(pkgName)
  if (typeof path !== 'string' || !path.startsWith('/mnt/') || path.length > 512 ||
      /[\\\u0000-\u001f]/u.test(path) || path.slice(5).split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error('OS_BUILD_PATH_INVALID')
  }
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256)) throw new Error('OS_BUILD_DIGEST_REQUIRED')
  await app.caughtUp()
  const domain = (app.session.domainOfTopic(topic) as string) // an unbound topic has no public domain below
  if (!app.session.domains.some(d => d.domain === domain && d.privacy?.content === 'public')) throw new Error('OS_BUILD_PRIVATE')
  const view = await app.readView()
  let bytes
  try {
    bytes = await readApproved(view, { topic, domain, file: path.slice(4), session: app.session, app })
  } finally {
    view.release()
  }
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('OS_BUILD_DIGEST_MISMATCH')
  // A program with exceptions or threads runs lowered to plain Wasm (Chronolog's wasi-proc-v3), so it is
  // checked the way it will run.
  try {
    admitWasmProgram(bytes, { profile: 'posix', instrument: true })
  } catch (cause) {
    throw new Error('OS_BUILD_ABI_INVALID', { cause })
  }
  const { ref } = await putWasiToolPackage(app.cas, { name: pkgName, version, wasmBytes: bytes })
  return installOsPackage(app, { name, pkgName, ref, domain })
}

/** The file's bytes, from one read view; a change between chunks is refused. */
async function readApproved(view: Awaited<ReturnType<Session['readView']>>, { topic, domain, file, session, app }: { topic: string, domain: string, file: string, session: Session['session'], app: Session }) {
  const query = (target: string, input: unknown) => view.query(target, input)
  const { drive } = (await query(topic, { query: 'environment' }) as { drive: string })
  if (session.domainOfTopic(drive) !== domain) throw new Error('OS_BUILD_DOMAIN_MISMATCH')
  const stat = (await query(drive, { query: 'stat', arguments: { path: file } }) as import('./shapes.ts').VfsEntry | null)
  if (stat?.kind !== 'file' || (!stat.pageRoot && typeof stat.ref !== 'string') || !Number.isSafeInteger(stat.size) ||
      (stat.size as number) < 8 || (stat.size as number) > 16 * 1024 * 1024) throw new Error('OS_BUILD_FILE_INVALID')
  // A file a command wrote by reference reads from its blob.
  return readDriveFile(app, query, drive, file, { expect: stat, changed: 'OS_BUILD_FILE_CHANGED' })
}
