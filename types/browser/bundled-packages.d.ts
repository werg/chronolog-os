// The third-party packages the Desktop apps bundle (pinned in scripts/desktop-apps/{notebook,excalidraw}/
// package.json, installed only by their build). Declared by name with structured shapes for the
// exports the apps use: a misspelled or removed export is an error, and no `any` leaks into callers.

declare module 'react' {
  export type ReactNode = string | number | boolean | null | undefined | ReactElement | readonly ReactNode[]
  export interface ReactElement {
    readonly type: unknown
    readonly props: Record<string, unknown>
    readonly key: string | number | null
  }
  export type ComponentType<P extends object = Record<string, unknown>> = (props: P) => ReactNode
  export function createElement(
    type: string | ComponentType<Record<string, unknown>> | symbol | object,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactElement
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void]
}
declare module 'react-dom/client' {
  export function createRoot(container: Element): { render(node: import('react').ReactNode): void; unmount(): void }
}
declare module '@excalidraw/excalidraw' {
  export const CaptureUpdateAction: {
    readonly IMMEDIATELY: string
    readonly EVENTUALLY: string
    readonly NEVER: string
    readonly [key: string]: string
  }
  export interface ExcalidrawElement {
    readonly id: string
    readonly type: string
    readonly version?: number
    readonly versionNonce?: number
    readonly isDeleted?: boolean
    readonly [key: string]: unknown
  }
  export interface ExcalidrawAPI {
    getSceneElements(): readonly ExcalidrawElement[]
    getAppState(): Record<string, unknown>
    getFiles(): Record<string, unknown>
    addFiles(files: readonly unknown[]): void
    updateScene(scene: {
      elements?: readonly ExcalidrawElement[]
      appState?: Record<string, unknown>
      captureUpdate?: string
    }): void
    readonly [key: string]: unknown
  }
  export const Excalidraw: import('react').ComponentType<Record<string, unknown>>
  export const MainMenu: import('react').ComponentType<Record<string, unknown>> & {
    readonly DefaultItems: Record<string, import('react').ComponentType<Record<string, unknown>>>
    readonly Separator: import('react').ComponentType<Record<string, unknown>>
    readonly Item: import('react').ComponentType<Record<string, unknown>>
  }
  export function convertToExcalidrawElements(
    elements: readonly Record<string, unknown>[],
    options?: Record<string, unknown>,
  ): ExcalidrawElement[]
  export function hashElementsVersion(elements: readonly ExcalidrawElement[]): number
  export function restoreElements(
    elements: readonly ExcalidrawElement[] | null | undefined,
    localElements: readonly ExcalidrawElement[] | null | undefined,
    options?: { refreshDimensions?: boolean; repairBindings?: boolean },
  ): ExcalidrawElement[]
}
declare module '@codemirror/state' {
  export interface Extension {
    readonly extension?: unknown
  }
  export interface EditorStateConfig {
    doc?: string
    extensions?: readonly Extension[]
  }
  export interface TransactionSpec {
    changes?: { from: number; to?: number; insert?: string } | readonly { from: number; to?: number; insert?: string }[]
    selection?: { anchor: number; head?: number }
    effects?: unknown
    scrollIntoView?: boolean
  }
  export class Compartment {
    of(extension: Extension): Extension
    reconfigure(extension: Extension): unknown
  }
  export class EditorState {
    readonly doc: { toString(): string; readonly length: number; lineAt(pos: number): { number: number; from: number; to: number; text: string } }
    readonly selection: { readonly main: { readonly from: number; readonly to: number; readonly head: number; readonly anchor: number } }
    static create(config?: EditorStateConfig): EditorState
    static readOnly: { of(value: boolean): Extension }
    static tabSize: { of(size: number): Extension }
  }
}
declare module '@codemirror/view' {
  import type { EditorState, Extension, TransactionSpec } from '@codemirror/state'
  export interface ViewUpdate {
    readonly state: EditorState
    readonly view: EditorView
    readonly docChanged: boolean
    readonly focusChanged: boolean
    readonly selectionSet: boolean
  }
  export interface KeyBinding {
    readonly key?: string
    readonly mac?: string
    readonly run?: (view: EditorView) => boolean
    readonly shift?: (view: EditorView) => boolean
    readonly preventDefault?: boolean
  }
  export class EditorView {
    readonly state: EditorState
    readonly dom: HTMLElement
    readonly contentDOM: HTMLElement
    readonly hasFocus: boolean
    constructor(config: { state?: EditorState; parent?: Element | DocumentFragment; doc?: string; extensions?: readonly Extension[] })
    dispatch(...specs: TransactionSpec[]): void
    focus(): void
    destroy(): void
    static theme(spec: Record<string, Record<string, unknown>>, options?: { dark?: boolean }): Extension
    static editable: { of(value: boolean): Extension }
    static lineWrapping: Extension
    static updateListener: { of(listener: (update: ViewUpdate) => void): Extension }
    static domEventHandlers(handlers: Record<string, (event: Event, view: EditorView) => boolean | void>): Extension
    static contentAttributes: { of(attrs: Record<string, string>): Extension }
  }
  export const keymap: { of(bindings: readonly KeyBinding[]): Extension }
  export function drawSelection(): Extension
  export function highlightSpecialChars(): Extension
}
declare module '@codemirror/commands' {
  import type { Extension } from '@codemirror/state'
  import type { KeyBinding } from '@codemirror/view'
  export const defaultKeymap: readonly KeyBinding[]
  export function history(): Extension
  export const historyKeymap: readonly KeyBinding[]
  export const indentWithTab: KeyBinding
}
declare module '@codemirror/language' {
  import type { Extension } from '@codemirror/state'
  export interface TagStyle {
    readonly tag: unknown
    readonly color?: string
    readonly fontWeight?: string
    readonly fontStyle?: string
    readonly textDecoration?: string
    readonly backgroundColor?: string
  }
  export const HighlightStyle: { define(specs: readonly TagStyle[]): unknown }
  export function bracketMatching(): Extension
  export function indentOnInput(): Extension
  export function syntaxHighlighting(highlighter: unknown, options?: { fallback?: boolean }): Extension
}
declare module '@codemirror/lang-python' {
  import type { Extension } from '@codemirror/state'
  export function python(): Extension
}
declare module '@lezer/highlight' {
  export const tags: Readonly<Record<string, unknown>>
}
declare module 'marked' {
  export const marked: {
    parse(markdown: string, options: { async: false; [key: string]: unknown }): string
    parse(markdown: string, options?: Record<string, unknown>): string | Promise<string>
    setOptions?(options: Record<string, unknown>): void
    use?(...extensions: unknown[]): void
  }
}
declare module 'dompurify' {
  const DOMPurify: {
    sanitize(html: string, options?: Record<string, unknown>): string
  }
  export default DOMPurify
}
declare module 'cm-chessboard/src/Chessboard.js' {
  export const COLOR: { readonly white: string; readonly black: string }
  export const INPUT_EVENT_TYPE: {
    readonly moveInputStarted: string
    readonly validateMoveInput: string
    readonly moveInputCanceled: string
    readonly moveInputFinished: string
  }
  export const BORDER_TYPE: { readonly none: string; readonly thin: string; readonly frame: string }
  export interface ChessboardMoveEvent {
    readonly type: string
    readonly squareFrom: string
    readonly squareTo: string
    readonly piece?: string
  }
  export interface ChessboardExtension {
    readonly class: unknown
    readonly props?: Record<string, unknown>
  }
  export interface ChessboardProps {
    position?: string
    orientation?: string
    style?: Record<string, unknown>
    assetsUrl?: string
    assetsCache?: boolean
    responsive?: boolean
    extensions?: readonly ChessboardExtension[]
  }
  export class Chessboard {
    constructor(element: Element, props?: ChessboardProps)
    setPosition(fen: string, animated?: boolean): Promise<void>
    setOrientation(orientation: string, animated?: boolean): Promise<void>
    getPiece(square: string): string | undefined
    enableMoveInput(callback: (event: ChessboardMoveEvent) => boolean | void, color?: string): void
    disableMoveInput(): void
    addMarker(type: unknown, square: string): void
    removeMarkers(type?: unknown, square?: string): void
    showPromotionDialog(
      square: string,
      color: string,
      callback: (result: { type: string; piece: string } | null) => void,
    ): void
    destroy(): void
  }
}
declare module 'cm-chessboard/src/extensions/markers/Markers.js' {
  export const MARKER_TYPE: {
    readonly frame: unknown
    readonly framePrimary: unknown
    readonly frameDanger: unknown
    readonly circle: unknown
    readonly circlePrimary: unknown
    readonly circleDanger: unknown
    readonly dot: unknown
    readonly square: unknown
    readonly bevel: unknown
  }
  export class Markers {}
}
declare module 'cm-chessboard/src/extensions/promotion-dialog/PromotionDialog.js' {
  export const PROMOTION_DIALOG_RESULT_TYPE: {
    readonly pieceSelected: string
    readonly dialogCanceled: string
  }
  export class PromotionDialog {}
}
