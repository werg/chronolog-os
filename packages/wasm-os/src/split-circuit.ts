// SPDX-License-Identifier: MIT
//! What a group computes: the circuit that Chronolog's `secret-compiler` makes of a program (its docs/SECRET_PROGRAMS.md). Compiling is a run like any other.
//! Its work, with the program, the sizes and the public input in it, is the public part of the request, so whoever has the same compiler, which comes
//! with `@chronolog/derivations`, runs it again and finds the same circuit or doesn't take part.

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { encodeRunWork, type RunWork } from '@chronolog/derivations/runs'
import type { SplitReason } from '@chronolog/derivations/split'
import { casRef, ContentAddressedStore, MemoryBytesStore, parseCasRef, putBlobDag, putPackageDag, readWasiProcV3Descriptor } from '@chronolog/peer-session/kernel'
import { printedBy } from './run-on.ts'
import { putBundleContent, readRunRecord, runIdOf, type RunBundle } from './run-record.ts'
import type { RunSandbox } from './run-sandbox.ts'
import { publicContent, workOf } from './run-work.ts'

/** A program on hidden numbers. */
export interface SecretProgram {
  readonly module: Uint8Array
  /** The function to be called. */
  readonly entry: string
  /** The hidden numbers as they lie in the input, without gaps, each with its lowest byte first: `u64*16,u32`. */
  readonly secret: string
  /** The numbers that come out, in the same way. */
  readonly output: string
  /** An input that everybody may read. */
  readonly publicInput: Uint8Array | null
}

/** The program can't be run on hidden data, or the work isn't what it should be. `message` has the compiler's own words. */
export class CircuitRefused extends Error {
  readonly why: SplitReason
  constructor(why: SplitReason, detail: string) {
    super(`RUN_CIRCUIT_REFUSED: ${detail}`)
    this.name = 'CircuitRefused'
    this.why = why
  }
}

export interface SecretCompiler {
  /** The public part of a request, without the compiler, which each side has. Nothing is run. */
  workOf(program: SecretProgram, maxFuel: number): Promise<{ readonly work: RunWork, readonly bytes: Uint8Array, readonly runId: string }>
  /** The circuit of such a work, as the engine takes it. Throws `CircuitRefused`. */
  circuitOf(work: RunWork, runId: string, limits: { readonly maxFuel: number, readonly signal?: AbortSignal }): Promise<Uint8Array>
}

const NAME = 'secret-compiler', OUT = '/dev/stdout', FILES = '/pkg/program'
const memory = () => new ContentAddressedStore({ store: new MemoryBytesStore() })

export async function secretCompiler(sandbox: RunSandbox): Promise<SecretCompiler> {
  const module = new Uint8Array(await readFile(fileURLToPath(import.meta.resolve('@chronolog/derivations/secret-compiler.wasm'))))
  const own = memory(), ref = casRef((await putBlobDag(own, module, 'public')).hash), known = publicContent(own)
  const workWith = async (args: readonly string[], files: Readonly<Record<string, Uint8Array>>, maxFuel: number) => {
    const given = memory(), { ref: mounted } = await putPackageDag(given, { name: 'program', runtime: 'wasi-proc-v3', files })
    return workOf({ ref, packages: { program: mounted }, content: async hash => await given.get(hash, 'public') ?? await known(hash), known }, [NAME, ...args], new Uint8Array(0), { maxFuel })
  }
  /** What the compiler writes. */
  const written = async (work: RunWork, { maxFuel, signal }: { readonly maxFuel: number, readonly signal?: AbortSignal }): Promise<Uint8Array> => {
    const ran = await sandbox.run(work, { maxFuel, known, ...(signal === undefined ? {} : { signal }) })
    if ('failed' in ran) throw new CircuitRefused(ran.failed === 'unreadable' ? 'incomplete' : ran.failed, `it can't be compiled: ${ran.failed} ${ran.detail}`)
    const printed = await printedBy(ran)
    if (printed === null) throw new CircuitRefused('incomplete', 'the circuit can\'t be read')
    if (printed.rejected !== undefined) throw new CircuitRefused(/fuel|too_large/u.test(printed.rejected) ? 'too_much' : 'other_circuit', `it can't be compiled: ${printed.rejected}`)
    if (printed.exitCode !== 0) throw new CircuitRefused('other_circuit', new TextDecoder().decode(printed.stderr).trim().slice(0, 2_000) || `the compiler ended with ${printed.exitCode}`)
    return printed.stdout
  }
  return {
    async workOf({ module: program, entry, secret, output, publicInput }, maxFuel) {
      const { work, runId } = await workWith(
        ['compile', `${FILES}/module.wasm`, entry, OUT, '--secret', secret, '--output', output, ...(publicInput === null ? [] : ['--public', `${FILES}/public`])],
        { 'module.wasm': program, ...(publicInput === null ? {} : { public: publicInput }) }, maxFuel,
      )
      return { work, bytes: encodeRunWork(work), runId }
    },
    async circuitOf(work, runId, limits) {
      let program: string, args: unknown
      try {
        const record = readRunRecord(work.record), given = memory()
        if (runIdOf(record) !== runId) throw new Error('it holds another run than it says')
        await putBundleContent({ nodes: work.nodes } as unknown as RunBundle, given)
        program = (await readWasiProcV3Descriptor(given, record.fn)).program
        args = (record.inputs as { readonly args?: unknown }).args
      } catch (error) { throw new CircuitRefused('incomplete', error instanceof Error ? error.message : String(error)) }
      if (parseCasRef(program) !== parseCasRef(ref)) throw new CircuitRefused('other_circuit', 'another compiler made it, as that of another version of Chronolog')
      // Its other commands write other files, and could say something else of the same program
      if (!Array.isArray(args) || args[1] !== 'compile' || args[4] !== OUT) throw new CircuitRefused('other_circuit', 'that is no compiling')
      const circuit = await written(work, limits)
      // The engine reads another form of it, which follows from this one alone
      return written((await workWith(['mixed', `${FILES}/circuit`, OUT], { circuit }, limits.maxFuel)).work, limits)
    },
  }
}
