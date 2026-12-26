// Handwritten because packages/nix-autoport/python/wheel.mjs is hashed into the published Python image recipe.
export declare function sideModuleInfo(
  bytes: Uint8Array,
  options?: { name?: string; init?: string | null },
): {
  bytes: number
  sha256: string
  memSize: number
  tableSize: number
  exceptions: 'wasm-eh-v1' | null
  needs: string[]
  needTypes: Record<string, string>
  provides: string[]
  provideTypes: Record<string, string>
}

export interface AuditedWheel {
  file: string
  needs: string[]
  global?: boolean
  provides?: string[]
  provideTypes?: Record<string, string>
  modules?: { path: string; needTypes?: Record<string, string> }[]
}

export declare function unresolved(
  manifests: AuditedWheel[],
  exports: Set<string> | string[],
): Record<string, string[]>

export declare function mistyped(manifests: AuditedWheel[]): Record<string, string[]>
