// The modules a Desktop app imports by bare name that the app's build maps to files of the
// Tendriller checkout it is built for (scripts/desktop-apps/{chess,excalidraw,notebook}.mjs `alias`).
// Only the names the apps use are declared; a misspelled import is an error.

declare module 'chronolog-format-lens' {
  export function canonicalText(value: unknown): string
  /** Connect a format lens document to the Desktop bridge (`window.chronologDesktop`). */
  export function connectLens(lens: any, app: Record<string, any>, bridge?: any): any
}
declare module 'chronolog-chess-lens' {
  export const chessLens: { document(doc: any): any; parse(text: string): any; [member: string]: any }
}
declare module 'chronolog-excalidraw-lens' {
  export const excalidrawLens: any
}
declare module 'chronolog-ipynb-lens' {
  export function connectNotebook(app: Record<string, any>, bridge?: any): any
  export function fromIpynb(input: unknown): any
  export const ipynbLens: { document(doc: any): any; [member: string]: any }
  export function ipynbText(doc: any): string
  export function sourceStamp(source: string): string
}
declare module 'chronolog-notebook-seed' {
  export const EXPLORE_NOTEBOOK: any
}
declare module 'chronolog-trust' {
  export function runVerify(options: Record<string, any>): Promise<any>
  export function trustBadge(attestation?: Record<string, any>, names?: Record<string, any>): { text: string; tone: string; detail?: string; [member: string]: any }
  export function verifySummary(run: any, options?: { signer?: string | null; name?: (key: string) => string }): string
}
declare module 'chronolog-desktop-design' {
  export function installDesign(doc?: Document): void
  export function button(text: string, options?: Record<string, any>): HTMLButtonElement
  export function badge(text: string, tone?: string, options?: Record<string, any>): HTMLElement
}
