// The third-party packages the Desktop apps bundle (pinned in scripts/desktop-apps/{notebook,excalidraw}/
// package.json, installed only by their build). Declared by name, typed loosely: a misspelled or
// removed export is an error, the library's own signatures are not re-checked here.

declare module 'react' {
  export const createElement: (type: any, props?: any, ...children: any[]) => any
  export const useEffect: (effect: () => void | (() => void), deps?: readonly any[]) => void
  export const useState: <T>(initial: T | (() => T)) => [T, (next: T | ((previous: T) => T)) => void]
}
declare module 'react-dom/client' {
  export function createRoot(container: Element): { render(node: any): void; unmount(): void }
}
declare module '@excalidraw/excalidraw' {
  export const CaptureUpdateAction: Record<string, any>
  export const Excalidraw: any
  export const MainMenu: any
  export function convertToExcalidrawElements(elements: readonly any[], options?: Record<string, any>): any[]
  export function hashElementsVersion(elements: readonly any[]): number
}
declare module '@codemirror/state' {
  export const Compartment: any
  export const EditorState: any
}
declare module '@codemirror/view' {
  export const EditorView: any
  export const keymap: any
  export const drawSelection: any
  export const highlightSpecialChars: any
}
declare module '@codemirror/commands' {
  export const defaultKeymap: any
  export const history: any
  export const historyKeymap: any
  export const indentWithTab: any
}
declare module '@codemirror/language' {
  export const HighlightStyle: any
  export const bracketMatching: any
  export const indentOnInput: any
  export const syntaxHighlighting: any
}
declare module '@codemirror/lang-python' {
  export const python: any
}
declare module '@lezer/highlight' {
  export const tags: Record<string, any>
}
declare module 'marked' {
  export const marked: { parse(markdown: string, options?: Record<string, any>): string | Promise<string>; [member: string]: any }
}
declare module 'dompurify' {
  const DOMPurify: { sanitize(html: string, options?: Record<string, any>): string; [member: string]: any }
  export default DOMPurify
}
