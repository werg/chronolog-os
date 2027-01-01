// SPDX-License-Identifier: MIT
//! The work of a run request (Chronolog's docs/PRIVATE_COMPUTE_PHASE1.md §3.1): made without running it, and run by
//! whoever has nothing else. It runs on Node, in a worker and in a page. For a stranger's work use `run-sandbox.ts`.
//!
//!   const { work, runId } = await workOf(wasm, ['score', '--fast'], input, { maxFuel: 1e9 })   // the asker
//!   const ran = await runWork(work, { maxFuel: request.maxFuel })                              // the executor, a checker

import {
  casRef, ContentAddressedStore, contentResourceHashes, MemoryBytesStore, parseCasRef, putBlobDag, putWasiProcV3Descriptor, readWasiProcV3Descriptor,
  WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE, wasiProcV3Needs, type JsonValue,
} from '@chronolog/peer-session/kernel'
import { bytesToHex } from '@chronolog/peer-session/canonical'
import type { RunNode, RunWork } from '@chronolog/derivations/runs'
import { bytesToBase64 } from './base64.ts'
import { COMMAND_MEMORY_BYTES } from './program-limits.ts'
import { putBundleContent, readRunRecord, rerun, RunRecordError, runIdOf, RUN_RECORD_FORMAT, verdictOn, type RunBundle, type RunRecord } from './run-record.ts'

/** Most bytes of a work's or an output's nodes: what one content of a log may have. The text around them is checked by `encodeRunWork`. */
const MAX_NODE_BYTES = 16 * 1024 * 1024

/** Where a node is looked up by its hash. Null: it isn't there. What throws is a fault of the device. */
export type RunContent = (hash: string) => Promise<{ readonly bytes: Uint8Array, readonly links: readonly string[] } | null>

/**
 * The public content of a store, for `known`: the OS image. **Never give a session's own store where strangers ask:** a work
 * names content by its hash, and the output would show the asker whatever this device holds under it. Private content is never given.
 */
export const publicContent = (cas: Pick<ContentAddressedStore, 'get'>): RunContent => hash => cas.get(hash, 'public')

/** A program that is stored already, such as a package of the OS image. */
export interface StoredProgram {
  /** `cas:sha256-…` of a module or a package. */
  readonly ref: string
  readonly packages?: Readonly<Record<string, string>>
  readonly image?: string
  /** Where its content is. */
  readonly content: RunContent
  /** What the other side has, whole: left out of the work. */
  readonly known?: RunContent
}

export interface RunWorkLimits {
  readonly maxFuel: number
  /** 1 GiB unless said otherwise. Somebody who runs it refuses more than they give. */
  readonly maxMemoryBytes?: number
  readonly env?: Readonly<Record<string, string>>
  /** The program's clock. Now, unless said otherwise. */
  readonly timeMs?: number
  /** 32 bytes in hex from which the program's random numbers come. Random unless said otherwise. */
  readonly intentId?: string
}

/** A work for `program` with these arguments (the first is its name) and standard input. Nothing is run. */
export async function workOf(program: Uint8Array | StoredProgram, args: readonly string[], input: Uint8Array, limits: RunWorkLimits): Promise<{ work: RunWork, runId: string }> {
  const own = new ContentAddressedStore({ store: new MemoryBytesStore() }), stored = program instanceof Uint8Array ? null : program
  const ref = program instanceof Uint8Array ? casRef((await putBlobDag(own, program, 'public')).hash) : program.ref
  const fn = await putWasiProcV3Descriptor(own, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program: ref,
    ...(stored?.packages === undefined ? {} : { packages: stored.packages }), ...(stored?.image === undefined ? {} : { image: stored.image }),
    maxFuel: limits.maxFuel, maxMemoryBytes: limits.maxMemoryBytes ?? COMMAND_MEMORY_BYTES,
  })
  const record = readRunRecord({
    format: RUN_RECORD_FORMAT, fn, context: {}, answers: [],
    inputs: {
      args: [...args], stdinBase64: bytesToBase64(input), timeMs: limits.timeMs ?? Date.now(),
      intentId: limits.intentId ?? bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
      ...(limits.env === undefined ? {} : { env: { ...limits.env } }),
    },
  })
  return { work: await workOfRecord(record, async hash => await own.get(hash, 'public') ?? await stored?.content(hash) ?? null, stored?.known), runId: runIdOf(record) }
}

/** A work for a record: all nodes reached from its program and from what its inputs and its drive name, but what `known` has. */
export async function workOfRecord(record: RunRecord, content: RunContent, known?: RunContent): Promise<RunWork> {
  const fn = parseCasRef(record.fn), descriptorStore = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const first = await content(fn)
  if (first === null) throw new RunRecordError('RUN_RECORD_CONTENT_MISSING', fn)
  await descriptorStore.put(first.bytes, first.links, 'public')
  // The descriptor names the image and the packages in its text, not by links
  const { named } = wasiProcV3Needs(await readWasiProcV3Descriptor(descriptorStore, record.fn))
  const nodes = await reached([fn, ...named, ...contentResourceHashes([record.inputs, record.context])], async hash => {
    // What is known is known whole, so nothing below it is looked up
    if (await known?.(hash) != null) return 'past'
    const node = await content(hash)
    if (node === null) throw new RunRecordError('RUN_RECORD_CONTENT_MISSING', hash)
    return node
  })
  if (nodes === null) throw new RunRecordError('RUN_WORK_TOO_LARGE')
  return { format: 'chronolog-run-work/v1', record: record as unknown as RunWork['record'], nodes }
}

