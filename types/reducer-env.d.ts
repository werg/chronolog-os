// The builtin modules of Chronolog OS's reducer host that @chronolog/materializer/reducer-env.d.ts
// does not describe: `chronolog:derive` and `chronolog:machine` are granted per binding
// (`builtins: [...]` in a package descriptor) rather than to every reducer.

declare module 'chronolog:derive' {
  export interface DeriveRequest {
    fn: string
    inputs?: unknown
    context?: unknown
    reads?: boolean
    [key: string]: unknown
  }
  /**
   * The output of a pinned derivation. A replica takes it from a signed claim or runs the
   * derivation; with `reads: true` it answers `{ output, reads }`, otherwise the output itself.
   */
  export function derive<T = Record<string, unknown>>(request: DeriveRequest): T
}

declare module 'chronolog:machine' {
  /** An open machine: `step`, `read9p`, `complete9p`, `vsockPush`, `vsockDrain`, `snapshot`... */
  export interface Machine {
    step(cycles: number, advanceNs: number): Record<string, unknown>
    read9p(): Uint8Array
    complete9p(reply: Uint8Array): void
    vsockPush(packet: Uint8Array): void
    vsockDrain(): Uint8Array[]
    [member: string]: unknown
  }
  export function open(options: {
    emulator: string
    ramSize?: number
    profile?: number
    boot?: unknown
    snapshot?: unknown
    ramRoot?: unknown
  }): Machine
}
