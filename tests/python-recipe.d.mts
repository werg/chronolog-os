export interface PySymbol { kind: string, flags: number, name?: string, index?: number, segment?: number, offset?: number, size?: number }
export interface DefinedGlobal { kind: string, name: string, weak: boolean }

export const FLAGS: Readonly<{ weak: number, local: number, hidden: number, undefined: number, exported: number, explicitName: number }>
export function symbols(bytes: Uint8Array): PySymbol[]
export function definedGlobals(bytes: Uint8Array): DefinedGlobal[]
export function exceptionProfile(bytes: Uint8Array): 'wasm-eh-v1' | null
export function initSymbol(fullname: string): string
export function readLinking(bytes: Uint8Array): {
  version: number, subsections: ({ type: number, payload?: Uint8Array, symbols?: PySymbol[] })[]
}
export function rewriteObject(bytes: Uint8Array, options?: { localize?: (sym: PySymbol) => boolean, rename?: Map<string, string> }):
  { bytes: Uint8Array, localized: number }
export function localizeExtension(bytes: Uint8Array): { bytes: Uint8Array, localized: number, inits: string[] }

export function expandResponseFiles(args: string[], read?: (path: string) => string): string[]
export function linkPlan(args: string[], options?: { sdk?: string, exists?: (path: string) => boolean, cwd?: string }): {
  output: string, inputs: { path: string, whole: boolean }[], sources: string[], compileFlags: string[], systemLibs: string[]
}

export function extensionModule(rel: string): string | null
export function collect(root: string, out: string, options: { pname?: string, version?: string, attr?: string }): {
  modules: { name: string, symbol: string, object: string, exceptions: 'wasm-eh-v1' | null }[]
  dropped: { path: string, reason: string }[]
  site: { files: number, bytes: number }
  exceptions: 'wasm-eh-v1' | null
}

export function inittab(configC: string, modules: { name: string, symbol: string }[]): string
export function guestCompiler(text: string, sdk: string): string
export function dynamicMainProblems(imports: { module: string, name: string }[], exportNames: string[]): string[]
export function exportNames(nmLines: string[], replacementArchive: string): { names: string[], dropped: string[] }

export function sideModuleInfo(bytes: Uint8Array, options?: { name?: string, init?: string | null }): {
  bytes: number, sha256: string, memSize: number, tableSize: number, exceptions: 'wasm-eh-v1' | null,
  needs: string[], needTypes: Record<string, string>, provides: string[], provideTypes: Record<string, string>
}
export function wheelName(file: string): { name: string, version: string, tag: string }
export function missingExports(manifest: { needs: string[] }, exports: Set<string> | string[]): string[]
export interface AuditedWheel {
  file: string, needs: string[], global?: boolean, provides?: string[], provideTypes?: Record<string, string>,
  modules?: { path: string, needTypes?: Record<string, string> }[]
}
export function unresolved(manifests: AuditedWheel[], exports: Set<string> | string[]): Record<string, string[]>
export function mistyped(manifests: AuditedWheel[]): Record<string, string[]>
