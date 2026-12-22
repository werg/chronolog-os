// Handwritten because postprocess.mjs is hashed into the published image's recipe, so it cannot carry JSDoc.

export interface Dropped { name: string, reason: string, interpreter?: string, detail?: string }

/** One entry of autoport.json's `binaries`: a converted binary (with its `file`), or an alias of one. */
export interface OutputBinary {
  name: string
  aliasOf?: string
  kind?: 'wasm' | 'elf'
  sourceSha256?: string
  sourceBytes?: number
  exceptions?: 'wasm-eh-v1' | null
  compatStubs?: string[]
  /** The Chronolog whose `compileWasmFork` prepared a program that calls `fork`. */
  forkBuild?: string
  file?: string
  sha256?: string
  bytes?: number
}

/** autoport.json. */
export interface OutputManifest {
  format: string
  target: string
  attr: string
  pname: string
  version: string
  nixpkgsRev: string
  overlaySha256: string
  primary: string | null
  binaries: OutputBinary[]
  dropped: Dropped[]
  data: { root: string, dirs: string[], files: number, bytes: number, prefix: string } | null
  storePaths: { rewritten: string[], unresolved: string[] }
}

export function fileKind(bytes: Uint8Array): 'wasm' | 'elf' | 'script' | null

export function wasmSections(bytes: Uint8Array): {
  sections: { id: number, name?: string }[]
  imports: string[]
  functionNames: string[]
  usesExceptions: boolean
}

export function elfInfo(bytes: Uint8Array): { machine: number | null, static: boolean, reason?: string }

export function rewriteStorePaths(bytes: Uint8Array, options: {
  ownPaths: readonly string[]
  carried: ReadonlySet<string>
  prefix: string
  commands?: boolean
}): { bytes: Uint8Array, rewritten: string[], unresolved: string[] }

export function sortExecutables(binDir: string, target: string): {
  candidates: { name: string, bytes: Uint8Array, path: string }[]
  dropped: Dropped[]
}