type Node = NonNullable<Awaited<ReturnType<RunContent>>>

/** What is reached from `roots` by links, in the order of the hashes; null where it is more than one content holds. `through`: looked at, and left out. */
async function reached(roots: readonly string[], look: (hash: string) => Promise<Node | { readonly through: readonly string[] } | 'past'>): Promise<RunNode[] | null> {
  const seen = new Set<string>(), queue = [...roots], nodes: RunNode[] = []
  let size = 0
  for (let hash = queue.pop(); hash !== undefined; hash = queue.pop()) {
    if (seen.has(hash)) continue
    seen.add(hash)
    const node = await look(hash)
    if (node === 'past') continue
    if ('through' in node) { queue.push(...node.through); continue }
    size += node.bytes.length
    if (size > MAX_NODE_BYTES) return null
    nodes.push({ hash, links: [...node.links], base64: bytesToBase64(node.bytes) })
    queue.push(...node.links)
  }
  return nodes.sort((a, b) => (a.hash < b.hash ? -1 : 1))
}

/** What came of a run: the same wherever it is run. `nodes` are those that the run made and its output names. */
export interface RunOutcome { readonly output: JsonValue, readonly outputRoot: string, readonly nodes: readonly RunNode[] }
/** It was not run to its end, by the request's own doing. Never an outcome, and nothing may be claimed of it. */
export interface RunFailure { readonly failed: 'unreadable' | 'incomplete' | 'too_much', readonly detail: string }

export interface RunWorkOptions {
  /** More than this may not be allowed to the run by its record. */
  readonly maxFuel: number
  /** Refuse a program that may take more. */
  readonly maxMemoryBytes?: number
  /** What the work may leave out: the OS image (`publicContent`). */
  readonly known?: RunContent
}

/** Runs a work in this very process. A program's own end is an outcome: also a trap, and fuel that ran out. What throws is a fault of this device. */
export async function runWork(work: RunWork, { maxFuel, maxMemoryBytes, known }: RunWorkOptions): Promise<RunOutcome | RunFailure> {
  const local = new ContentAddressedStore({ store: new MemoryBytesStore() })
  // What the other side has: the work's nodes, and those of the image
  const had = new Set(work.nodes.map(({ hash }) => hash))
  const fetch = async (hash: string): Promise<boolean> => {
    let node: Node | null
    try { node = await known?.(hash) ?? null } catch (cause) {
      // That it couldn't be looked up is not that it is missing
      throw Object.assign(new Error(`RUN_CONTENT_UNREACHABLE:${hash}`, { cause }), { code: 'HOST_FAULT' })
    }
    if (node === null || await local.put(node.bytes, [...node.links], 'public') !== hash) return false
    had.add(hash)
    return true
  }
  try {
    const record = readRunRecord(work.record), fn = parseCasRef(record.fn)
    await putBundleContent({ nodes: work.nodes } as RunBundle, local)
    if (await local.get(fn, 'public') === null && !await fetch(fn)) return { failed: 'incomplete', detail: fn }
    const descriptor = await readWasiProcV3Descriptor(local, record.fn)
    if (maxMemoryBytes !== undefined && descriptor.maxMemoryBytes > maxMemoryBytes) return { failed: 'too_much', detail: `memory ${descriptor.maxMemoryBytes}` }
    // What it claims is not asked here: `verdictOn` tells content that is missing from every other error
    const check = await verdictOn({ runId: '', outputRoot: '' } as RunBundle, () => rerun(record, local, { maxFuel, fetch }))
    if (check.verdict === 'incomplete') return { failed: 'incomplete', detail: check.missing }
    const { output, outputRoot } = check
    const nodes = await reached(contentResourceHashes([output]), async hash => {
      const node = await local.get(hash, 'public')
      // A program can write any text, also the name of something that is nowhere
      if (node === null) return 'past'
      return had.has(hash) ? { through: node.links } : node
    })
    return nodes === null ? { failed: 'too_much', detail: 'output' } : { output, outputRoot, nodes }
  } catch (error) {
    const { code, message } = error as { code?: unknown, message?: unknown }
    if (code === 'RUN_RECORD_TOO_LARGE') return { failed: 'too_much', detail: String(message) }
    // A stack or an allocation of this device that ended says nothing about the work
    if (code === 'HOST_FAULT' || error instanceof RangeError) throw error
    return { failed: 'unreadable', detail: String(message).slice(0, 300) }
  }
}
