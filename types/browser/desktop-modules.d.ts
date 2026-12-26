// The modules a Desktop app imports by bare name that the app's build maps to files of the
// Tendriller checkout it is built for (scripts/desktop-apps/{chess,excalidraw,notebook}.mjs `alias`).
// Only the names the apps use are declared; a misspelled import is an error.

declare module 'chronolog-format-lens' {
  export interface FormatLens {
    document(doc: unknown): unknown
    parse?(text: string): unknown
    readonly [member: string]: unknown
  }
  export interface LensApp {
    serialize(): unknown
    load(doc: unknown): void
    waitForGesture?(progress?: () => void): Promise<unknown> | void | null
    subscribe(notify: (key?: string) => void): void
    readonly [member: string]: unknown
  }
  export function canonicalText(value: unknown): string
  /** Connect a format lens document to the Desktop bridge (`window.chronologDesktop`). */
  export function connectLens(lens: FormatLens, app: LensApp, bridge?: Window['chronologDesktop']): {
    dispose?(): void
    readonly [member: string]: unknown
  } | null
}
declare module 'chronolog-chess-lens' {
  export const chessLens: {
    document(doc: unknown): unknown
    parse(text: string): unknown
    readonly [member: string]: unknown
  }
}
declare module 'chronolog-excalidraw-lens' {
  export const excalidrawLens: import('chronolog-format-lens').FormatLens
}
declare module 'chronolog-ipynb-lens' {
  export interface NotebookOutput {
    output_type?: string
    name?: string
    text?: string | string[]
    ename?: string
    evalue?: string
    traceback?: string[]
    data?: Record<string, unknown>
    metadata?: Record<string, unknown>
  }
  export interface NotebookCell {
    id: string
    cell_type: 'code' | 'markdown' | 'raw' | string
    source?: string | string[]
    outputs?: NotebookOutput[]
    execution_count?: number | null
    metadata?: Record<string, unknown>
    conflict?: { of: string }
    run?: { at?: number; request?: string | null; by?: string; state?: string; of?: string; pid?: string }
    order?: unknown
    attachments?: unknown
  }
  export interface NotebookDocument {
    cells: NotebookCell[]
    kernel?: {
      pid?: string
      step?: number
      python?: string
      implementation?: string
      count?: number
      forkedFrom?: { pid?: string; step?: number }
      forkedFromTemplate?: boolean
    }
    metadata?: Record<string, unknown>
    nbformat?: number
    nbformat_minor?: number
  }
  export interface NotebookConnection {
    link?: (cellId: string) => void
    kernel?: (request: Record<string, unknown>, options?: { signal?: AbortSignal; onProgress?: (progress: Record<string, unknown>) => void }) => Promise<unknown>
    dispose?(): void
    save?(doc?: NotebookDocument): void
    notify?(reason?: string): void
    readOutput?(ref: Record<string, unknown>): Promise<unknown>
    writeOutput?(value: unknown): Promise<unknown>
    readonly [member: string]: unknown
  }
  export function connectNotebook(app: Record<string, unknown>, bridge?: Window['chronologDesktop']): NotebookConnection | null
  export function fromIpynb(input: unknown): NotebookDocument
  export const ipynbLens: {
    document(doc: NotebookDocument): NotebookDocument
    readonly [member: string]: unknown
  }
  export function ipynbText(doc: NotebookDocument): string
  export function sourceStamp(source: string): string
}
declare module 'chronolog-notebook-seed' {
  export const EXPLORE_NOTEBOOK: import('chronolog-ipynb-lens').NotebookDocument
}
declare module 'chronolog-trust' {
  export interface VerifyRun {
    readonly ok?: boolean
    readonly status?: string
    readonly detail?: string
    readonly [member: string]: unknown
  }
  export interface TrustBadge {
    text: string
    tone: string
    detail?: string
    readonly [member: string]: unknown
  }
  export function runVerify(options: Record<string, unknown>): Promise<VerifyRun>
  export function trustBadge(attestation?: Record<string, unknown>, names?: Record<string, unknown>): TrustBadge
  export function verifySummary(run: VerifyRun, options?: { signer?: string | null; name?: (key: string) => string }): string
}
declare module 'chronolog-desktop-design' {
  export function installDesign(doc?: Document): void
  export function button(text: string, options?: Record<string, unknown>): HTMLButtonElement
  export function badge(text: string, tone?: string, options?: Record<string, unknown>): HTMLElement
}
