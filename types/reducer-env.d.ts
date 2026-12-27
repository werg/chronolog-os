// The builtin module of Chronolog OS's reducer host that @chronolog/materializer/reducer-env.d.ts
// does not describe: `chronolog:derive` is granted per binding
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
