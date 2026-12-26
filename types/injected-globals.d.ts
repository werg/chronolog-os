// Names that a build step concatenates in front of a module's source, so the module never
// declares them. Each belongs to one file; they are declared here because a module cannot
// declare a name its own concatenation supplies.

/** doom-engine-runtime.mjs: the Emscripten module factory and emport's build constants. */
declare const createDoomModule: (options?: Record<string, unknown>) => Promise<Record<string, unknown>>
declare const doomWasm: Record<string, unknown>
/** emport's capture of a pinned Emscripten module (scripts/desktop-apps/emport/capture.mjs). */
declare function emscriptenCapture(options: Record<string, unknown>): {
  start(factory: typeof createDoomModule, options?: Record<string, unknown>): Promise<Record<string, unknown>>
  readonly [member: string]: unknown
}
/** life-engine-runtime.mjs: the engine's Wasm bytes (life-engine.wat), base64. */
declare const lifeWasm: string

interface DesktopBridgeAPI {
  readonly connected?: boolean
  readonly branchId?: string
  readonly changed?: () => void
  readonly announce?: (text: unknown) => void
  readonly register?: (api: never) => void
  readonly link?: (cell: string | number) => void
  readonly seat?: (slot: unknown, join: unknown) => Promise<unknown>
  readonly kernel?: (request: unknown, options?: { signal?: AbortSignal; onProgress?: (progress: unknown) => void }) => Promise<unknown>
}

interface ProfileAdapterAPI {
  observe(): Promise<unknown> | unknown
  save(): Promise<Uint8Array> | Uint8Array
  restore(bytes: Uint8Array): Promise<unknown> | unknown
  perform(command: unknown): Promise<unknown> | unknown
}

// Properties a page's scripts put on its window.
interface Window {
  /** The Desktop bridge's API (scripts/desktop-apps/bridge.mjs), or a stand-in a test sets up. */
  chronologDesktop?: DesktopBridgeAPI
  /** The checkpoint adapter profile-puzzle.mjs registers in the page it measures. */
  profileAdapter?: ProfileAdapterAPI
}
