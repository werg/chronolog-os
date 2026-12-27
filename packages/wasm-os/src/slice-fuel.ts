// How much a device lets a yielded job run in one step.
//
// Between two steps the job's memory is saved, which for a large program takes longer than running it: `npm install`
// in slices of 1 G fuel spent three quarters of its time there. So a slice is as long as a person may
// wait, by this device's own clock: the size is part of the step's command, and every device that repeats the step
// takes it from there.

import { overBudget } from './step-refusals.ts'

/** What one step may take on this device, its saving included. Nobody waits that long for Ctrl-C where the running step is stopped (`interrupt` of proc-coprocessor.ts). */
export const SLICE_MS = 4000
/** A job's first slice (`JOB_SLICE_FUEL`), and the least that time alone makes of one. */
const LEAST = 1_000_000_000
const MOST = 16_000_000_000
/** Below this a step that writes too much for one operation is not made smaller any more. */
const SMALLEST = 4_000_000

/** What it reads of a process. */
export type Sliced = { pid?: string, status?: string, incarnation?: unknown, fuelUsed?: unknown, halt?: { quantumFuel?: number } | null }
type Known = { incarnation: unknown, fuel: number, most: number }

/** The sizes of the slices of the jobs that one driver steps. */
export function sliceFuel() {
  const known = new Map<string, Known>()
  const of = (proc: Sliced): Known | undefined => { const held = known.get(proc.pid ?? ''); return held?.incarnation === proc.incarnation ? held : undefined }
  return {
    /** The fuel for the next step of `proc`; undefined: what the job itself says. */
    next: (proc: Sliced) => of(proc)?.fuel,
    /** A step of `proc` took `ms` and led to `after`. One that did not use all it had says nothing. */
    took(proc: Sliced, after: Sliced | null | undefined, ms: number) {
      const used = Number(after?.fuelUsed) - Number(proc.fuelUsed), own = proc.halt?.quantumFuel
      // A job with small slices of its own (a notebook, a daemon with a budget) keeps them
      if (after?.status !== 'yielded' || after.incarnation !== proc.incarnation || !(used > 0) || !(own !== undefined && own >= LEAST || of(proc) !== undefined)) return
      const most = of(proc)?.most ?? MOST
      known.set(proc.pid ?? '', { incarnation: proc.incarnation, most, fuel: Math.min(most, Math.max(LEAST, Math.round(used * SLICE_MS / Math.max(1, ms)))) })
    },
    /**
     * The step was refused. Whether it is to be tried again at once with less: it wrote more than one operation may, and
     * in a shorter slice it writes less. From then on this job's slices stay below that.
     */
    less(proc: Sliced, error: unknown) {
      const fuel = Math.floor((of(proc)?.fuel ?? proc.halt?.quantumFuel ?? 0) / 4)
      if (!overBudget(error) || fuel < SMALLEST) return false
      known.set(proc.pid ?? '', { incarnation: proc.incarnation, fuel, most: fuel })
      return true
    },
    /** Forget every job not in `pids`. */
    keep(pids: { has(pid: string): boolean }) { for (const pid of known.keys()) if (!pids.has(pid)) known.delete(pid) },
  }
}
