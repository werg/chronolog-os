// What a page's scripts put on its window for each other.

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
